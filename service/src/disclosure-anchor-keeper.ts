// Batch Merkle anchorer for unanchored signed disclosure receipts; builds the
// sorted-pair Merkle root from @zhixu-store/contract, anchors it on
// UVPComplianceAnchor, and records per-receipt inclusion proofs and anchorer
// identity in PostgresZhixuRegistryStore.

import {
  ZERO_ADDRESS,
  buildDisclosureMerkleTree,
  computeCanonicalPayloadHash,
} from "@zhixu-store/contract";
import {
  ConfigError,
  normalizeAddress,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import type { PostgresZhixuRegistryStore } from "@zhixu-store/registry";

export type DisclosureAnchorStore = Pick<
  PostgresZhixuRegistryStore,
  "listUnanchoredDisclosureReceipts" | "markReceiptsAnchored"
>;

export interface AnchoredRootOnChainInfo {
  readonly anchoredAt: number;
  readonly transactionHash?: Hex;
}

export interface RunDisclosureAnchorBatchParams {
  readonly chainId: number;
  readonly anchorer: Address;
  readonly store: DisclosureAnchorStore;
  readonly anchorRootOnChain: (merkleRoot: Hex, batchMetaHash: Hex) => Promise<Hex>;
  readonly findAnchoredRootOnChain?: (
    merkleRoot: Hex,
  ) => Promise<AnchoredRootOnChainInfo | undefined>;
  readonly batchSize?: number;
}

export interface RunDisclosureAnchorBatchResult {
  readonly anchoredCount: number;
  readonly anchorRoot?: Hex;
  readonly anchorer?: Address;
  readonly anchorTxHash?: Hex;
  readonly batchMetaHash?: Hex;
}

export async function runDisclosureAnchorBatch(
  params: RunDisclosureAnchorBatchParams,
): Promise<RunDisclosureAnchorBatchResult> {
  const anchorer = normalizeAddress(params.anchorer, "anchorer");
  if (anchorer === ZERO_ADDRESS) {
    throw new ConfigError("anchorer must not be the zero address");
  }

  const unanchored = await params.store.listUnanchoredDisclosureReceipts({
    chainId: params.chainId,
    ...(params.batchSize !== undefined ? { limit: params.batchSize } : {}),
  });
  if (unanchored.length === 0) {
    return { anchoredCount: 0 };
  }

  const leaves = unanchored.map((receipt) => receipt.receiptId);
  const tree = buildDisclosureMerkleTree(leaves);
  const batchMetaHash = computeCanonicalPayloadHash({
    chainId: params.chainId,
    count: unanchored.length,
    firstReceiptId: leaves[0],
    lastReceiptId: leaves[leaves.length - 1],
  });

  let anchored = false;
  let anchorTxHash: Hex | undefined;
  if (params.findAnchoredRootOnChain) {
    const existing = await params.findAnchoredRootOnChain(tree.root);
    if (existing && existing.anchoredAt > 0) {
      anchored = true;
      anchorTxHash = existing.transactionHash;
    }
  }
  if (!anchored) {
    try {
      anchorTxHash = await params.anchorRootOnChain(tree.root, batchMetaHash);
      anchored = true;
    } catch (error) {
      if (!isRootAlreadyAnchoredError(error) || !params.findAnchoredRootOnChain) {
        throw error;
      }
      const existing = await params.findAnchoredRootOnChain(tree.root);
      if (!existing || existing.anchoredAt <= 0) {
        throw error;
      }
      anchored = true;
      anchorTxHash = existing.transactionHash;
    }
  }

  const entries = unanchored.map((receipt, index) => ({
    receiptId: receipt.receiptId,
    merkleProof: tree.proofs[index]!,
  }));
  const anchoredCount = await params.store.markReceiptsAnchored({
    chainId: params.chainId,
    anchorRoot: tree.root,
    anchorer,
    ...(anchorTxHash !== undefined ? { anchorTxHash } : {}),
    entries,
  });

  return {
    anchoredCount,
    anchorRoot: tree.root,
    anchorer,
    ...(anchorTxHash !== undefined ? { anchorTxHash } : {}),
    batchMetaHash,
  };
}

function isRootAlreadyAnchoredError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const record = current as {
      readonly name?: unknown;
      readonly message?: unknown;
      readonly shortMessage?: unknown;
      readonly data?: { readonly errorName?: unknown };
      readonly cause?: unknown;
    };
    if (
      record.name === "RootAlreadyAnchored" ||
      record.data?.errorName === "RootAlreadyAnchored" ||
      (typeof record.message === "string" && record.message.includes("RootAlreadyAnchored")) ||
      (typeof record.shortMessage === "string" &&
        record.shortMessage.includes("RootAlreadyAnchored"))
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}
