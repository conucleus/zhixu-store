// Offline and light-RPC verifiers for StoreComplianceProofPack,
// StoreDisclosureReceipt, ZhixuDescriptorDocument, and StoreZhixuAttestation:
// checks canonical hashes, EIP-712/EIP-1271 signatures, blinded Merkle proofs,
// and optional on-chain UVPComplianceAnchor state. Store specs and wire DTOs
// are single-sourced in @zhixu-store/contract; COMPLIANCE_ANCHOR_ABI is
// single-sourced in @uvp-eth/protocol-bindings.

import { COMPLIANCE_ANCHOR_ABI } from "@uvp-eth/protocol-bindings";
import {
  EIP1271_ABI,
  EIP1271_MAGIC_VALUE,
  ZERO_BYTES32,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  computeCanonicalPayloadHash,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  isValidHexSignature,
  parseZhixuDescriptorDocument,
  verifyDisclosureMerkleProof,
  type StoreComplianceProofPack,
  type StoreDisclosureReceipt,
  type StoreZhixuAttestation,
  type ZhixuDescriptorParseResult,
} from "@zhixu-store/contract";
import { hashTypedData, verifyTypedData, type Address, type Hex } from "viem";

export {
  ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  computeZhixuDescriptorHash,
  parseZhixuDescriptorDocument,
  type ZhixuDescriptorArtifactRef,
  type ZhixuDescriptorDocument,
  type ZhixuDescriptorLocalizedLabel,
  type ZhixuDescriptorParseResult,
  type ZhixuDescriptorSignalMeta,
  type ZhixuDescriptorStageMeta,
} from "@zhixu-store/contract";

const EIP1271_TIMEOUT_MS = 3_000;

export interface ComplianceAnchorReader {
  getCode?(args: { readonly address: Address }): Promise<Hex | undefined>;
  readContract(args: {
    readonly address: Address;
    readonly abi: typeof COMPLIANCE_ANCHOR_ABI | typeof EIP1271_ABI;
    readonly functionName:
      | "disclosureRootAnchoredAt"
      | "attestationRevokedAt"
      | "isValidSignature";
    readonly args: readonly unknown[];
  }): Promise<unknown>;
}

export interface VerifyComplianceOptions {
  readonly publicClient?: ComplianceAnchorReader;
  readonly anchorAddress?: Address;
  readonly expectedAnchorer?: Address;
  readonly allowUnanchored?: boolean;
  readonly eip1271Verifier?: (params: {
    readonly account: Address;
    readonly digest: Hex;
    readonly signature: Hex;
  }) => Promise<boolean>;
}

export interface DisclosureReceiptVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly anchoredAt?: number;
}

export interface ComplianceProofPackVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly computedPackHash: Hex;
  readonly onChainRevokedUids: readonly Hex[];
  readonly disclosureReceiptAnchoredAt?: number;
}

export interface VerifyZhixuAttestationInput {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly attestation: StoreZhixuAttestation;
  readonly currentDescriptorHash?: Hex;
}

export interface ZhixuAttestationVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly expectedUid?: Hex;
  readonly onChainRevokedAt?: number;
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/u;
const DECIMAL_RE = /^[0-9]+$/u;

function isNonZeroBytes32(value: unknown): value is Hex {
  return typeof value === "string" && BYTES32_RE.test(value) && value.toLowerCase() !== ZERO_BYTES32;
}

function hasPartialAnchorOptions(options?: VerifyComplianceOptions): boolean {
  return Boolean(options?.publicClient) !== Boolean(options?.anchorAddress);
}

function parseNonNegativeBigInt(raw: unknown): bigint | undefined {
  if (typeof raw === "bigint") {
    return raw >= 0n ? raw : undefined;
  }
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : undefined;
  }
  if (typeof raw === "string" && DECIMAL_RE.test(raw)) {
    return BigInt(raw);
  }
  return undefined;
}

