// Typed failure for malformed Store read wire payloads; carries the JSON path
// of the first field that did not match the contract.

export class StoreReadContractError extends Error {
  override readonly name = "StoreReadContractError";
  readonly path: string;

  constructor(path: string, problem: string, options?: { readonly cause?: unknown }) {
    super(`store read wire ${path}: ${problem}`, options);
    this.path = path;
  }
}
