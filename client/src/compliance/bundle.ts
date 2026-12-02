// Two-layer compliance bundle assembler and verifier with pluggable
// CompliancePackPresenter. Preserves rawProofPack verbatim and verifies
// presenter-supplied contentBytes against on-chain documentFingerprints
// via keccak256. Store wire DTOs are single-sourced in @zhixu-store/contract;
// proof pack verification is single-sourced in store-read/verify.

import type {
  StoreComplianceProofDocumentFingerprint,
  StoreComplianceProofMilestone,
  StoreComplianceProofPack,
  StoreComplianceProofParticipantRole,
} from "@zhixu-store/contract";
import { keccak256, type Hex } from "viem";
import {
  verifyComplianceProofPack,
  type ComplianceProofPackVerificationResult,
  type VerifyComplianceOptions,
} from "../store-read/verify.js";

export const COMPLIANCE_BUNDLE_SCHEMA_VERSION = "uvp.complianceBundle.v1" as const;

export interface CompliancePackRolePresentation {
  readonly label: string;
}

export interface CompliancePackMilestonePresentation {
  readonly title: string;
  readonly summary?: string;
}

export interface CompliancePackResolvedFileResource {
  readonly title: string;
  readonly mimeType?: string;
  readonly summary?: Readonly<Record<string, unknown>>;
  readonly contentBytes?: Uint8Array;
}

export interface CompliancePackPresenter {
  readonly presenterId: string;
  describeRole?(
    role: StoreComplianceProofParticipantRole,
  ): CompliancePackRolePresentation | undefined;
  describeMilestone?(
    milestone: StoreComplianceProofMilestone,
  ): CompliancePackMilestonePresentation | undefined;
  resolveFileResource?(
    fingerprint: StoreComplianceProofDocumentFingerprint,
  ): Promise<CompliancePackResolvedFileResource | undefined>;
}

export interface ComplianceBundleRolePresentation {
  readonly sid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly label: string;
}

export interface ComplianceBundleMilestonePresentation {
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly sourceId: Hex;
  readonly signalId: Hex;
  readonly stageId?: Hex;
  readonly title: string;
  readonly summary?: string;
}

export interface ComplianceBundleFileResourcePresentation {
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly fileKey: string;
  readonly expectedPayloadHash: Hex;
  readonly title: string;
  readonly mimeType?: string;
  readonly summary?: Readonly<Record<string, unknown>>;
  readonly computedContentHash?: Hex;
  readonly contentHashMatches?: boolean;
}

export interface ComplianceBundlePresentation {
  readonly roles: readonly ComplianceBundleRolePresentation[];
  readonly milestones: readonly ComplianceBundleMilestonePresentation[];
  readonly fileResources: readonly ComplianceBundleFileResourcePresentation[];
}

export interface ComplianceBundle {
  readonly schemaVersion: typeof COMPLIANCE_BUNDLE_SCHEMA_VERSION;
  readonly assembledAt: string;
  readonly presenterId: string;
  readonly rawProofPack: StoreComplianceProofPack;
  readonly verification: ComplianceProofPackVerificationResult;
  readonly presentation?: ComplianceBundlePresentation;
}

export interface AssembleComplianceBundleOptions {
  readonly presenter?: CompliancePackPresenter;
  readonly verifyOptions?: VerifyComplianceOptions;
  readonly now?: () => Date;
}

export interface ComplianceBundleVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly proofPackVerification: ComplianceProofPackVerificationResult;
}

function fingerprintLookupKey(entry: {
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly fileKey: string;
}): string {
  return `${entry.planId.toLowerCase()}:${entry.orderId.toLowerCase()}:${entry.stageId.toLowerCase()}:${entry.fileKey}`;
}

