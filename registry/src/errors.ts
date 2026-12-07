// Named registry failures: invalid input, unverifiable wallet signature, conflicting immutable entry, storage failure.

export class RegistryValidationError extends Error {
  override readonly name = "RegistryValidationError";
  readonly code = "registry_input_invalid";
}

export class RegistrySignatureError extends Error {
  override readonly name = "RegistrySignatureError";
  readonly code = "registry_signature_invalid";

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
  }
}

export class Eip1271RpcError extends Error {
  override readonly name = "Eip1271RpcError";
  readonly code = "eip1271_rpc_unavailable";

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
  }
}

export class RegistryEntryConflictError extends Error {
  override readonly name = "RegistryEntryConflictError";
  readonly code = "registry_entry_conflict";

  constructor(message: string, readonly key: Readonly<Record<string, string | number>>) {
    super(message);
  }
}

export class RegistryStorageError extends Error {
  override readonly name = "RegistryStorageError";
  readonly code = "registry_storage_error";
  readonly operation: string;
  readonly pgCode?: string;

  constructor(
    operation: string,
    message: string,
    options?: { readonly cause?: unknown; readonly pgCode?: string }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.operation = operation;
    if (options?.pgCode !== undefined) {
      this.pgCode = options.pgCode;
    }
  }
}
