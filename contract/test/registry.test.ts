import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, hashTypedData, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ATTESTATION_STATUSES,
  DISCLOSURE_REQUEST_TYPE_HASH,
  MAX_EIP1271_SIGNATURE_BYTES,
  STAGE_VIEW_DELEGATE_ABI,
  SUPPLIER_KYB_ATTESTATION_RECORD_TYPE_HASH,
  SUPPLIER_KYB_ATTESTATION_STATUSES,
  SUPPLIER_PROFILE_RECORD_TYPE_HASH,
  VISIBILITY_POLICY_RECORD_TYPE_HASH,
  ZHIXU_ATTESTATION_RECORD_TYPE_HASH,
  ZHIXU_ATTESTATION_UID_DOMAIN,
  ZHIXU_RECORD_TYPE_HASH,
  buildDisclosureMerkleTree,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeDisclosureCommitment,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  isValidHexSignature,
  normalizeVisibilityPolicyRules,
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
  it("pins UVPZhixuRegistry/1 ZhixuRecord domain, type hash, normalized message, and recovers signer", async () => {
    assert.equal(
      ZHIXU_RECORD_TYPE_HASH,
      "0x6b91e5ab9fd454cbd58043d732381d178b731ae00fd11a7996ecb09f6b66c0d6",
    );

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

    const digest = hashTypedData(zhixu);
    assert.match(digest, /^0x[0-9a-f]{64}$/);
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

  it("validates ZhixuRecord constraints including descriptorUri/descriptorHash pairing", () => {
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

  it("pins ZhixuAttestationRecord type hash, recovers signer, validates constraints, and derives UID", async () => {
    assert.equal(SUPPLIER_KYB_ATTESTATION_STATUSES, ATTESTATION_STATUSES);
    assert.equal(
      ZHIXU_ATTESTATION_RECORD_TYPE_HASH,
      "0xff03ea2d45f9d062266c8161ef8bd73d36c6fe1093520acb2bc53e18a16a9503",
    );
    assert.equal(
      ZHIXU_ATTESTATION_UID_DOMAIN,
      "0xd429cc5b87fd42c598ae2e8f2235d41d2df7c8055f470dd1af0f065e0842ac45",
    );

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
    assert.throws(
      () => buildZhixuAttestationRecordTypedData({ ...zhixuAttestationInput, version: 0 }),
      { name: "TypeError", message: "version must be a positive safe integer" },
    );
    assert.throws(
      () => buildZhixuAttestationRecordTypedData({ ...zhixuAttestationInput, attesterName: " " }),
      { name: "TypeError", message: "attesterName must be a non-empty string" },
    );
    assert.throws(
      () => buildZhixuAttestationRecordTypedData({ ...zhixuAttestationInput, proofHash: "0x1234" }),
      { name: "TypeError", message: "proofHash must be a 32-byte hex value" },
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
    assert.equal(uidWithoutDescriptor, uidExplicitZero);
    assert.notEqual(uidWithoutDescriptor, uidWithDescriptor);
    assert.notEqual(uidWithoutDescriptor, kybUid);
  });

  it("pins SupplierProfileRecord type hash, normalizes fields, and recovers signer", async () => {
    assert.equal(
      SUPPLIER_PROFILE_RECORD_TYPE_HASH,
      "0x4c453c47210ff21b89f61d8893cbf8c0c2a1e99d5c70edfe96241eb977179de7",
    );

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
  });

  it("validates SupplierProfileRecord constraints with named TypeErrors", () => {
    assert.throws(
      () => buildSupplierProfileRecordTypedData({ ...supplierProfileInput, entityType: "dao" }),
      { name: "TypeError", message: "entityType must be one of: organization, individual, contract" },
    );
    assert.throws(
      () => buildSupplierProfileRecordTypedData({ ...supplierProfileInput, visibility: "unlisted" }),
      { name: "TypeError", message: "visibility must be one of: public, private" },
    );
    assert.throws(
      () => buildSupplierProfileRecordTypedData({ ...supplierProfileInput, version: 0 }),
      { name: "TypeError", message: "version must be a positive safe integer" },
    );
    assert.throws(
      () => buildSupplierProfileRecordTypedData({ ...supplierProfileInput, displayName: "   " }),
      { name: "TypeError", message: "displayName must be a non-empty string" },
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

  it("pins SupplierKybAttestationRecord type hash, normalizes fields, and recovers signer", async () => {
    assert.equal(
      SUPPLIER_KYB_ATTESTATION_RECORD_TYPE_HASH,
      "0x7a8aa605d89dfe9c7f0af85b19d0a3529e39293892e3388b60964e5b1c01cbac",
    );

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

    const signature = await account.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      accountAddress,
    );
  });

  it("validates SupplierKybAttestationRecord constraints with named TypeErrors", () => {
    assert.throws(
      () => buildSupplierKybAttestationRecordTypedData({ ...supplierKybInput, status: "pending" }),
      { name: "TypeError", message: "status must be one of: attested, revoked" },
    );
    assert.throws(
      () => buildSupplierKybAttestationRecordTypedData({ ...supplierKybInput, version: -1 }),
      { name: "TypeError", message: "version must be a positive safe integer" },
    );
    assert.throws(
      () => buildSupplierKybAttestationRecordTypedData({ ...supplierKybInput, registrarName: " " }),
      { name: "TypeError", message: "registrarName must be a non-empty string" },
    );
    assert.throws(
      () => buildSupplierKybAttestationRecordTypedData({ ...supplierKybInput, level: "" }),
      { name: "TypeError", message: "level must be a non-empty string" },
    );
    assert.throws(
      () => buildSupplierKybAttestationRecordTypedData({ ...supplierKybInput, attestedAt: "" }),
      { name: "TypeError", message: "attestedAt must be a non-empty string" },
    );
    assert.throws(
      () => buildSupplierKybAttestationRecordTypedData({ ...supplierKybInput, proofHash: "0x1234" }),
      { name: "TypeError", message: "proofHash must be a 32-byte hex value" },
    );
  });

  it("pins VisibilityPolicyRecord type hash, normalizes rules deterministically, and recovers signer", async () => {
    assert.equal(
      VISIBILITY_POLICY_RECORD_TYPE_HASH,
      "0x67de3d21a65ec435af0cd928b9032fbd2a29c95f4ab308b43d24631ba74bf955",
    );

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

    const signature = await account.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      accountAddress,
    );
  });

  it("validates VisibilityPolicyRecord rule constraints with named TypeErrors", () => {
    const base = {
      chainId: 31337,
      planId: bytes32("01"),
      planHash: bytes32("02"),
      version: 1,
      registeredBy: account.address,
    };

    assert.throws(
      () =>
        buildVisibilityPolicyRecordTypedData({
          ...base,
          rules: [{ viewerStageId: bytes32("a1"), targetStageIds: [] }],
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
            viewerStageId: bytes32("a1"),
            targetStageIds: [bytes32("b1")],
            viaDockId: bytes32("c1"),
          } as unknown as Parameters<typeof normalizeVisibilityPolicyRules>[0][number],
        ]),
      {
        name: "TypeError",
        message: "rules[0].viaDockId is not a supported visibility policy rule field",
      },
    );
    assert.throws(
      () =>
        normalizeVisibilityPolicyRules([
          {
            viewerStageId: bytes32("a1"),
            targetStageIds: [bytes32("b1")],
            dockDirection: "outbound",
          } as unknown as Parameters<typeof normalizeVisibilityPolicyRules>[0][number],
        ]),
      {
        name: "TypeError",
        message: "rules[0].dockDirection is not a supported visibility policy rule field",
      },
    );
    assert.throws(
      () =>
        normalizeVisibilityPolicyRules([
          {
            viewerStageId: bytes32("a1"),
            targetStageIds: [bytes32("b1")],
            unexpectedKey: true,
          } as unknown as Parameters<typeof normalizeVisibilityPolicyRules>[0][number],
        ]),
      {
        name: "TypeError",
        message: "rules[0].unexpectedKey is not a supported visibility policy rule field",
      },
    );
    assert.deepEqual(
      normalizeVisibilityPolicyRules([
        {
          viewerStageId: bytes32("a1"),
          targetStageIds: [bytes32("b1")],
          viaDockId: undefined,
        } as unknown as Parameters<typeof normalizeVisibilityPolicyRules>[0][number],
      ]),
      [
        {
          viewerStageId: bytes32("a1"),
          targetStageIds: [bytes32("b1")],
        },
      ],
    );
  });

  it("builds DisclosureRequest typed data, recovers signer, and rejects invalid scope/nonce/window", async () => {
    assert.match(DISCLOSURE_REQUEST_TYPE_HASH, /^0x[0-9a-f]{64}$/);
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
          nonce: bytes32("00"),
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
  });

  it("computes deterministic KYB uid, disclosure commitment, and blinded Merkle proofs", () => {
    const uid = computeKybAttestationUid({
      chainId: 31337,
      sid: bytes32("01"),
      registrarAccount: account.address,
      version: 1,
      proofHash: bytes32("ff"),
    });
    assert.match(uid, /^0x[0-9a-f]{64}$/);

    const commitment = computeDisclosureCommitment({
      chainId: 31337,
      viewer: account.address,
      targetSid: bytes32("01"),
      planId: bytes32("02"),
      orderId: bytes32("03"),
      scope: "profile",
      purpose: "order_execution",
      nonce: bytes32("11"),
    });
    assert.match(commitment, /^0x[0-9a-f]{64}$/);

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

  it("encodes STAGE_VIEW_DELEGATE_ABI isAuthorizedStageViewer call", () => {
    const data = encodeFunctionData({
      abi: STAGE_VIEW_DELEGATE_ABI,
      functionName: "isAuthorizedStageViewer",
      args: [bytes32("01"), bytes32("02"), bytes32("03"), bytes32("04")],
    });
    assert.equal(data.length, 2 + 8 + 64 * 4);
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
