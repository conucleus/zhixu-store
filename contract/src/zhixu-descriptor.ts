// uvp.zhixuDescriptor.v1 哈希标准、最小文档契约与密码学解析校验单源；
// stageId/signalId 推导与字节哈希单向复用 @uvp-eth/protocol-bindings。

import { hashEvidenceBytes, onchainSignalId, onchainStageId } from "@uvp-eth/protocol-bindings";
import type { Hex } from "viem";

export const ZHIXU_DESCRIPTOR_SCHEMA_VERSION = "uvp.zhixuDescriptor.v1" as const;

export interface ZhixuDescriptorLocalizedLabel {
  readonly default: string;
  readonly i18n?: Readonly<Record<string, string>>;
}

export interface ZhixuDescriptorStageMeta {
  readonly stageIdentifier: string;
  readonly label: ZhixuDescriptorLocalizedLabel;
  readonly description?: ZhixuDescriptorLocalizedLabel;
}

export interface ZhixuDescriptorSignalMeta {
  readonly stageIdentifier: string;
  readonly signalName: string;
  readonly label: ZhixuDescriptorLocalizedLabel;
  readonly description?: ZhixuDescriptorLocalizedLabel;
}

export interface ZhixuDescriptorArtifactRef {
  readonly uri: string;
  readonly hash: Hex;
}

export interface ZhixuDescriptorDocument {
  readonly schemaVersion: typeof ZHIXU_DESCRIPTOR_SCHEMA_VERSION;
  readonly displayName: ZhixuDescriptorLocalizedLabel;
  readonly summary?: ZhixuDescriptorLocalizedLabel;
  readonly workbenchUrlTemplate?: string;
  readonly stages: Readonly<Record<string, ZhixuDescriptorStageMeta>>;
  readonly signals: Readonly<Record<string, ZhixuDescriptorSignalMeta>>;
  readonly sourceYaml?: ZhixuDescriptorArtifactRef;
  readonly compiledArtifact?: ZhixuDescriptorArtifactRef;
}

export interface ZhixuDescriptorParseResult {
  readonly valid: boolean;
  readonly computedHash: Hex;
  readonly document?: ZhixuDescriptorDocument;
  readonly errors: readonly string[];
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/u;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function computeZhixuDescriptorHash(raw: Uint8Array | string): Hex {
  const bytes = toRawBytes(raw);
  return hashEvidenceBytes(bytes).evidenceHash.toLowerCase() as Hex;
}

export function parseZhixuDescriptorDocument(
  raw: Uint8Array | string,
  expectedDescriptorHash?: string,
): ZhixuDescriptorParseResult {
  const bytes = toRawBytes(raw);
  const computedHash = computeZhixuDescriptorHash(bytes);
  const errors: string[] = [];

  if (expectedDescriptorHash !== undefined) {
    if (typeof expectedDescriptorHash !== "string" || !BYTES32_RE.test(expectedDescriptorHash)) {
      errors.push("descriptor_expected_hash_invalid");
    } else if (computedHash !== expectedDescriptorHash.toLowerCase()) {
      errors.push("descriptor_hash_mismatch");
    }
  }

  let parsed: unknown;
  try {
    const text = typeof raw === "string" ? raw : UTF8_DECODER.decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    errors.push("descriptor_invalid_json");
    return { valid: false, computedHash, errors };
  }

  if (!isPlainObject(parsed)) {
    errors.push("descriptor_invalid_root");
    return { valid: false, computedHash, errors };
  }

  if (parsed["schemaVersion"] !== ZHIXU_DESCRIPTOR_SCHEMA_VERSION) {
    errors.push("descriptor_unsupported_schema_version");
  }

  if (!isValidLocalizedLabel(parsed["displayName"])) {
    errors.push("descriptor_invalid_display_name");
  }

  if (parsed["summary"] !== undefined && !isValidLocalizedLabel(parsed["summary"])) {
    errors.push("descriptor_invalid_summary");
  }

  if (
    parsed["workbenchUrlTemplate"] !== undefined &&
    !isNonEmptyString(parsed["workbenchUrlTemplate"])
  ) {
    errors.push("descriptor_invalid_workbench_url_template");
  }

  validateStages(parsed["stages"], errors);
  validateSignals(parsed["signals"], errors);

  if (parsed["sourceYaml"] !== undefined && !isValidArtifactRef(parsed["sourceYaml"])) {
    errors.push("descriptor_invalid_source_yaml");
  }

  if (
    parsed["compiledArtifact"] !== undefined &&
    !isValidArtifactRef(parsed["compiledArtifact"])
  ) {
    errors.push("descriptor_invalid_compiled_artifact");
  }

  if (errors.length > 0) {
    return { valid: false, computedHash, errors };
  }

  return {
    valid: true,
    computedHash,
    document: parsed as unknown as ZhixuDescriptorDocument,
    errors: [],
  };
}

function toRawBytes(raw: Uint8Array | string): Uint8Array {
  if (typeof raw === "string") {
    return UTF8_ENCODER.encode(raw);
  }
  if (raw instanceof Uint8Array) {
    return raw;
  }
  throw new TypeError("raw descriptor must be a Uint8Array or string");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidLocalizedLabel(value: unknown): boolean {
  if (!isPlainObject(value) || !isNonEmptyString(value["default"])) {
    return false;
  }
  const i18n = value["i18n"];
  if (i18n === undefined) {
    return true;
  }
  if (!isPlainObject(i18n)) {
    return false;
  }
  for (const [locale, text] of Object.entries(i18n)) {
    if (!isNonEmptyString(locale) || !isNonEmptyString(text)) {
      return false;
    }
  }
  return true;
}

function isValidArtifactRef(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value["uri"]) &&
    typeof value["hash"] === "string" &&
    BYTES32_RE.test(value["hash"])
  );
}

