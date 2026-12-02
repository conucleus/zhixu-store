import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { onchainSignalId, onchainStageId } from "@uvp-eth/protocol-bindings";
import type { Hex } from "viem";
import {
  ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  computeZhixuDescriptorHash,
  parseZhixuDescriptorDocument,
} from "../src/index.js";

const bytes32 = (suffix: string): Hex => `0x${suffix.padStart(64, "0")}` as Hex;

describe("ZhixuDescriptor document verification", () => {
  it("hashes, parses, and cryptographically verifies ZhixuDescriptor documents", () => {
    const intakeStageId = onchainStageId("intake");
    const intakeCmpSignalId = onchainSignalId("intake.cmp");
    const validDoc = {
      schemaVersion: ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
      displayName: { default: "Order Intake", i18n: { "zh-CN": "收单流程" } },
      summary: { default: "Standard intake flow" },
      workbenchUrlTemplate: "https://app.example.com/orders/{orderId}",
      stages: {
        [intakeStageId]: {
          stageIdentifier: "intake",
          label: { default: "Intake" },
          description: { default: "Collect documents" },
        },
      },
      signals: {
        [intakeCmpSignalId]: {
          stageIdentifier: "intake",
          signalName: "cmp",
          label: { default: "Completed" },
        },
      },
      sourceYaml: { uri: "ipfs://source-yaml", hash: bytes32("10") },
      compiledArtifact: { uri: "ipfs://compiled-artifact", hash: bytes32("20") },
      xAppExtension: { theme: "compact" },
    };
    const rawString = JSON.stringify(validDoc);
    const rawBytes = new TextEncoder().encode(rawString);
    const expectedHash = computeZhixuDescriptorHash(rawString);
    assert.equal(computeZhixuDescriptorHash(rawBytes), expectedHash);

    const parsedFromString = parseZhixuDescriptorDocument(rawString, expectedHash);
    assert.equal(parsedFromString.valid, true);
    assert.equal(parsedFromString.computedHash, expectedHash);
    assert.deepEqual(parsedFromString.errors, []);
    assert.deepEqual(parsedFromString.document, validDoc);

    const parsedFromBytes = parseZhixuDescriptorDocument(
      rawBytes,
      `0x${expectedHash.slice(2).toUpperCase()}`,
    );
    assert.equal(parsedFromBytes.valid, true);

    const hashMismatch = parseZhixuDescriptorDocument(rawString, bytes32("ff"));
    assert.equal(hashMismatch.valid, false);
    assert.equal(hashMismatch.document, undefined);
    assert.deepEqual(hashMismatch.errors, ["descriptor_hash_mismatch"]);

    const invalidExpectedHash = parseZhixuDescriptorDocument(rawString, "not-a-hash");
    assert.equal(invalidExpectedHash.valid, false);
    assert.deepEqual(invalidExpectedHash.errors, ["descriptor_expected_hash_invalid"]);

    const invalidJson = parseZhixuDescriptorDocument("{broken");
    assert.equal(invalidJson.valid, false);
    assert.deepEqual(invalidJson.errors, ["descriptor_invalid_json"]);

    const wrongVersion = parseZhixuDescriptorDocument(
      JSON.stringify({ ...validDoc, schemaVersion: "uvp.zhixuDescriptor.v2" }),
    );
    assert.equal(wrongVersion.valid, false);
    assert.deepEqual(wrongVersion.errors, ["descriptor_unsupported_schema_version"]);

    const forgedStage = parseZhixuDescriptorDocument(
      JSON.stringify({
        ...validDoc,
        stages: {
          [bytes32("99")]: {
            stageIdentifier: "intake",
            label: { default: "Spoofed" },
          },
        },
      }),
    );
    assert.equal(forgedStage.valid, false);
    assert.deepEqual(forgedStage.errors, [`descriptor_stage_id_mismatch:${bytes32("99")}`]);

    const forgedSignal = parseZhixuDescriptorDocument(
      JSON.stringify({
        ...validDoc,
        signals: {
          [bytes32("88")]: {
            stageIdentifier: "intake",
            signalName: "cmp",
            label: { default: "Spoofed" },
          },
        },
      }),
    );
    assert.equal(forgedSignal.valid, false);
    assert.deepEqual(forgedSignal.errors, [`descriptor_signal_id_mismatch:${bytes32("88")}`]);

    const duplicateCaseStage = parseZhixuDescriptorDocument(
      JSON.stringify({
        ...validDoc,
        stages: {
          [intakeStageId]: { stageIdentifier: "intake", label: { default: "Lower" } },
          [`0x${intakeStageId.slice(2).toUpperCase()}`]: {
            stageIdentifier: "intake",
            label: { default: "Upper" },
          },
        },
      }),
    );
    assert.equal(duplicateCaseStage.valid, false);
    assert.deepEqual(duplicateCaseStage.errors, [`descriptor_duplicate_stage_id:${intakeStageId}`]);

    const badOptionalRefs = parseZhixuDescriptorDocument(
      JSON.stringify({
        ...validDoc,
        workbenchUrlTemplate: "  ",
        sourceYaml: { uri: "ipfs://src", hash: "0x1234" },
      }),
    );
    assert.equal(badOptionalRefs.valid, false);
    assert.deepEqual(badOptionalRefs.errors, [
      "descriptor_invalid_workbench_url_template",
      "descriptor_invalid_source_yaml",
    ]);
  });
});
