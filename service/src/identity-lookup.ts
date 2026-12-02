// Pure lookups over @uvp-eth/chain-read-contract's ChainIdentityState:
// registrar authorization (current and historical per block), on-chain
// attestation revocations, disclosure commitments, and supplier lookups.

import type {
  ChainDisclosureCommitment,
  ChainIdentityState,
  ChainOnChainSupplier,
} from "@uvp-eth/chain-read-contract";
import type { Address } from "@uvp-eth/service-runtime";

export function authorizedSupplierRegistrarAccounts(
  state: ChainIdentityState,
  registryAddress?: Address,
): readonly Address[] {
  const authorized = new Set<Address>();
  for (const [registrar, allowed] of Object.entries(state.registrars)) {
    if (allowed === true) {
      authorized.add(registrar.toLowerCase() as Address);
    }
  }
  for (const knownRegistry of knownIdentityRegistryAddresses(state, registryAddress)) {
    const owner = lookupRecordValue(state.owners, knownRegistry);
    if (owner) {
      authorized.add(owner.toLowerCase() as Address);
    }
  }
  return [...authorized].sort();
}

export function historicalSupplierRegistrarAccounts(
  state: ChainIdentityState,
  registryAddress?: Address,
): readonly Address[] {
  const accounts = new Set<Address>(
    authorizedSupplierRegistrarAccounts(state, registryAddress),
  );
  for (const [registrar, history] of Object.entries(state.registrarHistory)) {
    if (history.some((entry) => entry.allowed === true)) {
      accounts.add(registrar.toLowerCase() as Address);
    }
  }
  for (const knownRegistry of knownIdentityRegistryAddresses(state, registryAddress)) {
    const history = lookupRecordValue(state.ownerHistory, knownRegistry);
    for (const entry of history ?? []) {
      accounts.add(entry.owner.toLowerCase() as Address);
    }
  }
  return [...accounts].sort();
}

export function isSupplierRegistrarAuthorized(
  state: ChainIdentityState,
  registrarAccount: string,
  registryAddress?: Address,
): boolean {
  const normalizedRegistrar = registrarAccount.toLowerCase();
  if (lookupRecordValue(state.registrars, normalizedRegistrar) === true) {
    return true;
  }
  return isRegistryOwner(state, normalizedRegistrar, registryAddress);
}

export function isSupplierRegistrarAuthorizedAtBlock(
  state: ChainIdentityState,
  registrarAccount: string,
  blockNumber: bigint | string,
  registryAddress?: Address,
): boolean {
  const targetBlock = typeof blockNumber === "bigint" ? blockNumber : BigInt(blockNumber);
  const normalizedRegistrar = registrarAccount.toLowerCase();
  const history = lookupRecordValue(state.registrarHistory, normalizedRegistrar);
  if (history && history.length > 0) {
    let allowedAtBlock: boolean | undefined;
    for (const entry of history) {
      if (BigInt(entry.blockNumber) <= targetBlock) {
        allowedAtBlock = entry.allowed;
      }
    }
    if (allowedAtBlock === true) {
      return true;
    }
  }
  return isRegistryOwnerAtBlock(state, normalizedRegistrar, targetBlock, registryAddress);
}

export function getAttestationOnChainRevokedAt(
  state: ChainIdentityState,
  registrarAccount: string,
  attestationUid: string,
): number | undefined {
  const key = `${registrarAccount.toLowerCase()}:${attestationUid.toLowerCase()}`;
  return lookupRecordValue(state.attestationRevocations, key);
}

export function getDisclosureCommitment(
  state: ChainIdentityState,
  committer: string,
  blindedReceiptHash: string,
): ChainDisclosureCommitment | undefined {
  const key = `${committer.toLowerCase()}:${blindedReceiptHash.toLowerCase()}`;
  return lookupRecordValue(state.disclosureCommitments, key);
}

export function findSupplierBySid(
  state: ChainIdentityState,
  sid: string,
): ChainOnChainSupplier | undefined {
  const normalized = sid.toLowerCase();
  return state.suppliers.find((supplier) => supplier.sid.toLowerCase() === normalized);
}

export function findSupplierByAccount(
  state: ChainIdentityState,
  account: string,
): ChainOnChainSupplier | undefined {
  const normalized = account.toLowerCase();
  return state.suppliers.find((supplier) => supplier.account.toLowerCase() === normalized);
}

export function findActiveSupplierByAccount(
  state: ChainIdentityState,
  account: string,
): ChainOnChainSupplier | undefined {
  const normalized = account.toLowerCase();
  return state.suppliers.find(
    (supplier) =>
      supplier.account.toLowerCase() === normalized && supplier.onChainStatus === "active",
  );
}

function knownIdentityRegistryAddresses(
  state: ChainIdentityState,
  registryAddress?: Address,
): readonly string[] {
  if (registryAddress) {
    return [registryAddress.toLowerCase()];
  }
  const knownRegistries = new Set<string>();
  for (const supplier of state.suppliers) {
    knownRegistries.add(supplier.registryAddress.toLowerCase());
  }
  return [...knownRegistries];
}

function isRegistryOwner(
  state: ChainIdentityState,
  normalizedRegistrar: string,
  registryAddress?: Address,
): boolean {
  for (const knownRegistry of knownIdentityRegistryAddresses(state, registryAddress)) {
    const owner = lookupRecordValue(state.owners, knownRegistry);
    if (owner?.toLowerCase() === normalizedRegistrar) {
      return true;
    }
  }
  return false;
}

function isRegistryOwnerAtBlock(
  state: ChainIdentityState,
  normalizedRegistrar: string,
  targetBlock: bigint,
  registryAddress?: Address,
): boolean {
  for (const knownRegistry of knownIdentityRegistryAddresses(state, registryAddress)) {
    const history = lookupRecordValue(state.ownerHistory, knownRegistry);
    if (!history || history.length === 0) {
      continue;
    }
    let ownerAtBlock: Address | undefined;
    for (const entry of history) {
      if (BigInt(entry.blockNumber) <= targetBlock) {
        ownerAtBlock = entry.owner;
      }
    }
    if (ownerAtBlock?.toLowerCase() === normalizedRegistrar) {
      return true;
    }
  }
  return false;
}

function lookupRecordValue<TValue>(
  record: Readonly<Record<string, TValue>>,
  normalizedKey: string,
): TValue | undefined {
  if (Object.prototype.hasOwnProperty.call(record, normalizedKey)) {
    return record[normalizedKey];
  }
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === normalizedKey) {
      return value;
    }
  }
  return undefined;
}
