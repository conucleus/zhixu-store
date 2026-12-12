// Batch Merkle anchorer for unanchored signed disclosure receipts; builds the
// sorted-pair Merkle root from @uvp-eth/store-spec, anchors it on
// UVPComplianceAnchor, and records per-receipt inclusion proofs and anchorer
// identity in PostgresZhixuRegistryStore.

import {
  ZERO_ADDRESS,
  buildDisclosureMerkleTree,
  hashCanonicalJson,
} from "@uvp-eth/store-spec";
import {
  ConfigError,
  normalizeAddress,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import type {
  DisclosureReceiptRecord,
  PostgresZhixuRegistryStore,
} from "@zhixu-store/registry";

export type DisclosureAnchorStore = Pick<
  PostgresZhixuRegistryStore,
  "listUnanchoredDisclosureReceipts" | "markReceiptsAnchored"
> &
  Partial<
    Pick<
      PostgresZhixuRegistryStore,
      "listPendingAnchorBatch" | "markReceiptsPendingAnchor" | "recordPendingAnchorTxHash"
    >
  >;

export interface AnchoredRootOnChainInfo {
  readonly anchoredAt: number;
  readonly transactionHash?: Hex;
}

export interface StuckPendingTransactionInfo {
  readonly nonce: number;
  readonly gas?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
  readonly gasPrice?: bigint;
}

export type PendingTransactionWaitResult =
  | "confirmed"
  | "reverted"
  | "not_found"
  | ({ readonly status: "stuck" } & StuckPendingTransactionInfo);

export interface AnchorRootOnChainOptions {
  readonly signal?: AbortSignal;
  readonly onTransactionSubmitted?: (txHash: Hex) => Promise<void> | void;
  readonly replacePendingTx?: StuckPendingTransactionInfo;
}

export interface RunDisclosureAnchorBatchParams {
  readonly chainId: number;
  readonly anchorer: Address;
  readonly store: DisclosureAnchorStore;
  readonly anchorRootOnChain: (
    merkleRoot: Hex,
    batchMetaHash: Hex,
    options?: AnchorRootOnChainOptions,
  ) => Promise<Hex>;
  readonly findAnchoredRootOnChain?: (
    merkleRoot: Hex,
  ) => Promise<AnchoredRootOnChainInfo | undefined>;
  readonly waitForPendingTransaction?: (
    txHash: Hex,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<PendingTransactionWaitResult>;
  readonly batchSize?: number;
  readonly signal?: AbortSignal;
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
  params.signal?.throwIfAborted();

  let unanchored: readonly DisclosureReceiptRecord[];
  let pendingTxHash: Hex | undefined;
  let recoveredPending = false;
  const pendingBatch = params.store.listPendingAnchorBatch
    ? await params.store.listPendingAnchorBatch({ chainId: params.chainId })
    : undefined;
  if (pendingBatch && pendingBatch.receipts.length > 0) {
    unanchored = pendingBatch.receipts;
    pendingTxHash = pendingBatch.pendingTxHash;
    recoveredPending = true;
  } else {
    unanchored = await params.store.listUnanchoredDisclosureReceipts({
      chainId: params.chainId,
      ...(params.batchSize !== undefined ? { limit: params.batchSize } : {}),
    });
    if (unanchored.length === 0) {
      return { anchoredCount: 0 };
    }
  }

  const leaves = unanchored.map((receipt) => receipt.receiptId);
  const tree = buildDisclosureMerkleTree(leaves);
  if (
    recoveredPending &&
    pendingBatch &&
    tree.root.toLowerCase() !== pendingBatch.anchorRoot.toLowerCase()
  ) {
    throw new Error(
      `recovered pending anchor batch root mismatch: computed ${tree.root}, expected ${pendingBatch.anchorRoot}`,
    );
  }
  const batchMetaHash = hashCanonicalJson({
    chainId: params.chainId,
    count: unanchored.length,
    firstReceiptId: leaves[0],
    lastReceiptId: leaves[leaves.length - 1],
  });

  params.signal?.throwIfAborted();
  if (!recoveredPending && params.store.markReceiptsPendingAnchor) {
    const marked = await params.store.markReceiptsPendingAnchor({
      chainId: params.chainId,
      anchorRoot: tree.root,
      receiptIds: leaves,
    });
    if (marked !== leaves.length) {
      throw new Error(
        `concurrent anchor batch conflict: expected to mark ${leaves.length} receipts pending, marked ${marked}`,
      );
    }
  }

  params.signal?.throwIfAborted();
  let anchored = false;
  let anchorTxHash: Hex | undefined;
  if (params.findAnchoredRootOnChain) {
    const existing = await params.findAnchoredRootOnChain(tree.root);
    if (existing && existing.anchoredAt > 0) {
      anchored = true;
      if (existing.transactionHash !== undefined) {
        anchorTxHash = existing.transactionHash;
      } else if (pendingTxHash !== undefined && params.waitForPendingTransaction) {
        params.signal?.throwIfAborted();
        const pendingStatus = await params.waitForPendingTransaction(
          pendingTxHash,
          params.signal !== undefined ? { signal: params.signal } : undefined,
        );
        if (pendingStatus === "confirmed") {
          anchorTxHash = pendingTxHash;
        }
      }
    }
  }
  let replacePendingTx: StuckPendingTransactionInfo | undefined;
  if (!anchored && pendingTxHash !== undefined && params.waitForPendingTransaction) {
    params.signal?.throwIfAborted();
    const pendingStatus = await params.waitForPendingTransaction(
      pendingTxHash,
      params.signal !== undefined ? { signal: params.signal } : undefined,
    );
    if (pendingStatus === "confirmed") {
      anchored = true;
      anchorTxHash = pendingTxHash;
    } else {
      if (typeof pendingStatus === "object" && pendingStatus.status === "stuck") {
        replacePendingTx = {
          nonce: pendingStatus.nonce,
          ...(pendingStatus.maxFeePerGas !== undefined
            ? { maxFeePerGas: pendingStatus.maxFeePerGas }
            : {}),
          ...(pendingStatus.maxPriorityFeePerGas !== undefined
            ? { maxPriorityFeePerGas: pendingStatus.maxPriorityFeePerGas }
            : {}),
          ...(pendingStatus.gasPrice !== undefined ? { gasPrice: pendingStatus.gasPrice } : {}),
        };
      }
      pendingTxHash = undefined;
      if (params.findAnchoredRootOnChain) {
        const existing = await params.findAnchoredRootOnChain(tree.root);
        if (existing && existing.anchoredAt > 0) {
          anchored = true;
          anchorTxHash = existing.transactionHash;
        }
      }
    }
  }
  if (!anchored) {
    params.signal?.throwIfAborted();
    try {
      anchorTxHash = await params.anchorRootOnChain(tree.root, batchMetaHash, {
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(replacePendingTx !== undefined ? { replacePendingTx } : {}),
        onTransactionSubmitted: async (txHash) => {
          pendingTxHash = txHash;
          if (params.store.recordPendingAnchorTxHash) {
            await params.store.recordPendingAnchorTxHash({
              chainId: params.chainId,
              anchorRoot: tree.root,
              txHash,
            });
          }
        },
      });
      anchored = true;
    } catch (error) {
      if (params.signal?.aborted) {
        throw error;
      }
      if (
        (!isRootAlreadyAnchoredError(error) && replacePendingTx === undefined) ||
        !params.findAnchoredRootOnChain
      ) {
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

  params.signal?.throwIfAborted();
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