export async function assembleComplianceBundle(
  rawProofPack: StoreComplianceProofPack,
  options?: AssembleComplianceBundleOptions,
): Promise<ComplianceBundle> {
  const proofPackVerification = await verifyComplianceProofPack(
    rawProofPack,
    options?.verifyOptions,
  );
  const assembledAt = (options?.now ?? (() => new Date()))().toISOString();
  const presenter = options?.presenter;

  if (presenter === undefined) {
    return {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt,
      presenterId: "raw",
      rawProofPack,
      verification: proofPackVerification,
    };
  }

  const roles: ComplianceBundleRolePresentation[] = [];
  if (presenter.describeRole !== undefined) {
    for (const participant of rawProofPack.participants) {
      for (const role of participant.roles) {
        const described = presenter.describeRole(role);
        if (described !== undefined) {
          roles.push({
            sid: participant.sid,
            planId: role.planId,
            orderId: role.orderId,
            stageId: role.stageId,
            label: described.label,
          });
        }
      }
    }
  }

  const milestones: ComplianceBundleMilestonePresentation[] = [];
  if (presenter.describeMilestone !== undefined) {
    for (const order of rawProofPack.orders) {
      for (const milestone of order.milestones) {
        const described = presenter.describeMilestone(milestone);
        if (described !== undefined) {
          milestones.push({
            planId: order.planId,
            orderId: order.orderId,
            sourceId: milestone.sourceId,
            signalId: milestone.signalId,
            ...(milestone.stageId !== undefined ? { stageId: milestone.stageId } : {}),
            title: described.title,
            ...(described.summary !== undefined ? { summary: described.summary } : {}),
          });
        }
      }
    }
  }

  const fileResources: ComplianceBundleFileResourcePresentation[] = [];
  const fileResourceErrors: string[] = [];
  if (presenter.resolveFileResource !== undefined) {
    for (const fingerprint of rawProofPack.documentFingerprints) {
      const resolved = await presenter.resolveFileResource(fingerprint);
      if (resolved !== undefined) {
        let computedContentHash: Hex | undefined;
        let contentHashMatches: boolean | undefined;
        if (resolved.contentBytes !== undefined) {
          computedContentHash = keccak256(resolved.contentBytes).toLowerCase() as Hex;
          contentHashMatches = computedContentHash === fingerprint.payload.toLowerCase();
          if (!contentHashMatches) {
            fileResourceErrors.push(`bundle_file_resource_hash_mismatch:${fingerprint.fileKey}`);
          }
        }
        fileResources.push({
          planId: fingerprint.planId,
          orderId: fingerprint.orderId,
          stageId: fingerprint.stageId,
          fileKey: fingerprint.fileKey,
          expectedPayloadHash: fingerprint.payload.toLowerCase() as Hex,
          title: resolved.title,
          ...(resolved.mimeType !== undefined ? { mimeType: resolved.mimeType } : {}),
          ...(resolved.summary !== undefined ? { summary: resolved.summary } : {}),
          ...(computedContentHash !== undefined ? { computedContentHash } : {}),
          ...(contentHashMatches !== undefined ? { contentHashMatches } : {}),
        });
      }
    }
  }

  const verification: ComplianceProofPackVerificationResult =
    fileResourceErrors.length === 0
      ? proofPackVerification
      : {
          ...proofPackVerification,
          valid: false,
          errors: [...proofPackVerification.errors, ...fileResourceErrors],
        };

  return {
    schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
    assembledAt,
    presenterId: presenter.presenterId,
    rawProofPack,
    verification,
    presentation: {
      roles,
      milestones,
      fileResources,
    },
  };
}

export async function verifyComplianceBundle(
  bundle: ComplianceBundle,
  options?: VerifyComplianceOptions,
): Promise<ComplianceBundleVerificationResult> {
  const errors: string[] = [];

  if (bundle.schemaVersion !== COMPLIANCE_BUNDLE_SCHEMA_VERSION) {
    errors.push("bundle_schema_version_invalid");
  }

  const proofPackVerification = await verifyComplianceProofPack(bundle.rawProofPack, options);
  errors.push(...proofPackVerification.errors);

  if (bundle.presentation?.fileResources !== undefined) {
    const fingerprintPayloads = new Map<string, string>();
    for (const fingerprint of bundle.rawProofPack.documentFingerprints) {
      fingerprintPayloads.set(
        fingerprintLookupKey(fingerprint),
        fingerprint.payload.toLowerCase(),
      );
    }

    const seenKeys = new Set<string>();
    for (const resource of bundle.presentation.fileResources) {
      const resourceKey = fingerprintLookupKey(resource);
      if (seenKeys.has(resourceKey)) {
        errors.push(`bundle_file_resource_duplicate:${resource.fileKey}`);
      } else {
        seenKeys.add(resourceKey);
      }

      const expectedPayload = fingerprintPayloads.get(resourceKey);
      const expectedHashMatchesPack =
        expectedPayload !== undefined &&
        resource.expectedPayloadHash.toLowerCase() === expectedPayload;

      if (expectedPayload === undefined) {
        errors.push(`bundle_file_resource_not_in_proof_pack:${resource.fileKey}`);
      } else if (!expectedHashMatchesPack) {
        errors.push(`bundle_file_resource_expected_hash_mismatch:${resource.fileKey}`);
      }

      if (
        resource.computedContentHash !== undefined ||
        resource.contentHashMatches !== undefined
      ) {
        if (
          resource.computedContentHash === undefined ||
          resource.contentHashMatches === undefined ||
          !expectedHashMatchesPack
        ) {
          errors.push(`bundle_file_resource_hash_mismatch:${resource.fileKey}`);
        } else {
          const computedMatches =
            resource.computedContentHash.toLowerCase() ===
            resource.expectedPayloadHash.toLowerCase();
          if (resource.contentHashMatches !== computedMatches || !computedMatches) {
            errors.push(`bundle_file_resource_hash_mismatch:${resource.fileKey}`);
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    proofPackVerification,
  };
}
