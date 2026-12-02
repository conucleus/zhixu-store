// EIP-712 disclosure request signing and two-step on-chain commitment retry
// helper. Typed-data schema, commitment hashing, and header encoding are
// single-sourced in @zhixu-store/contract.

import {
  ZERO_BYTES32,
  buildDisclosureRequestTypedData,
  computeDisclosureCommitment,
  encodeDisclosureRequestHeader,
  type DisclosureRequestTypedData,
  type DisclosureScope,
  type StoreDisclosureRequestToken,
} from "@zhixu-store/contract";
import type { Address, Hex } from "viem";
import { StoreReadError } from "../store-read/client.js";

const DEFAULT_DISCLOSURE_TTL_SECONDS = 300;
const MIN_DISCLOSURE_TTL_SECONDS = 1;
const MAX_DISCLOSURE_TTL_SECONDS = 3600;
const ONCHAIN_COMMITMENT_REQUIRED_ERROR = "onchain_disclosure_commitment_required";

export type DisclosureTypedDataSigner = (
  typedData: DisclosureRequestTypedData,
) => Promise<Hex>;

export interface SignDisclosureRequestParams {
  readonly signTypedData: DisclosureTypedDataSigner;
  readonly chainId: number;
  readonly viewer: Address;
  readonly targetSid?: Hex;
  readonly planId?: Hex;
  readonly orderId?: Hex;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly nonce?: Hex;
  readonly ttlSeconds?: number;
  readonly nowSec?: number;
}

export interface SignedDisclosureRequest {
  readonly token: StoreDisclosureRequestToken;
  readonly headerValue: string;
  readonly commitment: Hex;
}

export interface RequestSignedDisclosureParams<T> extends SignDisclosureRequestParams {
  readonly execute: (token: StoreDisclosureRequestToken) => Promise<T>;
  readonly onCommitmentRequired?: (commitment: Hex) => Promise<void>;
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

export async function signDisclosureRequest(
  params: SignDisclosureRequestParams,
): Promise<SignedDisclosureRequest> {
  const ttlSeconds = params.ttlSeconds ?? DEFAULT_DISCLOSURE_TTL_SECONDS;
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < MIN_DISCLOSURE_TTL_SECONDS ||
    ttlSeconds > MAX_DISCLOSURE_TTL_SECONDS
  ) {
    throw new RangeError("disclosure_ttl_out_of_range");
  }

  const issuedAt = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
    throw new RangeError("disclosure_issued_at_invalid");
  }
  const expiresAt = issuedAt + ttlSeconds;
  const nonce = params.nonce ?? generateNonZeroBytes32();

  const typedData = buildDisclosureRequestTypedData({
    chainId: params.chainId,
    viewer: params.viewer,
    ...(params.targetSid !== undefined ? { targetSid: params.targetSid } : {}),
    ...(params.planId !== undefined ? { planId: params.planId } : {}),
    ...(params.orderId !== undefined ? { orderId: params.orderId } : {}),
    scope: params.scope,
    purpose: params.purpose,
    nonce,
    issuedAt,
    expiresAt,
  });

  const signature = await params.signTypedData(typedData);

  const token: StoreDisclosureRequestToken = {
    chainId: typedData.domain.chainId,
    viewer: typedData.message.viewer,
    ...(params.targetSid !== undefined ? { targetSid: typedData.message.targetSid } : {}),
    ...(params.planId !== undefined ? { planId: typedData.message.planId } : {}),
    ...(params.orderId !== undefined ? { orderId: typedData.message.orderId } : {}),
    scope: typedData.message.scope,
    purpose: typedData.message.purpose,
    nonce: typedData.message.nonce,
    issuedAt,
    expiresAt,
    signature,
  };

  const headerValue = encodeDisclosureRequestHeader(token);
  const commitment = computeDisclosureCommitment({
    chainId: typedData.domain.chainId,
    viewer: typedData.message.viewer,
    targetSid: typedData.message.targetSid,
    planId: typedData.message.planId,
    orderId: typedData.message.orderId,
    scope: typedData.message.scope,
    purpose: typedData.message.purpose,
    nonce: typedData.message.nonce,
  });

  return { token, headerValue, commitment };
}

export async function requestSignedDisclosure<T>(
  params: RequestSignedDisclosureParams<T>,
): Promise<T> {
  const { token, commitment } = await signDisclosureRequest(params);
  try {
    return await params.execute(token);
  } catch (error) {
    if (
      error instanceof StoreReadError &&
      error.status === 403 &&
      (error.serverErrorCode === ONCHAIN_COMMITMENT_REQUIRED_ERROR ||
        error.message.includes(ONCHAIN_COMMITMENT_REQUIRED_ERROR)) &&
      params.onCommitmentRequired !== undefined
    ) {
      await params.onCommitmentRequired(commitment);
      return await params.execute(token);
    }
    throw error;
  }
}