type SignatureVerdict = "valid" | "invalid" | "eip1271_rpc_required";

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("eip1271_rpc_timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function verifyTypedDataSignature(
  params: {
    readonly address: Address;
    readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
    readonly types: Parameters<typeof verifyTypedData>[0]["types"];
    readonly primaryType: string;
    readonly message: Record<string, unknown>;
    readonly signature: Hex;
  },
  options?: VerifyComplianceOptions,
): Promise<SignatureVerdict> {
  if (!isValidHexSignature(params.signature)) {
    return "invalid";
  }

  if (params.signature.length === 132) {
    let eoaOk = false;
    try {
      eoaOk = await verifyTypedData({
        address: params.address,
        domain: params.domain as Parameters<typeof verifyTypedData>[0]["domain"],
        types: params.types as Parameters<typeof verifyTypedData>[0]["types"],
        primaryType: params.primaryType,
        message: params.message,
        signature: params.signature,
      });
    } catch {
      eoaOk = false;
    }
    if (eoaOk) {
      return "valid";
    }
  }

  const digest = hashTypedData({
    domain: params.domain as Parameters<typeof hashTypedData>[0]["domain"],
    types: params.types as Parameters<typeof hashTypedData>[0]["types"],
    primaryType: params.primaryType,
    message: params.message,
  });

  if (options?.eip1271Verifier) {
    const ok = await withTimeout(
      options.eip1271Verifier({
        account: params.address,
        digest,
        signature: params.signature,
      }),
      EIP1271_TIMEOUT_MS,
    );
    return ok ? "valid" : "invalid";
  }

  if (options?.publicClient && typeof options.publicClient.getCode === "function") {
    const code = await withTimeout(
      options.publicClient.getCode({ address: params.address }),
      EIP1271_TIMEOUT_MS,
    );
    if (code === undefined || code === "0x" || code.length <= 2) {
      return "invalid";
    }
    const result = await withTimeout(
      options.publicClient.readContract({
        address: params.address,
        abi: EIP1271_ABI,
        functionName: "isValidSignature",
        args: [digest, params.signature],
      }),
      EIP1271_TIMEOUT_MS,
    );
    return typeof result === "string" && result.toLowerCase() === EIP1271_MAGIC_VALUE
      ? "valid"
      : "invalid";
  }

  return params.signature.length !== 132 ? "eip1271_rpc_required" : "invalid";
}

