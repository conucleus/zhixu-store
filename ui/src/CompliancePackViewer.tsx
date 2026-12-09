// Dual-mode compliance proof pack viewer supporting raw store mode and
// presenter-enriched ComplianceBundle mode. Verifies packHash alignment on the
// caller-supplied verification result (never trusting self-declared
// bundle.verification), requires passing overall verification for trusted and
// active/registered badges, consumes per-attestation attestationVerdictsByUid,
// marks unsigned presentation labels, enforces 3-state fail-closed document
// verification, and forwards disclosure receipts to DisclosureReceiptsTable.
// Store DTOs are single-sourced in @uvp-eth/store-spec; bundle and
// verification types are single-sourced in @uvp-eth/store-client.

import {
  complianceDocumentContentKey,
  type ComplianceBundle,
  type ComplianceBundleVerificationResult,
  type DocumentContentVerificationStatus,
} from "@uvp-eth/store-client/compliance";
import type {
  ComplianceAttestationVerdict,
  ComplianceProofPackVerificationResult,
} from "@uvp-eth/store-client/store-read";
import type { StoreComplianceProofPack, StoreDisclosureReceipt } from "@uvp-eth/store-spec";
import { DisclosureReceiptsTable } from "./DisclosureReceiptsTable.js";
import {
  TechnicalDetails,
  VERIFICATION_STATUS_LABELS,
  buildLowercaseMap,
  type VerificationDisplayStatus,
} from "./display.js";

type TrustDisplayStatus = "trusted" | "untrusted" | "unverified";
type AttestationDisplayStatus = ComplianceAttestationVerdict | "unverified";

const DOCUMENT_STATUS_LABELS: Readonly<Record<DocumentContentVerificationStatus, string>> = {
  matched: "File matches record",
  mismatch: "File does not match record",
  unverified_no_content: "File not provided for check",
};

const ATTESTATION_STATUS_LABELS: Readonly<Record<AttestationDisplayStatus, string>> = {
  active: "Active",
  revoked: "Revoked",
  superseded: "Superseded",
  expired: "Expired",
  not_yet_effective: "Not yet active",
  untrusted_ca: "Untrusted issuer",
  invalid: "Invalid",
  unverified: "Not verified",
};

export interface CompliancePackViewerProps {
  readonly bundle?: ComplianceBundle;
  readonly proofPack?: StoreComplianceProofPack;
  readonly verification?:
    | ComplianceProofPackVerificationResult
    | ComplianceBundleVerificationResult;
  readonly onExportJson?: (payload: ComplianceBundle | StoreComplianceProofPack) => void;
  readonly onExportReceipt?: (receipt: StoreDisclosureReceipt) => void;
  readonly className?: string;
}

function isBundleVerificationResult(
  verification: ComplianceProofPackVerificationResult | ComplianceBundleVerificationResult,
): verification is ComplianceBundleVerificationResult {
  return "proofPackResult" in verification;
}

function matchVerification(
  verification:
    | ComplianceProofPackVerificationResult
    | ComplianceBundleVerificationResult
    | undefined,
  packHash: string,
) {
  if (verification === undefined) {
    return undefined;
  }
  const [bundleResult, packResult]: readonly [
    ComplianceBundleVerificationResult | undefined,
    ComplianceProofPackVerificationResult,
  ] = isBundleVerificationResult(verification)
    ? [verification, verification.proofPackResult]
    : [undefined, verification];
  if (packResult.computedPackHash.toLowerCase() !== packHash.toLowerCase()) {
    return undefined;
  }
  return {
    valid: verification.valid && packResult.valid,
    errors: verification.errors,
    packResult,
    bundleResult,
  };
}

function roleKey(sid: string, planId: string, orderId: string, stageId: string): string {
  return `${sid.toLowerCase()}:${planId.toLowerCase()}:${orderId.toLowerCase()}:${stageId.toLowerCase()}`;
}

