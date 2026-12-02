// Dual-mode compliance proof pack viewer supporting raw store mode and
// presenter-enriched ComplianceBundle mode without parsing fileResource contents.
// Store DTOs are single-sourced in @zhixu-store/contract; bundle and
// verification types are single-sourced in @zhixu-store/client.

import type {
  ComplianceBundle,
  ComplianceBundleFileResourcePresentation,
  ComplianceBundleMilestonePresentation,
  ComplianceBundleRolePresentation,
  ComplianceBundleVerificationResult,
} from "@zhixu-store/client/compliance";
import type { ComplianceProofPackVerificationResult } from "@zhixu-store/client/store-read";
import type { StoreComplianceProofPack } from "@zhixu-store/contract";

export interface CompliancePackViewerProps {
  readonly bundle?: ComplianceBundle;
  readonly proofPack?: StoreComplianceProofPack;
  readonly verification?:
    | ComplianceProofPackVerificationResult
    | ComplianceBundleVerificationResult;
  readonly onExportJson?: (payload: ComplianceBundle | StoreComplianceProofPack) => void;
  readonly className?: string;
}

function readDisclosureReceiptAnchoredAt(
  verification:
    | ComplianceProofPackVerificationResult
    | ComplianceBundleVerificationResult
    | undefined,
): number | undefined {
  if (verification === undefined) {
    return undefined;
  }
  return "proofPackVerification" in verification
    ? verification.proofPackVerification.disclosureReceiptAnchoredAt
    : verification.disclosureReceiptAnchoredAt;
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

function fileResourceKey(planId: string, orderId: string, stageId: string, fileKey: string): string {
  return `${planId.toLowerCase()}:${orderId.toLowerCase()}:${stageId.toLowerCase()}:${fileKey}`;
}

export function CompliancePackViewer({
  bundle,
  proofPack,
  verification,
  onExportJson,
  className,
}: CompliancePackViewerProps) {
  const resolvedPack = bundle?.rawProofPack ?? proofPack;
  const resolvedVerification = verification ?? bundle?.verification;
  const presentation = bundle?.presentation;
  const exportPayload = bundle ?? proofPack;

  if (resolvedPack === undefined) {
    return (
      <section
        data-uvp-component="compliance-pack-viewer"
        data-uvp-empty="true"
        className={className}
      >
        暂无合规证明包数据
      </section>
    );
  }

  const roleMap = new Map<string, ComplianceBundleRolePresentation>();
  const milestoneMap = new Map<string, ComplianceBundleMilestonePresentation>();
  const fileResourceMap = new Map<string, ComplianceBundleFileResourcePresentation>();

  const mismatchedFileKeys: string[] = [];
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
      fileResourceMap.set(
        fileResourceKey(item.planId, item.orderId, item.stageId, item.fileKey),
        item,
      );
      if (item.contentHashMatches === false) {
        mismatchedFileKeys.push(item.fileKey);
      }
    }
  }

  const verificationErrors: string[] = [...(resolvedVerification?.errors ?? [])];
  for (const fileKey of mismatchedFileKeys) {
    const errorCode = `bundle_file_resource_hash_mismatch:${fileKey}`;
    if (!verificationErrors.includes(errorCode)) {
      verificationErrors.push(errorCode);
    }
  }

  const disclosureReceiptAnchoredAt = readDisclosureReceiptAnchoredAt(resolvedVerification);
  const verificationStatus =
    mismatchedFileKeys.length > 0
      ? "invalid"
      : resolvedVerification === undefined
        ? "unverified"
        : resolvedVerification.valid
          ? "valid"
          : "invalid";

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
            ? "验真通过"
            : verificationStatus === "invalid"
              ? "验真失败"
              : "未验真"}
        </div>

        <dl data-uvp-section="verification-meta">
          <dt>packHash</dt>
          <dd data-uvp-field="pack-hash">{resolvedPack.packHash}</dd>
          {resolvedPack.asOfBlock !== undefined ? (
            <>
              <dt>asOfBlock</dt>
              <dd data-uvp-field="as-of-block">{resolvedPack.asOfBlock}</dd>
            </>
          ) : null}
          {disclosureReceiptAnchoredAt !== undefined ? (
            <>
              <dt>disclosureReceiptAnchoredAt</dt>
              <dd data-uvp-field="disclosure-receipt-anchored-at">
                {disclosureReceiptAnchoredAt}
              </dd>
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

        {onExportJson !== undefined && exportPayload !== undefined ? (
          <button
            type="button"
            data-uvp-action="export-json"
            onClick={() => onExportJson(exportPayload)}
          >
            导出 JSON
          </button>
        ) : null}
      </header>

      <section data-uvp-section="orders">
        <h3>订单与里程碑</h3>
        {resolvedPack.orders.map((order) => (
          <div
            key={`${order.planId}:${order.orderId}`}
            data-uvp-item="order"
            data-uvp-relation={order.relationToRoot}
          >
            <dl>
              <dt>planId</dt>
              <dd data-uvp-field="plan-id">{order.planId}</dd>
              <dt>orderId</dt>
              <dd data-uvp-field="order-id">{order.orderId}</dd>
              <dt>relation</dt>
              <dd data-uvp-field="relation">{order.relationToRoot}</dd>
            </dl>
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
                        <strong data-uvp-field="milestone-title">{presentedMilestone.title}</strong>
                        {presentedMilestone.summary !== undefined ? (
                          <p data-uvp-field="milestone-summary">{presentedMilestone.summary}</p>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <span data-uvp-field="milestone-source-id">{milestone.sourceId}</span>
                        <span data-uvp-field="milestone-signal-id">{milestone.signalId}</span>
                        {milestone.stageId !== undefined ? (
                          <span data-uvp-field="milestone-stage-id">{milestone.stageId}</span>
                        ) : null}
                      </>
                    )}
                    <span data-uvp-field="milestone-submitter">{milestone.submitter}</span>
                    <span data-uvp-field="milestone-payload-hash">{milestone.payloadHash}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </section>

      <section data-uvp-section="participants">
        <h3>参与方与 KYB 背书</h3>
        {resolvedPack.participants.map((participant) => (
          <div
            key={participant.sid}
            data-uvp-item="participant"
            data-uvp-status={participant.onChainStatus}
          >
            <dl>
              <dt>SID</dt>
              <dd data-uvp-field="sid">{participant.sid}</dd>
              {participant.account !== undefined ? (
                <>
                  <dt>账户</dt>
                  <dd data-uvp-field="account">{participant.account}</dd>
                </>
              ) : null}
              <dt>链上状态</dt>
              <dd data-uvp-field="onchain-status">{participant.onChainStatus}</dd>
              {participant.profile?.displayName !== undefined ? (
                <>
                  <dt>档案名称</dt>
                  <dd data-uvp-field="display-name">{participant.profile.displayName}</dd>
                </>
              ) : null}
            </dl>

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
                    {presentedRole !== undefined ? (
                      <span data-uvp-field="role-label">{presentedRole.label}</span>
                    ) : (
                      <span data-uvp-field="role-stage-id">{role.stageId}</span>
                    )}
                  </li>
                );
              })}
            </ul>

            <ul data-uvp-list="kyb-attestations">
              {participant.kybAttestations.map((kyb) => (
                <li
                  key={`${kyb.attestationUid}:${kyb.version}`}
                  data-uvp-item="kyb-attestation"
                  data-uvp-kyb-status={kyb.status}
                >
                  <span data-uvp-field="kyb-attestation-uid">{kyb.attestationUid}</span>
                  <span data-uvp-field="kyb-registrar-name">{kyb.registrarName}</span>
                  <span data-uvp-field="kyb-level">{kyb.level}</span>
                  <span data-uvp-field="kyb-status">{kyb.status}</span>
                  <span
                    data-uvp-field="kyb-registrar-authorized"
                    data-uvp-value={String(kyb.registrarAuthorized)}
                  >
                    {kyb.registrarAuthorized ? "授权有效" : "未授权"}
                  </span>
                  {kyb.authorizedAtEvent !== undefined ? (
                    <span
                      data-uvp-field="kyb-authorized-at-event"
                      data-uvp-value={String(kyb.authorizedAtEvent)}
                    >
                      {kyb.authorizedAtEvent ? "签发时已授权" : "签发时未授权"}
                    </span>
                  ) : null}
                  {kyb.onChainRevokedAt !== undefined ? (
                    <span data-uvp-field="kyb-onchain-revoked-at">{kyb.onChainRevokedAt}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      <section data-uvp-section="document-fingerprints">
        <h3>文档指纹</h3>
        <ul data-uvp-list="document-fingerprints">
          {resolvedPack.documentFingerprints.map((fp) => {
            const resolvedResource = fileResourceMap.get(
              fileResourceKey(fp.planId, fp.orderId, fp.stageId, fp.fileKey),
            );
            return (
              <li
                key={`${fp.planId}:${fp.orderId}:${fp.stageId}:${fp.fileKey}`}
                data-uvp-item="document-fingerprint"
              >
                {resolvedResource !== undefined ? (
                  <>
                    <strong data-uvp-field="file-resource-title">{resolvedResource.title}</strong>
                    {resolvedResource.mimeType !== undefined ? (
                      <span data-uvp-field="file-resource-mime-type">
                        {resolvedResource.mimeType}
                      </span>
                    ) : null}
                    {resolvedResource.contentHashMatches !== undefined ? (
                      <span
                        data-uvp-field="content-hash-match"
                        data-uvp-hash-match={resolvedResource.contentHashMatches ? "true" : "false"}
                      >
                        {resolvedResource.contentHashMatches ? "内容哈希校验通过" : "内容哈希不匹配"}
                      </span>
                    ) : null}
                  </>
                ) : (
                  <span data-uvp-field="fingerprint-stage-id">{fp.stageId}</span>
                )}
                <span data-uvp-field="fingerprint-file-key">{fp.fileKey}</span>
                <code data-uvp-field="fingerprint-hash">{fp.payload}</code>
              </li>
            );
          })}
        </ul>
      </section>
    </article>
  );
}
