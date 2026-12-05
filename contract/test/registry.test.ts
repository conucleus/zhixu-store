import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashTypedData, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  MAX_EIP1271_SIGNATURE_BYTES,
  buildDisclosureMerkleTree,
  buildDisclosureRequestTypedData,
  buildEntityDelegationTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeDisclosureCommitment,
  computeDisclosureReceiptLeaf,
  computeEntityDelegationUid,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  isValidHexSignature,
  normalizeIsoUtcTimestamp,
  normalizeVisibilityPolicyRules,
  parseIsoTimestamp,
  parseIsoUtcTimestampSeconds,
  verifyDisclosureMerkleProof,
} from "../src/index.js";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const accountAddress = account.address.toLowerCase() as Address;
const bytes32 = (suffix: string): Hex => `0x${suffix.padStart(64, "0")}` as Hex;
const zeroBytes32 = bytes32("0");

const zhixuInput = {
  chainId: 31337,
  planId: bytes32("01"),
  planHash: bytes32("02"),
  version: 1,
  displayName: "  Standard Settlement Order  ",
  regions: [" cn-east ", "", "   ", "eu-west"],
  categories: [" logistics ", ""],
  capabilities: [" cold-chain ", " customs "],
  descriptorUri: "  ipfs://zhixu-descriptor  ",
  descriptorHash: bytes32("ab"),
  registeredBy: account.address,
};

const zhixuAttestationInput = {
  chainId: 31337,
  planId: bytes32("01"),
  planHash: bytes32("02"),
  descriptorHash: bytes32("ab"),
  version: 1,
  attesterName: "  Audit Lab One  ",
  level: "  KYZ-L2  ",
  status: "attested" as const,
  attestedAt: "  2026-11-30T12:00:00.000Z  ",
  expiresAt: "  2027-11-30T12:00:00.000Z  ",
  proofHash: bytes32("cc"),
  proofUri: "  ipfs://kyz-proof-1  ",
  attesterAccount: account.address,
};

const supplierProfileInput = {
  chainId: 31337,
  sid: bytes32("0a"),
  version: 1,
  entityType: "organization" as const,
  displayName: "  Acme Logistics  ",
  regions: [" cn-east ", "", "   ", "eu-west"],
  categories: [" logistics ", ""],
  capabilities: [" cold-chain ", " customs "],
  codeAuditUri: "  ipfs://audit-1  ",
  metadataUri: "  ipfs://profile-1  ",
  registeredBy: account.address,
};

const supplierKybInput = {
  chainId: 31337,
  sid: bytes32("0a"),
  version: 1,
  registrarName: "  Registry One  ",
  level: "  L2  ",
  status: "attested" as const,
  attestedAt: "  2026-10-26T12:00:00.000Z  ",
  expiresAt: "  2027-10-26T12:00:00.000Z  ",
  proofHash: bytes32("bb"),
  proofUri: "  ipfs://kyb-proof-1  ",
  registrarAccount: account.address,
};