function milestoneKey(
  planId: string,
  orderId: string,
  sourceId: string,
  signalId: string,
  stageId?: string,
): string {
  return `${planId.toLowerCase()}:${orderId.toLowerCase()}:${sourceId.toLowerCase()}:${signalId.toLowerCase()}:${stageId?.toLowerCase() ?? ""}`;
}

function renderAttestationTechnicalList<
  T extends {
    readonly attestationUid: string;
    readonly version: number;
    readonly onChainRevokedAt?: string;
  },
>(
  items: readonly T[],
  getAccount: (item: T) => string,
  uidField: string,
  accountField: string,
  revokedAtField: string,
) {
  if (items.length === 0) {
    return null;
  }
  return (
    <ul>
      {items.map((item) => (
        <li key={`${item.attestationUid}:${item.version}`}>
          <span data-uvp-field={uidField}>{item.attestationUid}</span>{" "}
          <span data-uvp-field={accountField}>{getAccount(item)}</span>
          {item.onChainRevokedAt !== undefined ? (
            <>
              {" "}
              <span data-uvp-field={revokedAtField}>{item.onChainRevokedAt}</span>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function CompliancePackViewer({
  bundle,
  proofPack,
  verification,
  onExportJson,
  onExportReceipt,
  className,
}: CompliancePackViewerProps) {
  const resolvedPack = bundle?.rawProofPack ?? proofPack;
  const presentation = bundle?.presentation;

  if (resolvedPack === undefined) {
    return (
      <section
        data-uvp-component="compliance-pack-viewer"
        data-uvp-empty="true"
        className={className}
      >
        No compliance record available
      </section>
    );
  }

  const exportPayload = bundle ?? resolvedPack;
  const matchedVerification = matchVerification(verification, resolvedPack.packHash);
  const proofPackResult = matchedVerification?.packResult;
  const bundleVerification = matchedVerification?.bundleResult;

  const roleMap = new Map(
    (presentation?.roles ?? []).map((item) => [
      roleKey(item.sid, item.planId, item.orderId, item.stageId),
      item,
    ]),
  );
  const milestoneMap = new Map(
    (presentation?.milestones ?? []).map((item) => [
      milestoneKey(item.planId, item.orderId, item.sourceId, item.signalId, item.stageId),
      item,
    ]),
  );
  const fileResourceMap = new Map(
    (presentation?.fileResources ?? []).map((item) => [complianceDocumentContentKey(item), item]),
  );
  const docVerificationMap = new Map(
    (bundleVerification?.documentVerifications ?? []).map((doc) => [
      complianceDocumentContentKey(doc),
      doc,
    ]),
  );

  const verificationErrorSet = new Set<string>([
    ...(matchedVerification?.errors ?? []),
    ...(bundleVerification?.proofPackResult.errors ?? []),
  ]);

  let matchedDocumentCount = 0;
  let unverifiedDocumentCount = 0;
  let mismatchedDocumentCount = 0;

  const resolvedDocuments = resolvedPack.documentFingerprints.map((fp) => {
    const key = complianceDocumentContentKey(fp);
    const resource = fileResourceMap.get(key);
    const docVer = docVerificationMap.get(key);
    const status: DocumentContentVerificationStatus =
      docVer !== undefined
        ? docVer.status
        : resource?.contentHashMatches === false
          ? "mismatch"
          : "unverified_no_content";

    if (status === "mismatch") {
      verificationErrorSet.add(docVer?.error ?? `document_content_mismatch:${key}`);
      mismatchedDocumentCount += 1;
    } else if (status === "matched") {
      matchedDocumentCount += 1;
    } else {
      unverifiedDocumentCount += 1;
    }

    return { key, fp, resource, docVer, status };
  });

  const verificationErrors = [...verificationErrorSet];
  const verificationStatus: VerificationDisplayStatus =
    mismatchedDocumentCount > 0
      ? "invalid"
      : matchedVerification === undefined
        ? "unverified"
        : matchedVerification.valid && verificationErrors.length === 0
          ? "valid"
          : "invalid";

  const isPackVerified = verificationStatus === "valid";
  const chainFactsStatus =
    proofPackResult?.chainFactsStatus ??
    (proofPackResult?.chainFactsVerified === true ? "verified" : "not_checked");
  const chainFactsVerified = chainFactsStatus === "verified";
  const trustedCaChecked = proofPackResult?.trustedCaChecked === true;
  const trustedPlanIdSet = new Set(
    trustedCaChecked ? proofPackResult.trustedPlanIds.map((id) => id.toLowerCase()) : [],
  );
  const trustedParticipantSidSet = new Set(
    trustedCaChecked ? proofPackResult.trustedParticipantSids.map((sid) => sid.toLowerCase()) : [],
  );
  const contractChipParticipantSidSet = new Set(
    (proofPackResult?.contractChipParticipantSids ?? []).map((sid) => sid.toLowerCase()),
  );
  const revokedUidSet = new Set(
    (proofPackResult?.onChainRevokedUids ?? []).map((uid) => uid.toLowerCase()),
  );
  const attestationVerdictMap = buildLowercaseMap(proofPackResult?.attestationVerdictsByUid);

  const resolveTrust = (
    trustedIds: ReadonlySet<string>,
    id: string,
    verb: "Certified" | "Verified",
  ): { readonly status: TrustDisplayStatus; readonly label: string } => {
    if (!isPackVerified) {
      return { status: "unverified", label: "Not verified" };
    }
    if (!trustedCaChecked) {
      return { status: "unverified", label: "Authority not checked" };
    }
    if (trustedIds.has(id.toLowerCase())) {
      return { status: "trusted", label: `${verb} by trusted authority` };
    }
    return { status: "untrusted", label: `Not ${verb.toLowerCase()} by a trusted authority` };
  };

  const resolveAttestation = (att: {
    readonly status: "attested" | "revoked";
    readonly onChainRevokedAt?: string;
    readonly attestationUid: string;
  }): { readonly status: AttestationDisplayStatus; readonly label: string } => {
    const uidLower = att.attestationUid.toLowerCase();
    const verdict = attestationVerdictMap.get(uidLower);
    const displayStatus: AttestationDisplayStatus =
      att.status === "revoked" ||
      att.onChainRevokedAt !== undefined ||
      revokedUidSet.has(uidLower) ||
      verdict === "revoked"
        ? "revoked"
        : verdict === undefined
          ? "unverified"
          : verdict === "active"
            ? isPackVerified
              ? "active"
              : "unverified"
            : verdict;
    return { status: displayStatus, label: ATTESTATION_STATUS_LABELS[displayStatus] };
  };

  const planNameByIdLower = new Map<string, string>();
  for (const plan of resolvedPack.plans) {
    if (plan.descriptor?.displayName !== undefined) {
      planNameByIdLower.set(plan.planId.toLowerCase(), plan.descriptor.displayName);
    }
  }

  const participantLabels: Record<string, string> = {};
  for (const participant of resolvedPack.participants) {
    if (participant.profile?.displayName !== undefined) {
      participantLabels[participant.sid.toLowerCase()] = participant.profile.displayName;
    }
  }

  const payloadScheme =
    bundleVerification?.payloadVerificationScheme ?? bundle?.payloadVerificationScheme;

  return (
    <article
      data-uvp-component="compliance-pack-viewer"
      data-uvp-mode={presentation !== undefined ? "presented" : "raw"}
      data-uvp-unverified-labels={presentation !== undefined ? "true" : "false"}
      className={className}
    >
      <header data-uvp-section="verification" data-uvp-verification-status={verificationStatus}>
        <div data-uvp-field="verification-badge" data-uvp-badge={verificationStatus}>
          {VERIFICATION_STATUS_LABELS[verificationStatus]}
        </div>

        <p
          data-uvp-field="chain-facts-status"
          data-uvp-chain-facts-status={proofPackResult === undefined ? "not_checked" : chainFactsStatus}
          data-uvp-chain-facts-verified={chainFactsVerified ? "true" : "false"}
        >
          {proofPackResult === undefined
            ? "Public records not checked"
            : chainFactsStatus === "verified"
              ? "Confirmed against public records"
              : chainFactsStatus === "failed"
                ? "Public records verification failed"
                : "Offline check only"}
        </p>

        {verificationErrors.length > 0 ? (
          <p role="alert" data-uvp-field="verification-issues-summary">
            {verificationErrors.length === 1
              ? "1 verification issue found."
              : `${verificationErrors.length} verification issues found.`}
          </p>
        ) : null}

        {onExportJson !== undefined ? (
          <button
            type="button"
            data-uvp-action="export-json"
            onClick={() => onExportJson(exportPayload)}
          >
            Export
          </button>
        ) : null}

        <TechnicalDetails>
          <dl data-uvp-section="verification-meta">
            <dt>Generated at</dt>
            <dd data-uvp-field="generated-at">{resolvedPack.generatedAt}</dd>
            <dt>Pack hash</dt>
            <dd data-uvp-field="pack-hash">{resolvedPack.packHash}</dd>
            {resolvedPack.asOfBlock !== undefined ? (
              <>
                <dt>Block number</dt>
                <dd data-uvp-field="as-of-block">{resolvedPack.asOfBlock}</dd>
              </>
            ) : null}
            {resolvedPack.blockHash !== undefined ? (
              <>
                <dt>Block hash</dt>
                <dd data-uvp-field="block-hash">{resolvedPack.blockHash}</dd>
              </>
            ) : null}
            {payloadScheme !== undefined ? (
              <>
                <dt>Document verification scheme</dt>
                <dd data-uvp-field="payload-verification-scheme">{payloadScheme}</dd>
              </>
            ) : null}
          </dl>

          {verificationErrors.length > 0 ? (
            <ul data-uvp-field="verification-errors">
              {verificationErrors.map((errorCode) => (
                <li key={errorCode} data-uvp-error-code={errorCode}>
                  {errorCode}
                </li>
              ))}
            </ul>
          ) : null}
        </TechnicalDetails>
      </header>

      <section data-uvp-section="plans">
        <h3>Rules &amp; templates</h3>
        {resolvedPack.plans.length === 0 ? (
          <p data-uvp-empty="true">No rule records included.</p>
        ) : (
          resolvedPack.plans.map((plan) => {
            const planTrust = resolveTrust(trustedPlanIdSet, plan.planId, "Certified");
            const descriptorEntries =
              plan.descriptor !== undefined
                ? ([
                    ["Regions", "plan-regions", plan.descriptor.regions],
                    ["Categories", "plan-categories", plan.descriptor.categories],
                    ["Capabilities", "plan-capabilities", plan.descriptor.capabilities],
                  ] as const).filter(([, , values]) => values.length > 0)
                : [];

            return (
              <div key={plan.planId} data-uvp-item="plan" data-uvp-trust-status={planTrust.status}>
                <div>
                  <strong data-uvp-field="plan-display-name">
                    {plan.descriptor?.displayName ?? "Unnamed rule"}
                  </strong>{" "}
                  <span data-uvp-field="plan-trust-status" data-uvp-badge={planTrust.status}>
                    {planTrust.label}
                  </span>
                </div>

                {descriptorEntries.length > 0 ? (
                  <dl data-uvp-section="plan-descriptor">
                    {descriptorEntries.map(([label, field, values]) => (
                      <div key={field}>
                        <dt>{label}</dt>
                        <dd data-uvp-field={field}>{values.join(", ")}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}

                {plan.attestations.length > 0 ? (
                  <ul data-uvp-list="plan-attestations">
                    {plan.attestations.map((att) => {
                      const display = resolveAttestation(att);
                      return (
                        <li
                          key={`${att.attestationUid}:${att.version}`}
                          data-uvp-item="plan-attestation"
                          data-uvp-attestation-status={display.status}
                        >
                          <span data-uvp-field="attester-name">{att.attesterName}</span>{" "}
                          <span data-uvp-field="attestation-level">{att.level}</span>{" "}
                          <span data-uvp-field="attestation-status">{display.label}</span>
                          {att.descriptorMatchesCurrent === false ? (
                            <span data-uvp-field="descriptor-version-mismatch">
                              {" "}
                              (Issued for an older version)
                            </span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}

                <TechnicalDetails>
                  <dl>
                    <dt>Rule ID</dt>
                    <dd data-uvp-field="plan-id">{plan.planId}</dd>
                    <dt>Rule hash</dt>
                    <dd data-uvp-field="plan-hash">{plan.planHash}</dd>
                    {plan.publisher !== undefined ? (
                      <>
                        <dt>Publisher</dt>
                        <dd data-uvp-field="plan-publisher">{plan.publisher}</dd>
                      </>
                    ) : null}
                    {plan.descriptor?.descriptorHash !== undefined ? (
                      <>
                        <dt>Descriptor hash</dt>
                        <dd data-uvp-field="descriptor-hash">{plan.descriptor.descriptorHash}</dd>
                      </>
                    ) : null}
                  </dl>
                  {renderAttestationTechnicalList(
                    plan.attestations,
                    (att) => att.attesterAccount,
                    "plan-attestation-uid",
                    "attester-account",
                    "plan-onchain-revoked-at",
                  )}
                </TechnicalDetails>
              </div>
            );
          })
        )}
      </section>

      <section data-uvp-section="orders">
        <h3>Orders &amp; milestones</h3>
        {resolvedPack.orders.map((order) => {
          const planTitle = planNameByIdLower.get(order.planId.toLowerCase());
          return (
            <div
              key={`${order.planId}:${order.orderId}`}
              data-uvp-item="order"
              data-uvp-relation={order.relationToRoot}
            >
              <div>
                {planTitle !== undefined ? (
                  <strong data-uvp-field="order-plan-name">{planTitle}</strong>
                ) : null}{" "}
                <span data-uvp-field="relation">
                  {order.relationToRoot === "root" ? "Primary order" : "Linked order"}
                </span>
              </div>

              <ul data-uvp-list="milestones">
                {order.milestones.map((milestone, index) => {
                  const presentedMilestone = milestoneMap.get(
                    milestoneKey(
                      order.planId,
                      order.orderId,
                      milestone.sourceId,
                      milestone.signalId,
                      milestone.stageId,
                    ),
                  );
                  return (
                    <li
                      key={`${milestone.sourceId}:${milestone.signalId}:${milestone.provenance.transactionHash}:${index}`}
                      data-uvp-item="milestone"
                      data-uvp-unverified-labels={
                        presentedMilestone !== undefined ? "true" : undefined
                      }
                    >
                      {presentedMilestone !== undefined ? (
                        <>
                          <strong data-uvp-field="milestone-title">
                            {presentedMilestone.title}
                          </strong>{" "}
                          <span data-uvp-field="unverified-label-tag">Unverified label</span>
                          {presentedMilestone.summary !== undefined ? (
                            <p data-uvp-field="milestone-summary">{presentedMilestone.summary}</p>
                          ) : null}
                        </>
                      ) : (
                        <span data-uvp-field="milestone-title">Recorded milestone</span>
                      )}
                      <TechnicalDetails>
                        <dl>
                          <dt>Source ID</dt>
                          <dd data-uvp-field="milestone-source-id">{milestone.sourceId}</dd>
                          <dt>Signal ID</dt>
                          <dd data-uvp-field="milestone-signal-id">{milestone.signalId}</dd>
                          {milestone.stageId !== undefined ? (
                            <>
                              <dt>Stage ID</dt>
                              <dd data-uvp-field="milestone-stage-id">{milestone.stageId}</dd>
                            </>
                          ) : null}
                          <dt>Submitter</dt>
                          <dd data-uvp-field="milestone-submitter">{milestone.submitter}</dd>
                          <dt>Payload hash</dt>
                          <dd data-uvp-field="milestone-payload-hash">{milestone.payloadHash}</dd>
                        </dl>
                      </TechnicalDetails>
                    </li>
                  );
                })}
              </ul>

              <TechnicalDetails>
                <dl>
                  <dt>Rule ID</dt>
                  <dd data-uvp-field="plan-id">{order.planId}</dd>
                  <dt>Order ID</dt>
                  <dd data-uvp-field="order-id">{order.orderId}</dd>
                </dl>
              </TechnicalDetails>
            </div>
          );
        })}
      </section>

      <section data-uvp-section="participants">
        <h3>Participants &amp; credentials</h3>
        {resolvedPack.participants.map((participant) => {
          const isContractChip = contractChipParticipantSidSet.has(participant.sid.toLowerCase());
          const participantTrust =
            isPackVerified &&
            isContractChip &&
            !trustedParticipantSidSet.has(participant.sid.toLowerCase())
              ? { status: "trusted" as const, label: "Automated rule contract" }
              : resolveTrust(trustedParticipantSidSet, participant.sid, "Verified");
          const registrationConfirmed =
            isPackVerified && chainFactsVerified && participant.onChainStatus === "active";

          return (
            <div
              key={participant.sid}
              data-uvp-item="participant"
              data-uvp-status={registrationConfirmed ? "registered" : "unverified"}
              data-uvp-trust-status={participantTrust.status}
            >
              <div>
                <strong data-uvp-field="display-name">
                  {participant.profile?.displayName ?? "Unnamed participant"}
                </strong>{" "}
                <span
                  data-uvp-field="participant-trust-status"
                  data-uvp-badge={participantTrust.status}
                >
                  {participantTrust.label}
                </span>{" "}
                <span data-uvp-field="onchain-status">
                  {registrationConfirmed ? "Registered" : "Registration not verified"}
                </span>
              </div>

              {participant.roles.length > 0 ? (
                <ul data-uvp-list="roles">
                  {participant.roles.map((role) => {
                    const presentedRole = roleMap.get(
                      roleKey(participant.sid, role.planId, role.orderId, role.stageId),
                    );
                    return (
                      <li
                        key={`${role.planId}:${role.orderId}:${role.stageId}`}
                        data-uvp-item="role"
                        data-uvp-unverified-labels={
                          presentedRole !== undefined ? "true" : undefined
                        }
                      >
                        <span data-uvp-field="role-label">
                          {presentedRole?.label ?? "Assigned role"}
                        </span>
                        {presentedRole !== undefined ? (
                          <span data-uvp-field="unverified-label-tag"> Unverified label</span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {participant.kybAttestations.length > 0 ? (
                <ul data-uvp-list="kyb-attestations">
                  {participant.kybAttestations.map((kyb) => {
                    const display = resolveAttestation(kyb);
                    return (
                      <li
                        key={`${kyb.attestationUid}:${kyb.version}`}
                        data-uvp-item="kyb-attestation"
                        data-uvp-kyb-status={display.status}
                      >
                        <span data-uvp-field="kyb-registrar-name">{kyb.registrarName}</span>{" "}
                        <span data-uvp-field="kyb-level">{kyb.level}</span>{" "}
                        <span data-uvp-field="kyb-status">{display.label}</span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              <TechnicalDetails>
                <dl>
                  <dt>Supplier ID</dt>
                  <dd data-uvp-field="sid">{participant.sid}</dd>
                  {participant.account !== undefined ? (
                    <>
                      <dt>Account</dt>
                      <dd data-uvp-field="account">{participant.account}</dd>
                    </>
                  ) : null}
                  {participant.roles.length > 0 ? (
                    <>
                      <dt>Role stages</dt>
                      <dd>
                        <ul>
                          {participant.roles.map((role) => (
                            <li
                              key={`${role.planId}:${role.orderId}:${role.stageId}`}
                              data-uvp-field="role-stage-id"
                            >
                              {role.stageId}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </>
                  ) : null}
                </dl>
                {renderAttestationTechnicalList(
                  participant.kybAttestations,
                  (kyb) => kyb.registrarAccount,
                  "kyb-attestation-uid",
                  "kyb-registrar-account",
                  "kyb-onchain-revoked-at",
                )}
              </TechnicalDetails>
            </div>
          );
        })}
      </section>

      <section data-uvp-section="document-fingerprints">
        <h3>Documents</h3>
        {resolvedDocuments.length === 0 ? (
          <p data-uvp-empty="true">No documents included.</p>
        ) : (
          <>
            <div data-uvp-section="document-verification-summary">
              <span data-uvp-field="matched-document-count" data-uvp-count={matchedDocumentCount}>
                Matched: {matchedDocumentCount}
              </span>{" "}
              <span
                data-uvp-field="unverified-document-count"
                data-uvp-count={unverifiedDocumentCount}
              >
                Not provided: {unverifiedDocumentCount}
              </span>{" "}
              <span
                data-uvp-field="mismatched-document-count"
                data-uvp-count={mismatchedDocumentCount}
              >
                Mismatched: {mismatchedDocumentCount}
              </span>
            </div>

            <ul data-uvp-list="document-fingerprints">
              {resolvedDocuments.map(({ key, fp, resource, docVer, status }) => (
                <li
                  key={key}
                  data-uvp-item="document-fingerprint"
                  data-uvp-document-status={status}
                  data-uvp-unverified-labels={resource !== undefined ? "true" : undefined}
                >
                  <strong data-uvp-field="file-resource-title">
                    {resource?.title ?? "Untitled document"}
                  </strong>
                  {resource !== undefined ? (
                    <span data-uvp-field="unverified-label-tag"> Unverified label</span>
                  ) : null}{" "}
                  <span data-uvp-field="document-verification-status" data-uvp-badge={status}>
                    {DOCUMENT_STATUS_LABELS[status]}
                  </span>
                  <TechnicalDetails>
                    <dl>
                      <dt>File key</dt>
                      <dd data-uvp-field="fingerprint-file-key">{fp.fileKey}</dd>
                      {resource?.mimeType !== undefined ? (
                        <>
                          <dt>File type</dt>
                          <dd data-uvp-field="file-resource-mime-type">{resource.mimeType}</dd>
                        </>
                      ) : null}
                      <dt>Stage ID</dt>
                      <dd data-uvp-field="fingerprint-stage-id">{fp.stageId}</dd>
                      <dt>Record hash</dt>
                      <dd>
                        <code data-uvp-field="fingerprint-hash">{fp.payload}</code>
                      </dd>
                      {docVer?.schemeId !== undefined ? (
                        <>
                          <dt>Verification scheme</dt>
                          <dd data-uvp-field="document-verification-scheme">{docVer.schemeId}</dd>
                        </>
                      ) : null}
                      {docVer?.error !== undefined ? (
                        <>
                          <dt>Error</dt>
                          <dd data-uvp-error-code={docVer.error}>{docVer.error}</dd>
                        </>
                      ) : null}
                    </dl>
                  </TechnicalDetails>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section data-uvp-section="disclosure-receipts">
        <h3>Disclosure records</h3>
        <DisclosureReceiptsTable
          receipts={resolvedPack.disclosureReceipts}
          {...(proofPackResult !== undefined
            ? {
                verifications: proofPackResult.disclosureReceiptVerificationsById,
                anchoredAtByReceiptId: proofPackResult.disclosureReceiptAnchoredAtById,
              }
            : {})}
          participantLabels={participantLabels}
          {...(onExportReceipt !== undefined ? { onExportReceipt } : {})}
        />
      </section>
    </article>
  );
}
