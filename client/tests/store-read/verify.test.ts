// Offline & light-RPC verification invariants for StoreComplianceProofPack,
// StoreDisclosureReceipt, ZhixuDescriptorDocument, and StoreZhixuAttestation:
// canonical packHash, EIP-712/EIP-1271 signatures, profile account binding,
// KYB/KYZ revocation consistency, blinded Merkle proofs, context binding, and
// fail-closed on-chain UVPComplianceAnchor checks.

import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { onchainSignalId, onchainStageId } from "@uvp-eth/protocol-bindings";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  computeZhixuDescriptorHash,
  verifyComplianceProofPack,
  verifyDisclosureReceiptInclusion,
  verifyZhixuAttestation,
  verifyZhixuDescriptorDocument,
  type ComplianceAnchorReader,
  type StoreComplianceProofPack,
  type StoreDisclosureReceipt,
  type StoreSupplierKybAttestation,
  type StoreZhixuAttestation,
} from "../../src/store-read/index.js";
import {
  ZERO_BYTES32,
  buildDisclosureMerkleTree,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  computeCanonicalPayloadHash,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
} from "../../src/typed-data/index.js";

const CHAIN_ID = 31337;
const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}`;
const ANCHOR_ADDRESS = "0x0000000000000000000000000000000000000999" as Address;
const ANCHORER_ADDRESS = "0x0000000000000000000000000000000000000888" as Address;

async function buildSignedFixture(overrides?: {
  readonly kybSignedStatus?: "attested" | "revoked";
  readonly kybPackStatus?: "attested" | "revoked";
  readonly kybOnChainRevokedAt?: string;
  readonly profileRegisteredByAcct?: ReturnType<typeof privateKeyToAccount>;
  readonly participantAccount?: Address | undefined;
  readonly omitParticipantAccount?: boolean;
}) {
  const supplierAcct = privateKeyToAccount(generatePrivateKey());
  const registrarAcct = privateKeyToAccount(generatePrivateKey());
  const viewerAcct = privateKeyToAccount(generatePrivateKey());
  const profileSigner = overrides?.profileRegisteredByAcct ?? supplierAcct;

  const sid = b32("11");
  const viewerSid = b32("22");
  const planId = b32("31");
  const orderId = b32("32");
  const proofHash = b32("44");
  const nonce = b32("55");
  const salt = b32("66");

  const profileTyped = buildSupplierProfileRecordTypedData({
    chainId: CHAIN_ID,
    sid,
    version: 1,
    entityType: "organization",
    displayName: "Verified Logistics",
    regions: ["CN"],
    categories: ["freight"],
    capabilities: ["deliver"],
    visibility: "private",
    registeredBy: profileSigner.address,
  });
  const profileSignature = await profileSigner.signTypedData(profileTyped);

  const kybSignedStatus = overrides?.kybSignedStatus ?? "attested";
  const kybPackStatus = overrides?.kybPackStatus ?? kybSignedStatus;
  const kybTyped = buildSupplierKybAttestationRecordTypedData({
    chainId: CHAIN_ID,
    sid,
    version: 1,
    registrarName: "Gov Registrar",
    level: "tier-2",
    status: kybSignedStatus,
    attestedAt: "2026-11-26T00:00:00.000Z",
    proofHash,
    registrarAccount: registrarAcct.address,
  });
  const kybSignature = await registrarAcct.signTypedData(kybTyped);
  const attestationUid = computeKybAttestationUid({
    chainId: CHAIN_ID,
    sid,
    registrarAccount: registrarAcct.address,
    version: 1,
    proofHash,
  });

  const kybEntry: StoreSupplierKybAttestation = {
    attestationUid,
    version: 1,
    registrarAccount: registrarAcct.address.toLowerCase() as Address,
    registrarAuthorized: true,
    authorizedAtEvent: true,
    ...(overrides?.kybOnChainRevokedAt !== undefined
      ? { onChainRevokedAt: overrides.kybOnChainRevokedAt }
      : {}),
    registrarName: "Gov Registrar",
    level: "tier-2",
    status: kybPackStatus,
    attestedAt: "2026-11-26T00:00:00.000Z",
    proofHash,
    signature: kybSignature,
    createdAt: "2026-11-26T00:00:00.000Z",
  };

  const participantAccount = overrides?.omitParticipantAccount
    ? undefined
    : (overrides?.participantAccount ?? (supplierAcct.address.toLowerCase() as Address));

  const packBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt: "2026-11-26T12:00:00.000Z",
    chainId: CHAIN_ID,
    asOfBlock: "42",
    rootOrder: { planId, orderId },
    orders: [],
    dockLinks: [],
    participants: [
      {
        sid,
        ...(participantAccount !== undefined ? { account: participantAccount } : {}),
        onChainStatus: "active" as const,
        roles: [{ planId, orderId, stageId: b32("77") }],
        profile: {
          version: 1,
          entityType: "organization" as const,
          visibility: "private" as const,
          displayName: "Verified Logistics",
          regions: ["CN"],
          categories: ["freight"],
          capabilities: ["deliver"],
          registeredBy: profileSigner.address.toLowerCase() as Address,
          signature: profileSignature,
          createdAt: "2026-11-26T00:00:00.000Z",
        },
        kybAttestations: [kybEntry],
      },
    ],
    documentFingerprints: [],
  };
  const packHash = computeCanonicalPayloadHash(packBody);
  const disclosedHash = computeCanonicalPayloadHash({
    disclosedSids: [sid],
    payload: { ...packBody, packHash },
  });

  const reqTyped = buildDisclosureRequestTypedData({
    chainId: CHAIN_ID,
    viewer: viewerAcct.address,
    planId,
    orderId,
    scope: "proof_pack",
    purpose: "compliance_audit",
    nonce,
    issuedAt: 1_760_000_000,
    expiresAt: 1_760_000_300,
  });
  const viewerSignature = await viewerAcct.signTypedData(reqTyped);
  const leaf = computeDisclosureReceiptLeaf({
    chainId: CHAIN_ID,
    viewerSid,
    targetSid: b32("0"),
    planId,
    orderId,
    scope: "proof_pack",
    disclosedHash,
    nonce,
    salt,
  });
  const tree = buildDisclosureMerkleTree([leaf, b32("88")]);

  const receipt: StoreDisclosureReceipt = {
    receiptId: leaf,
    chainId: CHAIN_ID,
    viewerAccount: viewerAcct.address.toLowerCase() as Address,
    viewerSid,
    targetSid: b32("0"),
    planId,
    orderId,
    scope: "proof_pack",
    purpose: "compliance_audit",
    disclosedSids: [sid],
    disclosedHash,
    salt,
    nonce,
    issuedAt: 1_760_000_000,
    expiresAt: 1_760_000_300,
    viewerSignature,
    anchorRoot: tree.root,
    anchorTxHash: b32("99"),
    merkleProof: tree.proofs[0]!,
    createdAt: "2026-11-26T12:00:00.000Z",
  };

  const pack: StoreComplianceProofPack = {
    ...packBody,
    packHash,
    disclosureReceipt: receipt,
  };

  return {
    sid,
    viewerSid,
    planId,
    orderId,
    nonce,
    salt,
    attestationUid,
    packBody,
    packHash,
    disclosedHash,
    receipt,
    pack,
    viewerAcct,
  };
}

describe("offline compliance proof pack & disclosure receipt verifiers", () => {
  it("verifies signed proof pack, blinded Merkle receipt with expectedAnchorer, and detects tampering or on-chain revocation", async () => {
    const { attestationUid, receipt, pack } = await buildSignedFixture();

    const offlineOk = await verifyComplianceProofPack(pack);
    expect(offlineOk.valid).toBe(true);
    expect(offlineOk.errors).toEqual([]);

    const capturedArgs: Array<{ functionName: string; args: readonly unknown[] }> = [];
    const okReader: ComplianceAnchorReader = {
      readContract: async ({ functionName, args }) => {
        capturedArgs.push({ functionName, args });
        return functionName === "disclosureRootAnchoredAt" ? 1_760_000_100n : 0n;
      },
    };

    const receiptOk = await verifyDisclosureReceiptInclusion(receipt, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: okReader,
    });
    expect(receiptOk.valid).toBe(true);
    expect(receiptOk.anchoredAt).toBe(1_760_000_100);
    expect(capturedArgs[0]).toEqual({
      functionName: "disclosureRootAnchoredAt",
      args: [ANCHORER_ADDRESS, receipt.anchorRoot],
    });

    const packLightOk = await verifyComplianceProofPack(pack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: okReader,
    });
    expect(packLightOk.valid).toBe(true);
    expect(packLightOk.disclosureReceiptAnchoredAt).toBe(1_760_000_100);

    const upperPackHashOk = await verifyComplianceProofPack({
      ...pack,
      packHash: pack.packHash.toUpperCase() as Hex,
    });
    expect(upperPackHashOk.valid).toBe(true);
    expect(upperPackHashOk.errors).toEqual([]);

    const tampered = await verifyComplianceProofPack({ ...pack, packHash: b32("dead") });
    expect(tampered.valid).toBe(false);
    expect(tampered.errors).toContain("proof_pack_hash_mismatch");

    const revokedOnChain = await verifyComplianceProofPack(pack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: {
        readContract: async ({ functionName }) =>
          functionName === "attestationRevokedAt" ? 1_760_000_200n : 1_760_000_100n,
      },
    });
    expect(revokedOnChain.valid).toBe(false);
    expect(revokedOnChain.onChainRevokedUids).toEqual([attestationUid]);
    expect(revokedOnChain.errors).toContain(`kyb_revoked_onchain:${attestationUid}`);
  });

  it("rejects profile signed by an account other than participant.account or when participant.account is missing", async () => {
    const attackerAcct = privateKeyToAccount(generatePrivateKey());
    const forged = await buildSignedFixture({ profileRegisteredByAcct: attackerAcct });
    const forgedResult = await verifyComplianceProofPack(forged.pack);
    expect(forgedResult.valid).toBe(false);
    expect(forgedResult.errors).toContain(`profile_account_mismatch:${forged.sid}`);

    const missingAccount = await buildSignedFixture({ omitParticipantAccount: true });
    const missingAccountResult = await verifyComplianceProofPack(missingAccount.pack);
    expect(missingAccountResult.valid).toBe(false);
    expect(missingAccountResult.errors).toContain(`profile_account_mismatch:${missingAccount.sid}`);
  });

  it("validates KYB onChainRevokedAt consistency, dual revocation, and light-RPC revocation timestamps", async () => {
    const inconsistent = await buildSignedFixture({
      kybSignedStatus: "attested",
      kybPackStatus: "attested",
      kybOnChainRevokedAt: "1760000200",
    });
    const inconsistentResult = await verifyComplianceProofPack(inconsistent.pack);
    expect(inconsistentResult.valid).toBe(false);
    expect(inconsistentResult.errors).toContain(
      `kyb_revocation_status_inconsistent:${inconsistent.attestationUid}`,
    );

    const onChainOnlyRevoked = await buildSignedFixture({
      kybSignedStatus: "attested",
      kybPackStatus: "revoked",
      kybOnChainRevokedAt: "1760000200",
    });
    const onChainOnlyOffline = await verifyComplianceProofPack(onChainOnlyRevoked.pack);
    expect(onChainOnlyOffline.valid).toBe(true);

    const onChainOnlyLightOk = await verifyComplianceProofPack(onChainOnlyRevoked.pack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: {
        readContract: async ({ functionName }) =>
          functionName === "attestationRevokedAt" ? 1_760_000_200n : 1_760_000_100n,
      },
    });
    expect(onChainOnlyLightOk.valid).toBe(true);
    expect(onChainOnlyLightOk.onChainRevokedUids).toEqual([onChainOnlyRevoked.attestationUid]);

    const dualRevoked = await buildSignedFixture({
      kybSignedStatus: "revoked",
      kybPackStatus: "revoked",
      kybOnChainRevokedAt: "1760000200",
    });
    const dualRevokedLightOk = await verifyComplianceProofPack(dualRevoked.pack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: {
        readContract: async ({ functionName }) =>
          functionName === "attestationRevokedAt" ? 1_760_000_200n : 1_760_000_100n,
      },
    });
    expect(dualRevokedLightOk.valid).toBe(true);
    expect(dualRevokedLightOk.onChainRevokedUids).toEqual([dualRevoked.attestationUid]);

    const forgedRevokedAtNotOnChain = await verifyComplianceProofPack(onChainOnlyRevoked.pack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: {
        readContract: async ({ functionName }) =>
          functionName === "attestationRevokedAt" ? 0n : 1_760_000_100n,
      },
    });
    expect(forgedRevokedAtNotOnChain.valid).toBe(false);
    expect(forgedRevokedAtNotOnChain.errors).toContain(
      `kyb_onchain_revocation_not_found:${onChainOnlyRevoked.attestationUid}`,
    );

    const mismatchedTimestamp = await verifyComplianceProofPack(onChainOnlyRevoked.pack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: {
        readContract: async ({ functionName }) =>
          functionName === "attestationRevokedAt" ? 1_760_000_999n : 1_760_000_100n,
      },
    });
    expect(mismatchedTimestamp.valid).toBe(false);
    expect(mismatchedTimestamp.errors).toContain(
      `kyb_onchain_revocation_timestamp_mismatch:${onChainOnlyRevoked.attestationUid}`,
    );
  });

  it("enforces light-RPC anchoring, expectedAnchorer, partial options fail-closed, and merkleProof shape", async () => {
    const { receipt, pack } = await buildSignedFixture();
    const {
      anchorRoot: _droppedRoot,
      anchorTxHash: _droppedTxHash,
      merkleProof: _droppedProof,
      ...unanchoredReceipt
    } = receipt;

    const reader: ComplianceAnchorReader = {
      readContract: async () => 1_760_000_100n,
    };

    const unanchoredRejected = await verifyDisclosureReceiptInclusion(unanchoredReceipt, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: reader,
    });
    expect(unanchoredRejected.valid).toBe(false);
    expect(unanchoredRejected.errors).toContain("disclosure_receipt_unanchored");

    const unanchoredAllowed = await verifyDisclosureReceiptInclusion(unanchoredReceipt, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: reader,
      allowUnanchored: true,
    });
    expect(unanchoredAllowed.valid).toBe(true);

    const unexpectedProof = await verifyDisclosureReceiptInclusion(
      { ...unanchoredReceipt, merkleProof: [b32("1")] },
      {
        anchorAddress: ANCHOR_ADDRESS,
        expectedAnchorer: ANCHORER_ADDRESS,
        publicClient: reader,
        allowUnanchored: true,
      },
    );
    expect(unexpectedProof.valid).toBe(false);
    expect(unexpectedProof.errors).toContain("disclosure_receipt_unexpected_merkle_proof");

    const unexpectedAnchorTxHash = await verifyDisclosureReceiptInclusion(
      { ...unanchoredReceipt, anchorTxHash: b32("99") },
      {
        anchorAddress: ANCHOR_ADDRESS,
        expectedAnchorer: ANCHORER_ADDRESS,
        publicClient: reader,
        allowUnanchored: true,
      },
    );
    expect(unexpectedAnchorTxHash.valid).toBe(false);
    expect(unexpectedAnchorTxHash.errors).toContain("disclosure_receipt_unexpected_anchor_tx_hash");

    const { anchorTxHash: _omittedTxHash, ...anchoredWithoutTxHash } = receipt;
    const anchoredWithoutTxHashOk = await verifyDisclosureReceiptInclusion(anchoredWithoutTxHash, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
      publicClient: reader,
    });
    expect(anchoredWithoutTxHashOk.valid).toBe(true);

    const missingAnchorer = await verifyDisclosureReceiptInclusion(receipt, {
      anchorAddress: ANCHOR_ADDRESS,
      publicClient: reader,
    });
    expect(missingAnchorer.valid).toBe(false);
    expect(missingAnchorer.errors).toContain("invalid_anchor_verification_options");

    const onlyClient = await verifyComplianceProofPack(pack, { publicClient: reader });
    expect(onlyClient.valid).toBe(false);
    expect(onlyClient.errors).toContain("invalid_anchor_verification_options");

    const onlyAddress = await verifyComplianceProofPack(pack, { anchorAddress: ANCHOR_ADDRESS });
    expect(onlyAddress.valid).toBe(false);
    expect(onlyAddress.errors).toContain("invalid_anchor_verification_options");
  });

  it("rejects disclosureReceipt context binding mismatches on chainId, scope, planId, and orderId", async () => {
    const { receipt, pack } = await buildSignedFixture();

    const wrongChain = await verifyComplianceProofPack({
      ...pack,
      disclosureReceipt: { ...receipt, chainId: CHAIN_ID + 1 },
    });
    expect(wrongChain.valid).toBe(false);
    expect(wrongChain.errors).toContain("disclosure_receipt_chain_id_mismatch");

    const wrongScope = await verifyComplianceProofPack({
      ...pack,
      disclosureReceipt: { ...receipt, scope: "profile" },
    });
    expect(wrongScope.valid).toBe(false);
    expect(wrongScope.errors).toContain("disclosure_receipt_scope_mismatch");

    const wrongOrder = await verifyComplianceProofPack({
      ...pack,
      disclosureReceipt: { ...receipt, orderId: b32("9999") },
    });
    expect(wrongOrder.valid).toBe(false);
    expect(wrongOrder.errors).toContain("disclosure_receipt_order_context_mismatch");
  });

  it("converts malformed leaf/merkle/uid inputs to named errors and avoids readContract on invalid anchorRoot", async () => {
    const { receipt, pack } = await buildSignedFixture();
    let readContractCalls = 0;
    const reader: ComplianceAnchorReader = {
      readContract: async () => {
        readContractCalls += 1;
        return 1_760_000_100n;
      },
    };

    const badAnchorRoot = await verifyDisclosureReceiptInclusion(
      { ...receipt, anchorRoot: "0x1234" as Hex },
      {
        anchorAddress: ANCHOR_ADDRESS,
        expectedAnchorer: ANCHORER_ADDRESS,
        publicClient: reader,
      },
    );
    expect(badAnchorRoot.valid).toBe(false);
    expect(badAnchorRoot.errors).toContain("disclosure_receipt_anchor_root_invalid");
    expect(readContractCalls).toBe(0);

    const zeroAnchorRoot = await verifyDisclosureReceiptInclusion(
      { ...receipt, anchorRoot: ZERO_BYTES32 },
      {
        anchorAddress: ANCHOR_ADDRESS,
        expectedAnchorer: ANCHORER_ADDRESS,
        publicClient: reader,
      },
    );
    expect(zeroAnchorRoot.valid).toBe(false);
    expect(zeroAnchorRoot.errors).toContain("disclosure_receipt_anchor_root_invalid");
    expect(readContractCalls).toBe(0);

    const zeroAnchorTxHash = await verifyDisclosureReceiptInclusion({
      ...receipt,
      anchorTxHash: ZERO_BYTES32,
    });
    expect(zeroAnchorTxHash.valid).toBe(false);
    expect(zeroAnchorTxHash.errors).toContain("disclosure_receipt_anchor_tx_hash_invalid");

    const badAnchorTxHash = await verifyDisclosureReceiptInclusion({
      ...receipt,
      anchorTxHash: "0x1234" as Hex,
    });
    expect(badAnchorTxHash.valid).toBe(false);
    expect(badAnchorTxHash.errors).toContain("disclosure_receipt_anchor_tx_hash_invalid");

    const badLeaf = await verifyDisclosureReceiptInclusion({
      ...receipt,
      nonce: b32("0"),
    });
    expect(badLeaf.valid).toBe(false);
    expect(badLeaf.errors).toContain("disclosure_receipt_leaf_invalid");

    const badMerkleElement = await verifyDisclosureReceiptInclusion({
      ...receipt,
      merkleProof: ["0xnotbytes32" as Hex],
    });
    expect(badMerkleElement.valid).toBe(false);
    expect(badMerkleElement.errors).toContain("disclosure_receipt_merkle_proof_invalid");

    const badKybUid = await verifyComplianceProofPack({
      ...pack,
      participants: [
        {
          ...pack.participants[0]!,
          kybAttestations: [
            {
              ...pack.participants[0]!.kybAttestations[0]!,
              proofHash: "0xbad" as Hex,
            },
          ],
        },
      ],
    });
    expect(badKybUid.valid).toBe(false);
    expect(badKybUid.errors).toContain(`kyb_uid_invalid:${pack.participants[0]!.sid}:1`);
  });

  it("verifies non-65-byte contract signatures via EIP-1271 light RPC and fails closed offline with *_eip1271_rpc_required", async () => {
    const { receipt, pack } = await buildSignedFixture();
    const contractSig = ("0x" + "ab".repeat(96)) as Hex;

    const contractReceipt = { ...receipt, viewerSignature: contractSig };
    const contractPack = {
      ...pack,
      participants: [
        {
          ...pack.participants[0]!,
          profile: {
            ...pack.participants[0]!.profile!,
            signature: contractSig,
          },
          kybAttestations: [
            {
              ...pack.participants[0]!.kybAttestations[0]!,
              signature: contractSig,
            },
          ],
        },
      ],
      disclosureReceipt: contractReceipt,
    };

    const offlineReceipt = await verifyDisclosureReceiptInclusion(contractReceipt);
    expect(offlineReceipt.valid).toBe(false);
    expect(offlineReceipt.errors).toContain("disclosure_receipt_eip1271_rpc_required");

    const offlinePack = await verifyComplianceProofPack(contractPack);
    expect(offlinePack.valid).toBe(false);
    expect(offlinePack.errors).toContain(
      `profile_eip1271_rpc_required:${pack.participants[0]!.sid}`,
    );
    expect(offlinePack.errors).toContain(
      `kyb_eip1271_rpc_required:${pack.participants[0]!.sid}:1`,
    );
    expect(offlinePack.errors).toContain("disclosure_receipt_eip1271_rpc_required");

    const passingReader: ComplianceAnchorReader = {
      getCode: async () => "0x60016001" as Hex,
      readContract: async ({ functionName }) => {
        if (functionName === "isValidSignature") {
          return "0x1626ba7e";
        }
        return 1_700_000_000n;
      },
    };
    const rpcPassed = await verifyDisclosureReceiptInclusion(contractReceipt, {
      publicClient: passingReader,
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorer: ANCHORER_ADDRESS,
    });
    expect(rpcPassed.valid).toBe(true);

    const failingReader: ComplianceAnchorReader = {
      getCode: async () => "0x60016001" as Hex,
      readContract: async ({ functionName }) => {
        if (functionName === "isValidSignature") {
          return "0xffffffff";
        }
        return 1_700_000_000n;
      },
    };
    const rpcFailed = await verifyDisclosureReceiptInclusion(contractReceipt, {
      publicClient: failingReader,
      anchorAddress: ANCHOR_ADDRESS,
      allowUnanchored: true,
    });
    expect(rpcFailed.valid).toBe(false);
    expect(rpcFailed.errors).toContain("disclosure_receipt_signature_invalid");
  });
});

describe("zhixu descriptor & attestation offline/light-RPC verifiers", () => {
  async function buildSignedZhixuAttestation(overrides?: {
    readonly descriptorHash?: Hex | undefined;
    readonly signedStatus?: "attested" | "revoked";
    readonly wireStatus?: "attested" | "revoked";
    readonly onChainRevokedAt?: string;
    readonly signature?: Hex;
  }) {
    const attesterAcct = privateKeyToAccount(generatePrivateKey());
    const planId = b32("31");
    const planHash = b32("32");
    const proofHash = b32("44");
    const descriptorHash =
      overrides && "descriptorHash" in overrides ? overrides.descriptorHash : b32("55");
    const signedStatus = overrides?.signedStatus ?? "attested";
    const wireStatus = overrides?.wireStatus ?? signedStatus;

    const typed = buildZhixuAttestationRecordTypedData({
      chainId: CHAIN_ID,
      planId,
      planHash,
      ...(descriptorHash !== undefined ? { descriptorHash } : {}),
      version: 1,
      attesterName: "Audit Registrar",
      level: "kyz-tier-1",
      status: signedStatus,
      attestedAt: "2026-12-01T00:00:00.000Z",
      proofHash,
      attesterAccount: attesterAcct.address,
    });
    const signature = overrides?.signature ?? (await attesterAcct.signTypedData(typed));
    const attestationUid = computeZhixuAttestationUid({
      chainId: CHAIN_ID,
      planId,
      planHash,
      ...(descriptorHash !== undefined ? { descriptorHash } : {}),
      attesterAccount: attesterAcct.address,
      version: 1,
      proofHash,
    });

    const attestation: StoreZhixuAttestation = {
      attestationUid,
      version: 1,
      ...(descriptorHash !== undefined ? { descriptorHash } : {}),
      attesterAccount: attesterAcct.address.toLowerCase() as Address,
      isOnChainRegistrar: true,
      ...(overrides?.onChainRevokedAt !== undefined
        ? { onChainRevokedAt: overrides.onChainRevokedAt }
        : {}),
      attesterName: "Audit Registrar",
      level: "kyz-tier-1",
      status: wireStatus,
      attestedAt: "2026-12-01T00:00:00.000Z",
      proofHash,
      signature,
      createdAt: "2026-12-01T00:00:00.000Z",
    };

    return { planId, planHash, descriptorHash, attestationUid, attestation, attesterAcct };
  }

  it("verifies descriptor document bytes against expectedDescriptorHash via contract single source", () => {
    const stageId = onchainStageId("exec.main");
    const signalId = onchainSignalId("exec.main.done");
    const raw = JSON.stringify({
      schemaVersion: ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
      displayName: { default: "Standard Dispatch" },
      stages: {
        [stageId]: {
          stageIdentifier: "exec.main",
          label: { default: "Execution" },
        },
      },
      signals: {
        [signalId]: {
          stageIdentifier: "exec.main",
          signalName: "done",
          label: { default: "Done" },
        },
      },
    });
    const expectedHash = computeZhixuDescriptorHash(raw);

    const ok = verifyZhixuDescriptorDocument(raw, expectedHash);
    expect(ok.valid).toBe(true);
    expect(ok.computedHash).toBe(expectedHash);
    expect(ok.document?.displayName.default).toBe("Standard Dispatch");

    const mismatch = verifyZhixuDescriptorDocument(raw, b32("dead"));
    expect(mismatch.valid).toBe(false);
    expect(mismatch.errors).toContain("descriptor_hash_mismatch");
  });

  it("verifies zhixu attestation UID, descriptorHash binding, signature, and zero-descriptorHash fallback", async () => {
    const withDescriptor = await buildSignedZhixuAttestation();
    const okWithDescriptor = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId: withDescriptor.planId,
      planHash: withDescriptor.planHash,
      attestation: withDescriptor.attestation,
      currentDescriptorHash: withDescriptor.descriptorHash!.toUpperCase() as Hex,
    });
    expect(okWithDescriptor.valid).toBe(true);
    expect(okWithDescriptor.expectedUid).toBe(withDescriptor.attestationUid);

    const descriptorMismatch = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId: withDescriptor.planId,
      planHash: withDescriptor.planHash,
      attestation: withDescriptor.attestation,
      currentDescriptorHash: b32("9999"),
    });
    expect(descriptorMismatch.valid).toBe(false);
    expect(descriptorMismatch.errors).toContain("zhixu_attestation_descriptor_hash_mismatch");

    const uidMismatch = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId: withDescriptor.planId,
      planHash: withDescriptor.planHash,
      attestation: { ...withDescriptor.attestation, attestationUid: b32("dead") },
    });
    expect(uidMismatch.valid).toBe(false);
    expect(uidMismatch.errors).toContain("zhixu_attestation_uid_mismatch");

    const withoutDescriptor = await buildSignedZhixuAttestation({ descriptorHash: undefined });
    const okWithoutDescriptor = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId: withoutDescriptor.planId,
      planHash: withoutDescriptor.planHash,
      attestation: withoutDescriptor.attestation,
      currentDescriptorHash: b32("7777"),
    });
    expect(okWithoutDescriptor.valid).toBe(true);
    expect(okWithoutDescriptor.expectedUid).toBe(withoutDescriptor.attestationUid);
  });

  it("validates zhixu attestation on-chain revocation consistency, light-RPC checks, partial anchor options, and EIP-1271", async () => {
    const base = await buildSignedZhixuAttestation();

    const partialOptions = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId: base.planId,
        planHash: base.planHash,
        attestation: base.attestation,
      },
      { anchorAddress: ANCHOR_ADDRESS },
    );
    expect(partialOptions.valid).toBe(false);
    expect(partialOptions.errors).toContain("invalid_anchor_verification_options");

    const revokedOnChainMismatch = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId: base.planId,
        planHash: base.planHash,
        attestation: base.attestation,
      },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: {
          readContract: async () => 1_760_000_200n,
        },
      },
    );
    expect(revokedOnChainMismatch.valid).toBe(false);
    expect(revokedOnChainMismatch.onChainRevokedAt).toBe(1_760_000_200);
    expect(revokedOnChainMismatch.errors).toContain("zhixu_attestation_revoked_onchain");

    const inconsistentStatus = await buildSignedZhixuAttestation({
      signedStatus: "attested",
      wireStatus: "attested",
      onChainRevokedAt: "1760000200",
    });
    const inconsistentResult = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId: inconsistentStatus.planId,
      planHash: inconsistentStatus.planHash,
      attestation: inconsistentStatus.attestation,
    });
    expect(inconsistentResult.valid).toBe(false);
    expect(inconsistentResult.errors).toContain("zhixu_attestation_revocation_status_inconsistent");

    const onChainOnlyRevoked = await buildSignedZhixuAttestation({
      signedStatus: "attested",
      wireStatus: "revoked",
      onChainRevokedAt: "1760000200",
    });
    const onChainOnlyOk = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId: onChainOnlyRevoked.planId,
        planHash: onChainOnlyRevoked.planHash,
        attestation: onChainOnlyRevoked.attestation,
      },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: {
          readContract: async () => 1_760_000_200n,
        },
      },
    );
    expect(onChainOnlyOk.valid).toBe(true);
    expect(onChainOnlyOk.onChainRevokedAt).toBe(1_760_000_200);

    const forgedRevokedAt = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId: onChainOnlyRevoked.planId,
        planHash: onChainOnlyRevoked.planHash,
        attestation: onChainOnlyRevoked.attestation,
      },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: {
          readContract: async () => 0n,
        },
      },
    );
    expect(forgedRevokedAt.valid).toBe(false);
    expect(forgedRevokedAt.errors).toContain("zhixu_attestation_onchain_revocation_not_found");

    const timestampMismatch = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId: onChainOnlyRevoked.planId,
        planHash: onChainOnlyRevoked.planHash,
        attestation: onChainOnlyRevoked.attestation,
      },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: {
          readContract: async () => 1_760_000_999n,
        },
      },
    );
    expect(timestampMismatch.valid).toBe(false);
    expect(timestampMismatch.errors).toContain(
      "zhixu_attestation_onchain_revocation_timestamp_mismatch",
    );

    const contractSig = ("0x" + "cd".repeat(96)) as Hex;
    const contractAtt = await buildSignedZhixuAttestation({ signature: contractSig });
    const offlineContract = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId: contractAtt.planId,
      planHash: contractAtt.planHash,
      attestation: contractAtt.attestation,
    });
    expect(offlineContract.valid).toBe(false);
    expect(offlineContract.errors).toContain("zhixu_attestation_eip1271_rpc_required");

    const rpcContractOk = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId: contractAtt.planId,
        planHash: contractAtt.planHash,
        attestation: contractAtt.attestation,
      },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: {
          getCode: async () => "0x60016001" as Hex,
          readContract: async ({ functionName }) =>
            functionName === "isValidSignature" ? "0x1626ba7e" : 0n,
        },
      },
    );
    expect(rpcContractOk.valid).toBe(true);

    const safe65ByteSig = `0x${"11".repeat(32)}${"00".repeat(32)}01` as Hex;
    const safe65Att = await buildSignedZhixuAttestation({ signature: safe65ByteSig });
    const safe65Ok = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId: safe65Att.planId,
        planHash: safe65Att.planHash,
        attestation: safe65Att.attestation,
      },
      {
        eip1271Verifier: async ({ signature }) => signature === safe65ByteSig,
      },
    );
    expect(safe65Ok.valid).toBe(true);
  });
});
