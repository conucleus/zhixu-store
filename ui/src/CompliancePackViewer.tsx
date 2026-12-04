// Dual-mode compliance proof pack viewer supporting raw store mode and
// presenter-enriched ComplianceBundle mode. Surfaces on-chain fact check
// status, rule/template certifications (plans[]), participant profiles &
// credentials, 3-state fail-closed document verification
// (matched / mismatch / unverified_no_content), and federated disclosure
// receipts. Store DTOs are single-sourced in @zhixu-store/contract; bundle
// and verification types are single-sourced in @zhixu-store/client.

import {
  complianceDocumentContentKey,
  type ComplianceBundle,
  type ComplianceBundleFileResourcePresentation,
  type ComplianceBundleMilestonePresentation,
  type ComplianceBundleRolePresentation,
  type ComplianceBundleVerificationResult,
  type DocumentContentVerificationResult,
  type DocumentContentVerificationStatus,
} from "@zhixu-store/client/compliance";
import type { ComplianceProofPackVerificationResult } from "@zhixu-store/client/store-read";
import type { StoreComplianceProofPack, StoreDisclosureReceipt } from "@zhixu-store/contract";
import { DisclosureReceiptsTable } from "./DisclosureReceiptsTable.js";

const DOCUMENT_STATUS_LABELS: Readonly<Record<DocumentContentVerificationStatus, string>> = {
  matched: "File matches record",
  mismatch: "File does not match record",
  unverified_no_content: "File not provided for check",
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

export function CompliancePackViewer({
  bundle,
  proofPack,
  verification,
  onExportJson,
  onExportReceipt,
  className,
}: CompliancePackViewerProps) {
  const resolvedPack = bundle?.rawProofPack ?? proofPack;
  const resolvedVerification = verification;
  const presentation = bundle?.presentation;
  const exportPayload = bundle ?? proofPack;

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

  const bundleVerification =
    resolvedVerification !== undefined && isBundleVerificationResult(resolvedVerification)
      ? resolvedVerification
      : undefined;
  const proofPackResult: ComplianceProofPackVerificationResult | undefined =
    resolvedVerification === undefined
      ? undefined
      : isBundleVerificationResult(resolvedVerification)
        ? resolvedVerification.proofPackResult
        : resolvedVerification;

  const roleMap = new Map<string, ComplianceBundleRolePresentation>();
  const milestoneMap = new Map<string, ComplianceBundleMilestonePresentation>();
  const fileResourceMap = new Map<string, ComplianceBundleFileResourcePresentation>();

  if (presentation !== undefined) {
    for (const item of presentation.roles) {
      roleMap.set(roleKey(item.sid, item.planId, item.orderId, item.stageId), item);
    }
    for (const item of presentation.milestones) {
      milestoneMap.set(
        milestoneKey(item.planId, item.orderId, item.sourceId, item.signalId, item.stageId),
        item,
      );
    }
    for (const item of presentation.fileResources) {
      fileResourceMap.set(complianceDocumentContentKey(item), item);
    }
  }

  const docVerificationMap = new Map<string, DocumentContentVerificationResult>();
  if (bundleVerification !== undefined) {
    for (const doc of bundleVerification.documentVerifications) {
      docVerificationMap.set(complianceDocumentContentKey(doc), doc);
    }
  }

  const verificationErrors: string[] = [];
  if (resolvedVerification !== undefined) {
    for (const err of resolvedVerification.errors) {
      if (!verificationErrors.includes(err)) {
        verificationErrors.push(err);
      }
    }
  }
  if (proofPackResult !== undefined) {
    for (const err of proofPackResult.errors) {
      if (!verificationErrors.includes(err)) {
        verificationErrors.push(err);
      }
    }
  }

  let matchedDocumentCount = 0;
  let unverifiedDocumentCount = 0;
  let mismatchedDocumentCount = 0;

  const resolvedDocuments = resolvedPack.documentFingerprints.map((fp) => {
    const key = complianceDocumentContentKey(fp);
    const resolvedResource = fileResourceMap.get(key);
    const docVerification = docVerificationMap.get(key);

    let status: DocumentContentVerificationStatus;
    if (docVerification !== undefined) {
      status = docVerification.status;
      if (status === "mismatch") {
        const mismatchError = docVerification.error ?? `document_content_mismatch:${key}`;
        if (!verificationErrors.includes(mismatchError)) {
          verificationErrors.push(mismatchError);
        }
      }
    } else if (resolvedResource?.contentHashMatches === false) {
      status = "mismatch";
      const mismatchError = `document_content_mismatch:${key}`;
      if (!verificationErrors.includes(mismatchError)) {
        verificationErrors.push(mismatchError);
      }
    } else {
      status = "unverified_no_content";
    }

    if (status === "matched") {
      matchedDocumentCount += 1;
    } else if (status === "mismatch") {
      mismatchedDocumentCount += 1;
    } else {
      unverifiedDocumentCount += 1;
    }

    return {
      key,
      fingerprint: fp,
      resource: resolvedResource,
      verification: docVerification,
      status,
    };
  });

  const verificationStatus =
    mismatchedDocumentCount > 0
      ? "invalid"
      : resolvedVerification === undefined
        ? "unverified"
        : resolvedVerification.valid &&
            (proofPackResult === undefined || proofPackResult.valid) &&
            verificationErrors.length === 0
          ? "valid"
          : "invalid";

  const canMarkAttestationActive =
    proofPackResult !== undefined &&
    proofPackResult.valid &&
    proofPackResult.errors.length === 0 &&
    verificationStatus === "valid";

  const chainFactsVerified = proofPackResult?.chainFactsVerified === true;
  const trustedCaChecked = proofPackResult?.trustedCaChecked === true;
  const trustedPlanIdSet = new Set(
    trustedCaChecked ? proofPackResult.trustedPlanIds.map((id) => id.toLowerCase()) : [],
  );
  const trustedParticipantSidSet = new Set(
    trustedCaChecked
      ? proofPackResult.trustedParticipantSids.map((sid) => sid.toLowerCase())
      : [],
  );
  const revokedUidSet = new Set(
    (proofPackResult?.onChainRevokedUids ?? []).map((uid) => uid.toLowerCase()),
  );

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
      className={className}
    >
      <header
        data-uvp-section="verification"
        data-uvp-verification-status={verificationStatus}
      >
        <div data-uvp-field="verification-badge" data-uvp-badge={verificationStatus}>
          {verificationStatus === "valid"
            ? "Verified"
            : verificationStatus === "invalid"
              ? "Verification failed"
              : "Not verified"}
        </div>

        <p
          data-uvp-field="chain-facts-status"
          data-uvp-chain-facts-verified={chainFactsVerified ? "true" : "false"}
        >
          {proofPackResult === undefined
            ? "Chain records not checked"
            : chainFactsVerified
              ? "Verified on chain"
              : "Offline verification only — chain records not checked"}
        </p>

        {verificationErrors.length > 0 ? (
          <p role="alert" data-uvp-field="verification-issues-summary">
            {verificationErrors.length === 1
              ? "1 verification issue found."
              : `${verificationErrors.length} verification issues found.`}
          </p>
        ) : null}

        {onExportJson !== undefined && exportPayload !== undefined ? (
          <button
            type="button"
            data-uvp-action="export-json"
            onClick={() => onExportJson(exportPayload)}
          >
            Export JSON
          </button>
        ) : null}

        <details data-uvp-section="technical-details">
          <summary>Technical details</summary>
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
              {verificationErrors.map((errorCode, index) => (
                <li key={`${errorCode}:${index}`} data-uvp-error-code={errorCode}>
                  {errorCode}
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      </header>

      <section data-uvp-section="plans">
        <h3>Rules &amp; templates</h3>
        {resolvedPack.plans.length === 0 ? (
          <p data-uvp-empty="true">No rule records included.</p>
        ) : (
          resolvedPack.plans.map((plan) => {
            const planTrustStatus =
              proofPackResult === undefined || !trustedCaChecked
                ? "unverified"
                : trustedPlanIdSet.has(plan.planId.toLowerCase())
                  ? "trusted"
                  : "untrusted";
            const planTrustLabel =
              planTrustStatus === "trusted"
                ? "Certified by trusted authority"
                : planTrustStatus === "untrusted"
                  ? "Not certified by a trusted authority"
                  : proofPackResult === undefined
                    ? "Not verified"
                    : "Authority check not configured";

            return (
              <div
                key={plan.planId}
                data-uvp-item="plan"
                data-uvp-trust-status={planTrustStatus}
              >
                <div>
                  <strong data-uvp-field="plan-display-name">
                    {plan.descriptor?.displayName ?? "Unnamed rule"}
                  </strong>{" "}
                  <span data-uvp-field="plan-trust-status" data-uvp-badge={planTrustStatus}>
                    {planTrustLabel}
                  </span>
                </div>

                {plan.descriptor !== undefined ? (
                  <dl data-uvp-section="plan-descriptor">
                    {plan.descriptor.regions.length > 0 ? (
                      <>
                        <dt>Regions</dt>
                        <dd data-uvp-field="plan-regions">{plan.descriptor.regions.join(", ")}</dd>
                      </>
                    ) : null}
                    {plan.descriptor.categories.length > 0 ? (
                      <>
                        <dt>Categories</dt>
                        <dd data-uvp-field="plan-categories">
                          {plan.descriptor.categories.join(", ")}
                        </dd>
                      </>
                    ) : null}
                    {plan.descriptor.capabilities.length > 0 ? (
                      <>
                        <dt>Capabilities</dt>
                        <dd data-uvp-field="plan-capabilities">
                          {plan.descriptor.capabilities.join(", ")}
                        </dd>
                      </>
                    ) : null}
                  </dl>
                ) : null}

                {plan.attestations.length > 0 ? (
                  <ul data-uvp-list="plan-attestations">
                    {plan.attestations.map((att) => {
                      const isRevoked =
                        att.status === "revoked" ||
                        att.onChainRevokedAt !== undefined ||
                        revokedUidSet.has(att.attestationUid.toLowerCase());
                      const effectiveStatus = isRevoked
                        ? "revoked"
                        : canMarkAttestationActive && att.status === "attested"
                          ? "attested"
                          : "unverified";
                      const statusLabel =
                        effectiveStatus === "revoked"
                          ? "Revoked"
                          : effectiveStatus === "attested"
                            ? "Active"
                            : "Not verified";
                      return (
                        <li
                          key={`${att.attestationUid}:${att.version}`}
                          data-uvp-item="plan-attestation"
                          data-uvp-attestation-status={effectiveStatus}
                        >
                          <span data-uvp-field="attester-name">{att.attesterName}</span>{" "}
                          <span data-uvp-field="attestation-level">{att.level}</span>{" "}
                          <span data-uvp-field="attestation-status">{statusLabel}</span>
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

                <details data-uvp-section="technical-details">
                  <summary>Technical details</summary>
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
                  {plan.attestations.length > 0 ? (
                    <ul>
                      {plan.attestations.map((att) => (
                        <li key={`${att.attestationUid}:${att.version}`}>
                          <span data-uvp-field="plan-attestation-uid">{att.attestationUid}</span>{" "}
                          <span data-uvp-field="attester-account">{att.attesterAccount}</span>
                          {att.onChainRevokedAt !== undefined ? (
                            <>
                              {" "}
                              <span data-uvp-field="plan-onchain-revoked-at">
                                {att.onChainRevokedAt}
                              </span>
                            </>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </details>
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
                    >
                      {presentedMilestone !== undefined ? (
                        <>
                          <strong data-uvp-field="milestone-title">
                            {presentedMilestone.title}
                          </strong>
                          {presentedMilestone.summary !== undefined ? (
                            <p data-uvp-field="milestone-summary">{presentedMilestone.summary}</p>
                          ) : null}
                        </>
                      ) : (
                        <span data-uvp-field="milestone-title">Recorded milestone</span>
                      )}
                      <details data-uvp-section="technical-details">
                        <summary>Technical details</summary>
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
                      </details>
                    </li>
                  );
                })}
              </ul>

              <details data-uvp-section="technical-details">
                <summary>Technical details</summary>
                <dl>
                  <dt>Rule ID</dt>
                  <dd data-uvp-field="plan-id">{order.planId}</dd>
                  <dt>Order ID</dt>
                  <dd data-uvp-field="order-id">{order.orderId}</dd>
                </dl>
              </details>
            </div>
          );
        })}
      </section>

      <section data-uvp-section="participants">
        <h3>Participants &amp; credentials</h3>
        {resolvedPack.participants.map((participant) => {
          const participantTrustStatus =
            proofPackResult === undefined || !trustedCaChecked
              ? "unverified"
              : trustedParticipantSidSet.has(participant.sid.toLowerCase())
                ? "trusted"
                : "untrusted";
          const participantTrustLabel =
            participantTrustStatus === "trusted"
              ? "Verified by trusted authority"
              : participantTrustStatus === "untrusted"
                ? "Not verified by a trusted authority"
                : proofPackResult === undefined
                  ? "Not verified"
                  : "Authority check not configured";

          return (
            <div
              key={participant.sid}
              data-uvp-item="participant"
              data-uvp-status={participant.onChainStatus}
              data-uvp-trust-status={participantTrustStatus}
            >
              <div>
                <strong data-uvp-field="display-name">
                  {participant.profile?.displayName ?? "Unnamed participant"}
                </strong>{" "}
                <span
                  data-uvp-field="participant-trust-status"
                  data-uvp-badge={participantTrustStatus}
                >
                  {participantTrustLabel}
                </span>{" "}
                <span data-uvp-field="onchain-status">
                  {participant.onChainStatus === "active"
                    ? "Registered on chain"
                    : "Registration status unknown"}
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
                      >
                        <span data-uvp-field="role-label">
                          {presentedRole?.label ?? "Assigned role"}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {participant.kybAttestations.length > 0 ? (
                <ul data-uvp-list="kyb-attestations">
                  {participant.kybAttestations.map((kyb) => {
                    const isRevoked =
                      kyb.status === "revoked" ||
                      kyb.onChainRevokedAt !== undefined ||
                      revokedUidSet.has(kyb.attestationUid.toLowerCase());
                    const effectiveStatus = isRevoked
                      ? "revoked"
                      : canMarkAttestationActive && kyb.status === "attested"
                        ? "attested"
                        : "unverified";
                    const statusLabel =
                      effectiveStatus === "revoked"
                        ? "Revoked"
                        : effectiveStatus === "attested"
                          ? "Active"
                          : "Not verified";
                    return (
                      <li
                        key={`${kyb.attestationUid}:${kyb.version}`}
                        data-uvp-item="kyb-attestation"
                        data-uvp-kyb-status={effectiveStatus}
                      >
                        <span data-uvp-field="kyb-registrar-name">{kyb.registrarName}</span>{" "}
                        <span data-uvp-field="kyb-level">{kyb.level}</span>{" "}
                        <span data-uvp-field="kyb-status">{statusLabel}</span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              <details data-uvp-section="technical-details">
                <summary>Technical details</summary>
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
                {participant.kybAttestations.length > 0 ? (
                  <ul>
                    {participant.kybAttestations.map((kyb) => (
                      <li key={`${kyb.attestationUid}:${kyb.version}`}>
                        <span data-uvp-field="kyb-attestation-uid">{kyb.attestationUid}</span>{" "}
                        <span data-uvp-field="kyb-registrar-account">{kyb.registrarAccount}</span>
                        {kyb.onChainRevokedAt !== undefined ? (
                          <>
                            {" "}
                            <span data-uvp-field="kyb-onchain-revoked-at">
                              {kyb.onChainRevokedAt}
                            </span>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </details>
            </div>
          );
        })}
      </section>

      <section data-uvp-section="document-fingerprints">
        <h3>Documents</h3>
        <div data-uvp-section="document-verification-summary">
          <span data-uvp-field="matched-document-count" data-uvp-count={matchedDocumentCount}>
            Matched: {matchedDocumentCount}
          </span>{" "}
          <span data-uvp-field="unverified-document-count" data-uvp-count={unverifiedDocumentCount}>
            Not provided: {unverifiedDocumentCount}
          </span>{" "}
          <span data-uvp-field="mismatched-document-count" data-uvp-count={mismatchedDocumentCount}>
            Mismatched: {mismatchedDocumentCount}
          </span>
        </div>

        <ul data-uvp-list="document-fingerprints">
          {resolvedDocuments.map(({ key, fingerprint: fp, resource, verification: docVer, status }) => (
            <li
              key={key}
              data-uvp-item="document-fingerprint"
              data-uvp-document-status={status}
            >
              <strong data-uvp-field="file-resource-title">
                {resource?.title ?? fp.fileKey}
              </strong>
              {resource?.mimeType !== undefined ? (
                <>
                  {" "}
                  <span data-uvp-field="file-resource-mime-type">{resource.mimeType}</span>
                </>
              ) : null}{" "}
              <span data-uvp-field="document-verification-status" data-uvp-badge={status}>
                {DOCUMENT_STATUS_LABELS[status]}
              </span>
              <details data-uvp-section="technical-details">
                <summary>Technical details</summary>
                <dl>
                  <dt>File key</dt>
                  <dd data-uvp-field="fingerprint-file-key">{fp.fileKey}</dd>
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
              </details>
            </li>
          ))}
        </ul>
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