describe("registry EIP-712", () => {
  it("pins UVPZhixuRegistry/1 ZhixuRecord golden digest, normalized message, and signer recovery", async () => {
    const zhixu = buildZhixuRecordTypedData(zhixuInput);
    assert.deepEqual(zhixu.domain, { name: "UVPZhixuRegistry", version: "1", chainId: 31337 });
    assert.equal(zhixu.primaryType, "ZhixuRecord");
    assert.deepEqual(zhixu.message, {
      chainId: 31337n,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      version: 1n,
      displayName: "Standard Settlement Order",
      regions: ["cn-east", "eu-west"],
      categories: ["logistics"],
      capabilities: ["cold-chain", "customs"],
      descriptorUri: "ipfs://zhixu-descriptor",
      descriptorHash: bytes32("ab"),
      registeredBy: accountAddress,
    });
    assert.equal(
      hashTypedData(zhixu),
      "0x97e0d2eb550cc0d18a564e23bee3d254e4d9e27989d330955a13fdfc096257a3",
    );

    const zhixuSignature = await account.signTypedData(zhixu);
    assert.equal(
      (await recoverTypedDataAddress({ ...zhixu, signature: zhixuSignature })).toLowerCase(),
      accountAddress,
    );

    const withoutDescriptor = buildZhixuRecordTypedData({
      chainId: 31337,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      version: 2,
      displayName: "Minimal Plan",
      registeredBy: account.address,
    });
    assert.deepEqual(withoutDescriptor.message.regions, []);
    assert.equal(withoutDescriptor.message.descriptorUri, "");
    assert.equal(withoutDescriptor.message.descriptorHash, zeroBytes32);
  });

  it("validates ZhixuRecord constraints including descriptorUri/descriptorHash pairing and shared input bounds", () => {
    const { descriptorHash: _descriptorHash, ...zhixuWithoutHash } = zhixuInput;
    assert.throws(
      () => buildZhixuRecordTypedData(zhixuWithoutHash),
      { name: "TypeError", message: "descriptorHash must be non-zero when descriptorUri is present" },
    );
    assert.throws(
      () =>
        buildZhixuRecordTypedData({
          ...zhixuInput,
          descriptorHash: zeroBytes32,
        }),
      { name: "TypeError", message: "descriptorHash must be non-zero when descriptorUri is present" },
    );
    assert.throws(
      () =>
        buildZhixuRecordTypedData({
          ...zhixuInput,
          descriptorHash: "sha256:abc",
        }),
      { name: "TypeError", message: "descriptorHash must be a 32-byte hex value" },
    );
    assert.throws(
      () => buildZhixuRecordTypedData({ ...zhixuInput, version: 0 }),
      { name: "TypeError", message: "version must be a positive safe integer" },
    );
    assert.throws(
      () => buildZhixuRecordTypedData({ ...zhixuInput, displayName: "   " }),
      { name: "TypeError", message: "displayName must be a non-empty string" },
    );
  });

  it("pins ZhixuAttestationRecord golden digest, recovers signer, validates status, and derives domain-separated UID", async () => {
    const typed = buildZhixuAttestationRecordTypedData(zhixuAttestationInput);
    assert.deepEqual(typed.domain, { name: "UVPZhixuRegistry", version: "1", chainId: 31337 });
    assert.equal(typed.primaryType, "ZhixuAttestationRecord");
    assert.deepEqual(typed.message, {
      chainId: 31337n,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      descriptorHash: bytes32("ab"),
      version: 1n,
      attesterSid: zeroBytes32,
      attesterName: "Audit Lab One",
      level: "KYZ-L2",
      status: "attested",
      attestedAt: "2026-11-30T12:00:00.000Z",
      expiresAt: "2027-11-30T12:00:00.000Z",
      proofHash: bytes32("cc"),
      proofUri: "ipfs://kyz-proof-1",
      attesterAccount: accountAddress,
    });
    assert.equal(
      hashTypedData(typed),
      "0xea68160c854f0328ec4f491a29d7473fde9b7896756c8b5c365b90bb265ba43c",
    );

    const signature = await account.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      accountAddress,
    );

    const {
      descriptorHash: _attDescriptorHash,
      expiresAt: _attExpiresAt,
      proofUri: _attProofUri,
      ...onChainOnlyInput
    } = zhixuAttestationInput;
    const onChainOnly = buildZhixuAttestationRecordTypedData(onChainOnlyInput);
    assert.equal(onChainOnly.message.descriptorHash, zeroBytes32);
    assert.equal(onChainOnly.message.expiresAt, "");
    assert.equal(onChainOnly.message.proofUri, "");

    assert.throws(
      () => buildZhixuAttestationRecordTypedData({ ...zhixuAttestationInput, status: "active" }),
      { name: "TypeError", message: "status must be one of: attested, revoked" },
    );

    const uidWithoutDescriptor = computeZhixuAttestationUid({
      chainId: 31337,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      attesterAccount: account.address,
      version: 1,
      proofHash: bytes32("cc"),
    });
    const uidExplicitZero = computeZhixuAttestationUid({
      chainId: 31337,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      descriptorHash: zeroBytes32,
      attesterAccount: account.address,
      version: 1,
      proofHash: bytes32("cc"),
    });
    const uidWithDescriptor = computeZhixuAttestationUid({
      chainId: 31337,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      descriptorHash: bytes32("ab"),
      attesterAccount: account.address,
      version: 1,
      proofHash: bytes32("cc"),
    });
    const kybUid = computeKybAttestationUid({
      chainId: 31337,
      sid: bytes32("01"),
      registrarAccount: account.address,
      version: 1,
      proofHash: bytes32("cc"),
    });
    assert.equal(
      uidWithDescriptor,
      "0x1c9e0022f2517c511330b3e645f05a1b1b5d9cf9bfaff58035b3aedbf52a1177",
    );
    assert.equal(uidWithoutDescriptor, uidExplicitZero);
    assert.notEqual(uidWithoutDescriptor, uidWithDescriptor);
    assert.notEqual(uidWithoutDescriptor, kybUid);
  });

  it("pins SupplierProfileRecord golden digest, enforces entityType/visibility/contract ownerSid, and recovers signer", async () => {
    const typed = buildSupplierProfileRecordTypedData(supplierProfileInput);
    assert.deepEqual(typed.domain, { name: "UVPZhixuRegistry", version: "1", chainId: 31337 });
    assert.equal(typed.primaryType, "SupplierProfileRecord");
    assert.deepEqual(typed.message, {
      chainId: 31337n,
      sid: bytes32("0a"),
      version: 1n,
      entityType: "organization",
      displayName: "Acme Logistics",
      regions: ["cn-east", "eu-west"],
      categories: ["logistics"],
      capabilities: ["cold-chain", "customs"],
      ownerSid: zeroBytes32,
      codeAuditUri: "ipfs://audit-1",
      metadataUri: "ipfs://profile-1",
      visibility: "private",
      registeredBy: accountAddress,
    });
    assert.equal(
      hashTypedData(typed),
      "0xcdc2e439acf0269103de5021a7b16ddb025b5a1e95daaaa05f7607eebb07f674",
    );

    const publicTyped = buildSupplierProfileRecordTypedData({
      ...supplierProfileInput,
      visibility: "public",
    });
    assert.equal(publicTyped.message.visibility, "public");

    const signature = await account.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      accountAddress,
    );

    assert.throws(
      () => buildSupplierProfileRecordTypedData({ ...supplierProfileInput, entityType: "dao" }),
      { name: "TypeError", message: "entityType must be one of: organization, individual, contract" },
    );
    assert.throws(
      () => buildSupplierProfileRecordTypedData({ ...supplierProfileInput, visibility: "unlisted" }),
      { name: "TypeError", message: "visibility must be one of: public, private" },
    );
    assert.throws(
      () =>
        buildSupplierProfileRecordTypedData({
          ...supplierProfileInput,
          entityType: "contract",
          ownerSid: zeroBytes32,
        }),
      { name: "TypeError", message: "ownerSid must be non-zero when entityType is contract" },
    );
    assert.throws(
      () =>
        buildSupplierProfileRecordTypedData({
          ...supplierProfileInput,
          entityType: "contract",
        }),
      { name: "TypeError", message: "ownerSid must be a 32-byte hex value" },
    );

    const contractProfile = buildSupplierProfileRecordTypedData({
      ...supplierProfileInput,
      entityType: "contract",
      ownerSid: bytes32("0f"),
    });
    assert.equal(contractProfile.message.ownerSid, bytes32("0f"));
  });

  it("pins SupplierKybAttestationRecord golden digest and recovers signer", async () => {
    const typed = buildSupplierKybAttestationRecordTypedData(supplierKybInput);
    assert.deepEqual(typed.domain, { name: "UVPZhixuRegistry", version: "1", chainId: 31337 });
    assert.equal(typed.primaryType, "SupplierKybAttestationRecord");
    assert.deepEqual(typed.message, {
      chainId: 31337n,
      sid: bytes32("0a"),
      version: 1n,
      registrarSid: zeroBytes32,
      registrarName: "Registry One",
      level: "L2",
      status: "attested",
      attestedAt: "2026-10-26T12:00:00.000Z",
      expiresAt: "2027-10-26T12:00:00.000Z",
      proofHash: bytes32("bb"),
      proofUri: "ipfs://kyb-proof-1",
      registrarAccount: accountAddress,
    });
    assert.equal(
      hashTypedData(typed),
      "0xcaf991559f2406e5eef5c422086fab2047252c5e00885762453655127b28230d",
    );

    const signature = await account.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      accountAddress,
    );
  });

  it("pins VisibilityPolicyRecord golden digest, canonicalizes rules, and rejects unsupported fields", async () => {
    const viewerStage = bytes32("a1");
    const targetA = bytes32("b1");
    const targetB = bytes32("b2");
    const upperHex = (value: Hex): string => `0x${value.slice(2).toUpperCase()}`;

    const typed = buildVisibilityPolicyRecordTypedData({
      chainId: 31337,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      version: 1,
      rules: [
        {
          requireOnChainCommitment: true,
          includeHistory: true,
          includePrevious: false,
          targetStageIds: [upperHex(targetA), targetB, targetA],
          viewerStageId: upperHex(viewerStage),
        },
      ],
      registeredBy: account.address,
    });

    assert.deepEqual(typed.domain, { name: "UVPZhixuRegistry", version: "1", chainId: 31337 });
    assert.equal(typed.primaryType, "VisibilityPolicyRecord");
    assert.equal(
      typed.message.rulesJson,
      JSON.stringify([
        {
          viewerStageId: viewerStage,
          targetStageIds: [targetA, targetB],
          includePrevious: false,
          includeHistory: true,
          requireOnChainCommitment: true,
        },
      ]),
    );
    assert.equal(
      hashTypedData(typed),
      "0x130848c264cc69f89e8624fe713b204d509ed513e1accd79c3640fa7314b3b29",
    );

    const signature = await account.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      accountAddress,
    );

    assert.throws(
      () =>
        buildVisibilityPolicyRecordTypedData({
          chainId: 31337,
          planId: bytes32("01"),
          planHash: bytes32("02"),
          version: 1,
          registeredBy: account.address,
          rules: [{ viewerStageId: viewerStage, targetStageIds: [] }],
        }),
      {
        name: "TypeError",
        message: "rules[0].targetStageIds must be a non-empty array of 32-byte hex values",
      },
    );
    assert.throws(
      () =>
        normalizeVisibilityPolicyRules([
          {
            viewerStageId: viewerStage,
            targetStageIds: [targetA],
            viaDockId: bytes32("c1"),
          } as unknown as Parameters<typeof normalizeVisibilityPolicyRules>[0][number],
        ]),
      {
        name: "TypeError",
        message: "rules[0].viaDockId is not a supported visibility policy rule field",
      },
    );
    assert.deepEqual(
      normalizeVisibilityPolicyRules([
        {
          viewerStageId: viewerStage,
          targetStageIds: [targetA],
          viaDockId: undefined,
        } as unknown as Parameters<typeof normalizeVisibilityPolicyRules>[0][number],
      ]),
      [{ viewerStageId: viewerStage, targetStageIds: [targetA] }],
    );
  });

  it("pins DisclosureRequest golden digest, recovers signer, and rejects invalid scope/nonce/window", async () => {
    const nonce = bytes32("99");
    const targetSid = bytes32("aa");
    const planId = bytes32("01");
    const orderId = bytes32("02");

    const typed = buildDisclosureRequestTypedData({
      chainId: 31337,
      viewer: account.address,
      targetSid,
      planId,
      orderId,
      scope: "profile",
      purpose: "order_execution",
      nonce,
      issuedAt: 1_760_000_000,
      expiresAt: 1_760_000_300,
    });
    assert.deepEqual(typed.domain, { name: "UVPZhixuRegistry", version: "1", chainId: 31337 });
    assert.equal(typed.primaryType, "DisclosureRequest");
    assert.equal(typed.message.scope, "profile");
    assert.equal(typed.message.nonce, nonce);
    assert.equal(
      hashTypedData(typed),
      "0x56ca6adc8fcb12cc5d63701678a7723e199b88545756cbcd86778240f7f611c4",
    );

    const signature = await account.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      accountAddress,
    );

    assert.throws(
      () =>
        buildDisclosureRequestTypedData({
          chainId: 31337,
          viewer: account.address,
          scope: "proof_pack",
          purpose: "audit",
          nonce,
          issuedAt: 1_760_000_000,
          expiresAt: 1_760_000_300,
        }),
      { name: "TypeError", message: "scope must be one of: profile, disclosure_receipts" },
    );
    assert.throws(
      () =>
        buildDisclosureRequestTypedData({
          chainId: 31337,
          viewer: account.address,
          scope: "profile",
          purpose: "audit",
          nonce: zeroBytes32,
          issuedAt: 1_760_000_000,
          expiresAt: 1_760_000_300,
        }),
      { name: "TypeError", message: "nonce must be non-zero" },
    );
    assert.throws(
      () =>
        buildDisclosureRequestTypedData({
          chainId: 31337,
          viewer: account.address,
          scope: "profile",
          purpose: "audit",
          nonce,
          issuedAt: 1_760_000_300,
          expiresAt: 1_760_000_300,
        }),
      { name: "TypeError", message: "expiresAt must be greater than issuedAt" },
    );

    const delegationInput = {
      chainId: 31337,
      entitySid: bytes32("e1"),
      entityAccount: account.address,
      delegateSid: bytes32("d1"),
      delegateAccount: "0x00000000000000000000000000000000000000d1" as Address,
      planId,
      issuedAt: 1_760_000_000,
      expiresAt: 1_760_003_600,
      nonce,
    };
    const delegationTyped = buildEntityDelegationTypedData(delegationInput);
    assert.equal(delegationTyped.primaryType, "EntityDelegation");
    assert.equal(delegationTyped.message.orderId, zeroBytes32);
    const delegationSig = await account.signTypedData(delegationTyped);
    assert.equal(
      (await recoverTypedDataAddress({ ...delegationTyped, signature: delegationSig })).toLowerCase(),
      accountAddress,
    );
    const delegationUid = computeEntityDelegationUid(delegationInput);
    assert.equal(delegationUid, computeEntityDelegationUid({ ...delegationInput, orderId: zeroBytes32 }));
    assert.throws(
      () => buildEntityDelegationTypedData({ ...delegationInput, delegateSid: delegationInput.entitySid }),
      { name: "TypeError", message: "delegateSid must differ from entitySid" },
    );
  });

  it("pins deterministic KYB uid, disclosure commitment, and blinded Merkle proofs", () => {
    assert.equal(
      computeKybAttestationUid({
        chainId: 31337,
        sid: bytes32("01"),
        registrarAccount: account.address,
        version: 1,
        proofHash: bytes32("ff"),
      }),
      "0xa13543f07678e4f9d6728a79ba8e5b0f234139ecb0f839478b601ca857b7bdbb",
    );

    assert.equal(
      computeDisclosureCommitment({
        chainId: 31337,
        viewer: account.address,
        targetSid: bytes32("01"),
        planId: bytes32("02"),
        orderId: bytes32("03"),
        scope: "profile",
        purpose: "order_execution",
        nonce: bytes32("11"),
      }),
      "0x84b40c2fe8a26e6cb7d2d85648a32cc402f0785afa4f4fa907687d5dbb299d0f",
    );

    const leaves = ["11", "22", "33"].map((tag) =>
      computeDisclosureReceiptLeaf({
        chainId: 31337,
        viewerSid: bytes32("aa"),
        targetSid: bytes32("bb"),
        planId: bytes32("01"),
        orderId: bytes32("02"),
        scope: "profile",
        disclosedHash: bytes32(tag),
        nonce: bytes32(tag),
        salt: bytes32("cc"),
      }),
    );
    const tree = buildDisclosureMerkleTree(leaves);
    for (let i = 0; i < leaves.length; i += 1) {
      assert.equal(verifyDisclosureMerkleProof(leaves[i]!, tree.proofs[i]!, tree.root), true);
    }
    assert.equal(verifyDisclosureMerkleProof(bytes32("99"), tree.proofs[0]!, tree.root), false);

    const singleLeafTree = buildDisclosureMerkleTree([leaves[0]!]);
    assert.notEqual(singleLeafTree.root, leaves[0]!);
    assert.deepEqual(singleLeafTree.proofs, [[]]);
    assert.equal(verifyDisclosureMerkleProof(leaves[0]!, singleLeafTree.proofs[0]!, singleLeafTree.root), true);

    const duplicatedTailTree = buildDisclosureMerkleTree([leaves[0]!, leaves[1]!, leaves[2]!, leaves[2]!]);
    assert.notEqual(tree.root, duplicatedTailTree.root);

    assert.throws(
      () =>
        computeDisclosureCommitment({
          chainId: 31337,
          viewer: `0x${"0".repeat(40)}`,
          scope: "profile",
          purpose: "order_execution",
          nonce: bytes32("11"),
        }),
      { name: "TypeError", message: "viewer must be non-zero" },
    );
    assert.throws(
      () =>
        computeDisclosureCommitment({
          chainId: 31337,
          viewer: account.address,
          scope: "profile",
          purpose: "order_execution",
          nonce: zeroBytes32,
        }),
      { name: "TypeError", message: "nonce must be non-zero" },
    );
    const baseLeafInput = {
      chainId: 31337,
      viewerSid: bytes32("aa"),
      scope: "profile" as const,
      disclosedHash: bytes32("11"),
      nonce: bytes32("22"),
      salt: bytes32("cc"),
    };
    assert.throws(
      () => computeDisclosureReceiptLeaf({ ...baseLeafInput, viewerSid: zeroBytes32 }),
      { name: "TypeError", message: "viewerSid must be non-zero" },
    );
    assert.throws(
      () => computeDisclosureReceiptLeaf({ ...baseLeafInput, disclosedHash: zeroBytes32 }),
      { name: "TypeError", message: "disclosedHash must be non-zero" },
    );
    assert.throws(
      () => computeDisclosureReceiptLeaf({ ...baseLeafInput, nonce: zeroBytes32 }),
      { name: "TypeError", message: "nonce must be non-zero" },
    );
    assert.throws(
      () => computeDisclosureReceiptLeaf({ ...baseLeafInput, salt: zeroBytes32 }),
      { name: "TypeError", message: "salt must be non-zero" },
    );
  });

  it("parses and validates ISO-8601 timestamps while rejecting calendar rollover dates", () => {
    assert.equal(
      normalizeIsoUtcTimestamp("  2026-04-01T12:34:56.123456Z  ", "attestedAt"),
      "2026-04-01T12:34:56.123456Z",
    );
    assert.equal(parseIsoUtcTimestampSeconds("2026-04-01T00:00:00Z"), 1_775_001_600);
    assert.equal(parseIsoUtcTimestampSeconds("2026-04-01T08:00:00+08:00"), undefined);

    assert.deepEqual(parseIsoTimestamp("2026-04-01T08:00:00+08:00"), {
      isoUtc: "2026-04-01T00:00:00.000Z",
      epochMs: 1_775_001_600_000,
      epochSeconds: 1_775_001_600,
    });
    assert.deepEqual(parseIsoTimestamp("2026-04-01", { allowDateOnly: true }), {
      isoUtc: "2026-04-01T00:00:00.000Z",
      epochMs: 1_775_001_600_000,
      epochSeconds: 1_775_001_600,
    });

    for (const invalid of [
      "2026-02-30T00:00:00Z",
      "2025-02-29T00:00:00Z",
      "2026-04-01",
      "2026-04-01T00:00:00+08:00",
      "not-a-timestamp",
    ]) {
      assert.throws(() => normalizeIsoUtcTimestamp(invalid, "asOf"), {
        name: "TypeError",
        message: "asOf must be a valid ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss[.sss]Z)",
      });
    }
    assert.equal(parseIsoTimestamp("2026-02-30", { allowDateOnly: true }), undefined);
    assert.equal(parseIsoTimestamp("2026-04-01T00:00:00+25:00", { allowDateOnly: true }), undefined);
  });

  it("validates hex signatures within 1..4096 bytes and rejects malformed or oversized inputs", () => {
    assert.equal(isValidHexSignature("0xab"), true);
    assert.equal(isValidHexSignature(`0x${"ab".repeat(MAX_EIP1271_SIGNATURE_BYTES)}`), true);
    assert.equal(isValidHexSignature("0x"), false);
    assert.equal(isValidHexSignature("0xabc"), false);
    assert.equal(isValidHexSignature("0xzz"), false);
    assert.equal(isValidHexSignature(`0x${"ab".repeat(MAX_EIP1271_SIGNATURE_BYTES + 1)}`), false);
    assert.equal(isValidHexSignature(null), false);
  });
});
