// EIP-712 EntityDelegation signing helper for off-chain point-to-point
// counterparty handshakes (Root SID -> ephemeral/operator execution SID).
// Typed-data schema and UID derivation are single-sourced in
// @zhixu-store/contract.

import {
  ZERO_BYTES32,
  buildEntityDelegationTypedData,
  computeEntityDelegationUid,
  type EntityDelegationTypedData,
  type StoreEntityDelegation,
} from "@zhixu-store/contract";
import type { Address, Hex } from "viem";

const DEFAULT_DELEGATION_TTL_SECONDS = 3_600;

export type EntityDelegationTypedDataSigner = (
  typedData: EntityDelegationTypedData,
) => Promise<Hex>;

export interface SignEntityDelegationParams {
  readonly signTypedData: EntityDelegationTypedDataSigner;
  readonly chainId: number;
  readonly entitySid: Hex;
  readonly entityAccount: Address;
  readonly delegateSid: Hex;
  readonly delegateAccount: Address;
  readonly planId?: Hex;
  readonly orderId?: Hex;
  readonly audience?: Address;
  readonly nonce?: Hex;
  readonly ttlSeconds?: number;
  readonly nowSec?: number;
}

export interface SignedEntityDelegation {
  readonly delegation: StoreEntityDelegation;
  readonly delegationUid: Hex;
}

function generateNonZeroBytes32(): Hex {
  const bytes = new Uint8Array(32);
  for (;;) {
    globalThis.crypto.getRandomValues(bytes);
    let hex = "0x";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    if (hex !== ZERO_BYTES32) {
      return hex as Hex;
    }
  }
}

export async function signEntityDelegation(
  params: SignEntityDelegationParams,
): Promise<SignedEntityDelegation> {
  const ttlSeconds = params.ttlSeconds ?? DEFAULT_DELEGATION_TTL_SECONDS;
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new RangeError("delegation_ttl_invalid");
  }
  const issuedAt = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
    throw new RangeError("delegation_issued_at_invalid");
  }
  const expiresAt = issuedAt + ttlSeconds;
  const nonce = params.nonce ?? generateNonZeroBytes32();

  const typedDataInput = {
    chainId: params.chainId,
    entitySid: params.entitySid,
    entityAccount: params.entityAccount,
    delegateSid: params.delegateSid,
    delegateAccount: params.delegateAccount,
    ...(params.planId !== undefined ? { planId: params.planId } : {}),
    ...(params.orderId !== undefined ? { orderId: params.orderId } : {}),
    ...(params.audience !== undefined ? { audience: params.audience } : {}),
    issuedAt,
    expiresAt,
    nonce,
  };
  const typedData = buildEntityDelegationTypedData(typedDataInput);
  const delegationUid = computeEntityDelegationUid(typedDataInput);
  const signature = await params.signTypedData(typedData);

  const delegation: StoreEntityDelegation = {
    chainId: typedData.domain.chainId,
    entitySid: typedData.message.entitySid,
    entityAccount: typedData.message.entityAccount,
    delegateSid: typedData.message.delegateSid,
    delegateAccount: typedData.message.delegateAccount,
    ...(params.planId !== undefined ? { planId: typedData.message.planId } : {}),
    ...(params.orderId !== undefined ? { orderId: typedData.message.orderId } : {}),
    ...(params.audience !== undefined ? { audience: typedData.message.audience } : {}),
    issuedAt,
    expiresAt,
    nonce: typedData.message.nonce,
    delegationUid,
    signature,
  };

  return { delegation, delegationUid };
}