export async function verifyDisclosureReceiptInclusion(
  receipt: StoreDisclosureReceipt,
  options?: VerifyComplianceOptions,
): Promise<DisclosureReceiptVerificationResult> {
  const errors: string[] = [];

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }

  try {
    const typed = buildDisclosureRequestTypedData({
      chainId: receipt.chainId,
      viewer: receipt.viewerAccount,
      targetSid: receipt.targetSid,
      planId: receipt.planId,
      orderId: receipt.orderId,
      scope: receipt.scope,
      purpose: receipt.purpose,
      nonce: receipt.nonce,
      issuedAt: receipt.issuedAt,
      expiresAt: receipt.expiresAt,
    });
    const sigVerdict = await verifyTypedDataSignature(
      {
        address: typed.message.viewer,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
        signature: receipt.viewerSignature,
      },
      options,
    );
    if (sigVerdict === "eip1271_rpc_required") {
      errors.push("disclosure_receipt_eip1271_rpc_required");
    } else if (sigVerdict !== "valid") {
      errors.push("disclosure_receipt_signature_invalid");
    }
  } catch {
    errors.push("disclosure_receipt_signature_error");
  }

  let expectedLeaf: Hex | undefined;
  try {
    expectedLeaf = computeDisclosureReceiptLeaf({
      chainId: receipt.chainId,
      viewerSid: receipt.viewerSid,
      targetSid: receipt.targetSid,
      planId: receipt.planId,
      orderId: receipt.orderId,
      scope: receipt.scope,
      disclosedHash: receipt.disclosedHash,
      nonce: receipt.nonce,
      salt: receipt.salt,
    });
    if (expectedLeaf !== receipt.receiptId.toLowerCase()) {
      errors.push("disclosure_receipt_id_mismatch");
    }
  } catch {
    errors.push("disclosure_receipt_leaf_invalid");
  }

  let anchoredAt: number | undefined;
  const lightRpcEnabled = Boolean(options?.publicClient && options.anchorAddress);

  if (receipt.anchorRoot === undefined) {
    if (receipt.merkleProof !== undefined) {
      errors.push("disclosure_receipt_unexpected_merkle_proof");
    }
    if (receipt.anchorTxHash !== undefined) {
      errors.push("disclosure_receipt_unexpected_anchor_tx_hash");
    }
    if (lightRpcEnabled && options?.allowUnanchored !== true) {
      errors.push("disclosure_receipt_unanchored");
    }
  } else {
    const anchorRootValid = isNonZeroBytes32(receipt.anchorRoot);
    if (!anchorRootValid) {
      errors.push("disclosure_receipt_anchor_root_invalid");
    } else if (!receipt.merkleProof) {
      errors.push("disclosure_receipt_missing_merkle_proof");
    } else if (expectedLeaf !== undefined) {
      try {
        if (!verifyDisclosureMerkleProof(expectedLeaf, receipt.merkleProof, receipt.anchorRoot)) {
          errors.push("disclosure_receipt_merkle_proof_invalid");
        }
      } catch {
        errors.push("disclosure_receipt_merkle_proof_invalid");
      }
    }

    if (receipt.anchorTxHash !== undefined && !isNonZeroBytes32(receipt.anchorTxHash)) {
      errors.push("disclosure_receipt_anchor_tx_hash_invalid");
    }

    if (lightRpcEnabled && options?.publicClient && options.anchorAddress) {
      if (!options.expectedAnchorer) {
        errors.push("invalid_anchor_verification_options");
      } else if (anchorRootValid) {
        const rawAnchoredAt = await options.publicClient.readContract({
          address: options.anchorAddress,
          abi: COMPLIANCE_ANCHOR_ABI,
          functionName: "disclosureRootAnchoredAt",
          args: [options.expectedAnchorer, receipt.anchorRoot],
        });
        const parsedAnchoredAt = parseNonNegativeBigInt(rawAnchoredAt);
        if (parsedAnchoredAt === undefined) {
          errors.push("disclosure_receipt_anchor_read_invalid");
        } else if (parsedAnchoredAt === 0n) {
          errors.push("disclosure_receipt_root_not_anchored_onchain");
        } else {
          anchoredAt = Number(parsedAnchoredAt);
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    ...(anchoredAt !== undefined ? { anchoredAt } : {}),
  };
}

export async function verifyComplianceProofPack(
  pack: StoreComplianceProofPack,
  options?: VerifyComplianceOptions,
): Promise<ComplianceProofPackVerificationResult> {
  const errors: string[] = [];
  const onChainRevokedUids: Hex[] = [];

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }

  const { packHash, disclosureReceipt, ...packBody } = pack;
  const computedPackHash = computeCanonicalPayloadHash(packBody);
  if (computedPackHash !== packHash.toLowerCase()) {
    errors.push("proof_pack_hash_mismatch");
  }

  for (const participant of pack.participants) {
    if (participant.profile) {
      const profile = participant.profile;
      if (
        !participant.account ||
        profile.registeredBy.toLowerCase() !== participant.account.toLowerCase()
      ) {
        errors.push(`profile_account_mismatch:${participant.sid}`);
      } else {
        try {
          const typed = buildSupplierProfileRecordTypedData({
            chainId: pack.chainId,
            sid: participant.sid,
            version: profile.version,
            entityType: profile.entityType,
            displayName: profile.displayName,
            regions: profile.regions,
            categories: profile.categories,
            capabilities: profile.capabilities,
            ...(profile.ownerSid ? { ownerSid: profile.ownerSid } : {}),
            ...(profile.codeAuditUri ? { codeAuditUri: profile.codeAuditUri } : {}),
            ...(profile.metadataUri ? { metadataUri: profile.metadataUri } : {}),
            visibility: profile.visibility,
            registeredBy: profile.registeredBy,
          });
          const verdict = await verifyTypedDataSignature(
            {
              address: typed.message.registeredBy,
              domain: typed.domain,
              types: typed.types,
              primaryType: typed.primaryType,
              message: typed.message,
              signature: profile.signature,
            },
            options,
          );
          if (verdict === "eip1271_rpc_required") {
            errors.push(`profile_eip1271_rpc_required:${participant.sid}`);
          } else if (verdict !== "valid") {
            errors.push(`profile_signature_invalid:${participant.sid}`);
          }
        } catch {
          errors.push(`profile_signature_error:${participant.sid}`);
        }
      }
    }

    for (const kyb of participant.kybAttestations) {
      let expectedUid: Hex | undefined;
      try {
        expectedUid = computeKybAttestationUid({
          chainId: pack.chainId,
          sid: participant.sid,
          registrarAccount: kyb.registrarAccount,
          version: kyb.version,
          proofHash: kyb.proofHash,
        });
        if (expectedUid !== kyb.attestationUid.toLowerCase()) {
          errors.push(`kyb_uid_mismatch:${participant.sid}:${kyb.version}`);
        }
      } catch {
        errors.push(`kyb_uid_invalid:${participant.sid}:${kyb.version}`);
      }

      const hasValidOnChainRevokedAt =
        kyb.onChainRevokedAt !== undefined &&
        DECIMAL_RE.test(kyb.onChainRevokedAt) &&
        BigInt(kyb.onChainRevokedAt) > 0n;
      if (expectedUid !== undefined && kyb.onChainRevokedAt !== undefined) {
        if (!hasValidOnChainRevokedAt) {
          errors.push(`kyb_onchain_revocation_timestamp_invalid:${expectedUid}`);
        } else if (kyb.status !== "revoked") {
          errors.push(`kyb_revocation_status_inconsistent:${expectedUid}`);
        }
      }

      try {
        const candidateStatuses: readonly ("attested" | "revoked")[] =
          hasValidOnChainRevokedAt ? ["attested", "revoked"] : [kyb.status];
        let sigVerdict: SignatureVerdict = "invalid";
        for (const candidateStatus of candidateStatuses) {
          const typed = buildSupplierKybAttestationRecordTypedData({
            chainId: pack.chainId,
            sid: participant.sid,
            version: kyb.version,
            ...(kyb.registrarSid ? { registrarSid: kyb.registrarSid } : {}),
            registrarName: kyb.registrarName,
            level: kyb.level,
            status: candidateStatus,
            attestedAt: kyb.attestedAt,
            ...(kyb.expiresAt ? { expiresAt: kyb.expiresAt } : {}),
            proofHash: kyb.proofHash,
            ...(kyb.proofUri ? { proofUri: kyb.proofUri } : {}),
            registrarAccount: kyb.registrarAccount,
          });
          const verdict = await verifyTypedDataSignature(
            {
              address: typed.message.registrarAccount,
              domain: typed.domain,
              types: typed.types,
              primaryType: typed.primaryType,
              message: typed.message,
              signature: kyb.signature,
            },
            options,
          );
          if (verdict === "valid") {
            sigVerdict = "valid";
            break;
          }
          if (verdict === "eip1271_rpc_required") {
            sigVerdict = "eip1271_rpc_required";
          }
        }
        if (sigVerdict === "eip1271_rpc_required") {
          errors.push(`kyb_eip1271_rpc_required:${participant.sid}:${kyb.version}`);
        } else if (sigVerdict !== "valid") {
          errors.push(`kyb_signature_invalid:${participant.sid}:${kyb.version}`);
        }
      } catch {
        errors.push(`kyb_signature_error:${participant.sid}:${kyb.version}`);
      }

      if (expectedUid !== undefined && options?.publicClient && options.anchorAddress) {
        const rawRevoked = await options.publicClient.readContract({
          address: options.anchorAddress,
          abi: COMPLIANCE_ANCHOR_ABI,
          functionName: "attestationRevokedAt",
          args: [kyb.registrarAccount, expectedUid],
        });
        const onChainRevokedAt = parseNonNegativeBigInt(rawRevoked);
        if (onChainRevokedAt === undefined) {
          errors.push(`kyb_onchain_revocation_read_invalid:${expectedUid}`);
        } else if (onChainRevokedAt === 0n) {
          if (kyb.onChainRevokedAt !== undefined) {
            errors.push(`kyb_onchain_revocation_not_found:${expectedUid}`);
          }
        } else {
          onChainRevokedUids.push(expectedUid);
          if (kyb.status !== "revoked") {
            errors.push(`kyb_revoked_onchain:${expectedUid}`);
          }
          if (
            kyb.onChainRevokedAt !== undefined &&
            (!DECIMAL_RE.test(kyb.onChainRevokedAt) ||
              BigInt(kyb.onChainRevokedAt) !== onChainRevokedAt)
          ) {
            errors.push(`kyb_onchain_revocation_timestamp_mismatch:${expectedUid}`);
          }
        }
      }
    }
  }

  let disclosureReceiptAnchoredAt: number | undefined;
  if (disclosureReceipt) {
    if (disclosureReceipt.chainId !== pack.chainId) {
      errors.push("disclosure_receipt_chain_id_mismatch");
    }
    if (disclosureReceipt.scope !== "proof_pack") {
      errors.push("disclosure_receipt_scope_mismatch");
    }
    if (
      disclosureReceipt.planId.toLowerCase() !== pack.rootOrder.planId.toLowerCase() ||
      disclosureReceipt.orderId.toLowerCase() !== pack.rootOrder.orderId.toLowerCase()
    ) {
      errors.push("disclosure_receipt_order_context_mismatch");
    }
    if (
      disclosureReceipt.asOfBlock !== undefined &&
      pack.asOfBlock !== undefined &&
      disclosureReceipt.asOfBlock !== pack.asOfBlock
    ) {
      errors.push("disclosure_receipt_as_of_block_mismatch");
    }
    const receiptCheck = await verifyDisclosureReceiptInclusion(disclosureReceipt, options);
    if (!receiptCheck.valid) {
      for (const err of receiptCheck.errors) {
        if (err !== "invalid_anchor_verification_options" || !errors.includes(err)) {
          errors.push(err);
        }
      }
    }
    disclosureReceiptAnchoredAt = receiptCheck.anchoredAt;
    const normalizedDisclosedSids = [
      ...new Set(disclosureReceipt.disclosedSids.map((s) => s.toLowerCase())),
    ].sort();
    const disclosedSidSet = new Set(normalizedDisclosedSids);
    const viewerSidLower = disclosureReceipt.viewerSid.toLowerCase();
    for (const participant of pack.participants) {
      const sidLower = participant.sid.toLowerCase();
      if (
        sidLower !== viewerSidLower &&
        participant.profile?.visibility !== "public" &&
        (participant.profile !== undefined || participant.kybAttestations.length > 0) &&
        !disclosedSidSet.has(sidLower)
      ) {
        errors.push(`disclosure_receipt_missing_disclosed_sid:${participant.sid}`);
      }
    }
    const expectedDisclosedHash = computeCanonicalPayloadHash({
      disclosedSids: normalizedDisclosedSids,
      payload: {
        ...packBody,
        packHash: computedPackHash,
      },
    });
    if (disclosureReceipt.disclosedHash.toLowerCase() !== expectedDisclosedHash) {
      errors.push("disclosure_receipt_payload_hash_mismatch");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    computedPackHash,
    onChainRevokedUids,
    ...(disclosureReceiptAnchoredAt !== undefined ? { disclosureReceiptAnchoredAt } : {}),
  };
}

export function verifyZhixuDescriptorDocument(
  raw: Uint8Array | string,
  expectedDescriptorHash: Hex,
): ZhixuDescriptorParseResult {
  return parseZhixuDescriptorDocument(raw, expectedDescriptorHash);
}

export async function verifyZhixuAttestation(
  input: VerifyZhixuAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<ZhixuAttestationVerificationResult> {
  const errors: string[] = [];
  const { chainId, planId, planHash, attestation, currentDescriptorHash } = input;

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }

  let expectedUid: Hex | undefined;
  try {
    expectedUid = computeZhixuAttestationUid({
      chainId,
      planId,
      planHash,
      ...(attestation.descriptorHash !== undefined
        ? { descriptorHash: attestation.descriptorHash }
        : {}),
      attesterAccount: attestation.attesterAccount,
      version: attestation.version,
      proofHash: attestation.proofHash,
    });
    if (
      typeof attestation.attestationUid !== "string" ||
      expectedUid !== attestation.attestationUid.toLowerCase()
    ) {
      errors.push("zhixu_attestation_uid_mismatch");
    }
  } catch {
    errors.push("zhixu_attestation_uid_invalid");
  }

  if (
    currentDescriptorHash !== undefined &&
    attestation.descriptorHash !== undefined &&
    attestation.descriptorHash.toLowerCase() !== currentDescriptorHash.toLowerCase()
  ) {
    errors.push("zhixu_attestation_descriptor_hash_mismatch");
  }

  const hasValidOnChainRevokedAt =
    attestation.onChainRevokedAt !== undefined &&
    DECIMAL_RE.test(attestation.onChainRevokedAt) &&
    BigInt(attestation.onChainRevokedAt) > 0n;
  if (attestation.onChainRevokedAt !== undefined) {
    if (!hasValidOnChainRevokedAt) {
      errors.push("zhixu_attestation_onchain_revocation_timestamp_invalid");
    } else if (attestation.status !== "revoked") {
      errors.push("zhixu_attestation_revocation_status_inconsistent");
    }
  }

  try {
    const candidateStatuses: readonly ("attested" | "revoked")[] =
      hasValidOnChainRevokedAt ? ["attested", "revoked"] : [attestation.status];
    let sigVerdict: SignatureVerdict = "invalid";
    for (const candidateStatus of candidateStatuses) {
      const typed = buildZhixuAttestationRecordTypedData({
        chainId,
        planId,
        planHash,
        ...(attestation.descriptorHash !== undefined
          ? { descriptorHash: attestation.descriptorHash }
          : {}),
        version: attestation.version,
        ...(attestation.attesterSid !== undefined
          ? { attesterSid: attestation.attesterSid }
          : {}),
        attesterName: attestation.attesterName,
        level: attestation.level,
        status: candidateStatus,
        attestedAt: attestation.attestedAt,
        ...(attestation.expiresAt !== undefined
          ? { expiresAt: attestation.expiresAt }
          : {}),
        proofHash: attestation.proofHash,
        ...(attestation.proofUri !== undefined
          ? { proofUri: attestation.proofUri }
          : {}),
        attesterAccount: attestation.attesterAccount,
      });
      const verdict = await verifyTypedDataSignature(
        {
          address: typed.message.attesterAccount,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
          signature: attestation.signature,
        },
        options,
      );
      if (verdict === "valid") {
        sigVerdict = "valid";
        break;
      }
      if (verdict === "eip1271_rpc_required") {
        sigVerdict = "eip1271_rpc_required";
      }
    }
    if (sigVerdict === "eip1271_rpc_required") {
      errors.push("zhixu_attestation_eip1271_rpc_required");
    } else if (sigVerdict !== "valid") {
      errors.push("zhixu_attestation_signature_invalid");
    }
  } catch {
    errors.push("zhixu_attestation_signature_error");
  }

  let onChainRevokedAt: number | undefined;
  if (expectedUid !== undefined && options?.publicClient && options.anchorAddress) {
    const rawRevoked = await options.publicClient.readContract({
      address: options.anchorAddress,
      abi: COMPLIANCE_ANCHOR_ABI,
      functionName: "attestationRevokedAt",
      args: [attestation.attesterAccount, expectedUid],
    });
    const parsedRevokedAt = parseNonNegativeBigInt(rawRevoked);
    if (parsedRevokedAt === undefined) {
      errors.push("zhixu_attestation_onchain_revocation_read_invalid");
    } else if (parsedRevokedAt === 0n) {
      if (attestation.onChainRevokedAt !== undefined) {
        errors.push("zhixu_attestation_onchain_revocation_not_found");
      }
    } else {
      onChainRevokedAt = Number(parsedRevokedAt);
      if (attestation.status !== "revoked") {
        errors.push("zhixu_attestation_revoked_onchain");
      }
      if (
        attestation.onChainRevokedAt !== undefined &&
        (!DECIMAL_RE.test(attestation.onChainRevokedAt) ||
          BigInt(attestation.onChainRevokedAt) !== parsedRevokedAt)
      ) {
        errors.push("zhixu_attestation_onchain_revocation_timestamp_mismatch");
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    ...(expectedUid !== undefined ? { expectedUid } : {}),
    ...(onChainRevokedAt !== undefined ? { onChainRevokedAt } : {}),
  };
}