function validateStages(value: unknown, errors: string[]): void {
  if (!isPlainObject(value)) {
    errors.push("descriptor_invalid_stages");
    return;
  }
  const seen = new Set<string>();
  for (const [stageId, meta] of Object.entries(value)) {
    if (!BYTES32_RE.test(stageId)) {
      errors.push(`descriptor_invalid_stage_id:${stageId}`);
      continue;
    }
    const lowerStageId = stageId.toLowerCase();
    if (seen.has(lowerStageId)) {
      errors.push(`descriptor_duplicate_stage_id:${lowerStageId}`);
      continue;
    }
    seen.add(lowerStageId);

    if (!isPlainObject(meta)) {
      errors.push(`descriptor_invalid_stage_meta:${stageId}`);
      continue;
    }
    if (!isNonEmptyString(meta["stageIdentifier"])) {
      errors.push(`descriptor_invalid_stage_identifier:${stageId}`);
    } else if (onchainStageId(meta["stageIdentifier"]).toLowerCase() !== lowerStageId) {
      errors.push(`descriptor_stage_id_mismatch:${stageId}`);
    }
    if (!isValidLocalizedLabel(meta["label"])) {
      errors.push(`descriptor_invalid_stage_label:${stageId}`);
    }
    if (meta["description"] !== undefined && !isValidLocalizedLabel(meta["description"])) {
      errors.push(`descriptor_invalid_stage_description:${stageId}`);
    }
  }
}

function validateSignals(value: unknown, errors: string[]): void {
  if (!isPlainObject(value)) {
    errors.push("descriptor_invalid_signals");
    return;
  }
  const seen = new Set<string>();
  for (const [signalId, meta] of Object.entries(value)) {
    if (!BYTES32_RE.test(signalId)) {
      errors.push(`descriptor_invalid_signal_id:${signalId}`);
      continue;
    }
    const lowerSignalId = signalId.toLowerCase();
    if (seen.has(lowerSignalId)) {
      errors.push(`descriptor_duplicate_signal_id:${lowerSignalId}`);
      continue;
    }
    seen.add(lowerSignalId);

    if (!isPlainObject(meta)) {
      errors.push(`descriptor_invalid_signal_meta:${signalId}`);
      continue;
    }
    const validStageIdentifier = isNonEmptyString(meta["stageIdentifier"]);
    const validSignalName = isNonEmptyString(meta["signalName"]);
    if (!validStageIdentifier) {
      errors.push(`descriptor_invalid_signal_stage_identifier:${signalId}`);
    }
    if (!validSignalName) {
      errors.push(`descriptor_invalid_signal_name:${signalId}`);
    }
    if (validStageIdentifier && validSignalName) {
      const expectedSignalId = onchainSignalId(
        `${meta["stageIdentifier"]}.${meta["signalName"]}`,
      ).toLowerCase();
      if (expectedSignalId !== lowerSignalId) {
        errors.push(`descriptor_signal_id_mismatch:${signalId}`);
      }
    }
    if (!isValidLocalizedLabel(meta["label"])) {
      errors.push(`descriptor_invalid_signal_label:${signalId}`);
    }
    if (meta["description"] !== undefined && !isValidLocalizedLabel(meta["description"])) {
      errors.push(`descriptor_invalid_signal_description:${signalId}`);
    }
  }
}
