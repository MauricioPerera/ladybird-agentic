/*
 * Copyright (c) 2026, Ladybird contributors.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import assert from "node:assert/strict";
import {
    migrateFlowStudioStorage,
    NATIVE_RUNS_MIGRATION_VERSION,
    parseNativeRunsMigrationMarker,
    PINNED_OUTPUTS_VERSION,
    planLegacyNativeRunMigration,
    projectLegacyNativeRuns,
} from "../src/lib/migration.js";

const retiredCredential = "credential-no-longer-in-the-vault";
const legacyWorkflow = {
    id: "migration-check",
    name: "Migration Check",
    variables: { ordinary: "preserved" },
    steps: [{ kind: "step", serviceId: "mail", action: "extract", label: "Known browser step", save_as: "message" }],
    pinnedOutputs: { 0: { token: retiredCredential } },
};
const legacyRun = {
    run_id: "migration-run",
    flow_id: legacyWorkflow.id,
    flow_name: legacyWorkflow.name,
    status: "failed",
    started_at_ms: 100,
    finished_at_ms: 200,
    error: retiredCredential,
    outputs: { token: retiredCredential },
    steps: [
        {
            index: 0,
            action: "extract",
            label: "Known browser step",
            status: "failed",
            output: retiredCredential,
            error: retiredCredential,
        },
    ],
};

const firstBoot = migrateFlowStudioStorage({ legacyWorkflows: [legacyWorkflow], legacyRuns: [legacyRun] });
assert.equal(firstBoot.workflows[0].variables.ordinary, "preserved");
assert.deepEqual(firstBoot.workflows[0].steps, legacyWorkflow.steps);
assert.deepEqual(firstBoot.workflows[0].pinnedOutputs, {});
assert.equal(firstBoot.workflows[0].pinnedOutputsVersion, PINNED_OUTPUTS_VERSION);
assert.equal(Object.prototype.hasOwnProperty.call(firstBoot.runs[0], "outputs"), false);
assert.equal(Object.prototype.hasOwnProperty.call(firstBoot.runs[0], "error"), false);
assert.equal(Object.prototype.hasOwnProperty.call(firstBoot.runs[0].steps[0], "output"), false);
assert.ok(!JSON.stringify(firstBoot).includes(retiredCredential));

const knownRun = {
    run_id: "run-known-flowstudio",
    flow_id: "migration-check-s0",
    flow_name: "Known browser step",
    started_at_ms: 150,
    outputs: { token: retiredCredential },
};
const unrelatedRun = {
    run_id: "run-unrelated-native",
    flow_id: "unrelated-native-flow",
    started_at_ms: 150,
    outputs: { payload: "preserve these stored bytes" },
};
const ambiguousRun = {
    run_id: "run-ambiguous-native",
    flow_id: "migration-check-s0",
    started_at_ms: 300,
    outputs: { payload: "preserve these stored bytes too" },
};
const nativePlan = planLegacyNativeRunMigration({
    nativeRuns: [knownRun, unrelatedRun, ambiguousRun],
    legacyWorkflows: [legacyWorkflow],
    legacyPipelineRuns: [legacyRun],
});
assert.deepEqual(nativePlan.redactRunIds, ["run-known-flowstudio"]);
assert.deepEqual(nativePlan.metadataOnlyRunIds, ["run-unrelated-native", "run-ambiguous-native"]);

const freshSafeRun = {
    run_id: "run-fresh-safe",
    flow_id: "migration-check-s0",
    started_at_ms: 400,
    outputs: { payload: "new safe result" },
};
const projected = projectLegacyNativeRuns([unrelatedRun, ambiguousRun, freshSafeRun], nativePlan.metadataOnlyRunIds);
assert.equal(Object.prototype.hasOwnProperty.call(projected[0], "outputs"), false);
assert.equal(Object.prototype.hasOwnProperty.call(projected[1], "outputs"), false);
assert.equal(Object.prototype.hasOwnProperty.call(projected[0], "legacy_results_redacted"), false);
assert.deepEqual(projected[2].outputs, freshSafeRun.outputs);

const revision2Marker = parseNativeRunsMigrationMarker(true);
assert.equal(revision2Marker.revision2Complete, true);
assert.deepEqual(
    projectLegacyNativeRuns([freshSafeRun], revision2Marker.metadataOnlyRunIds)[0].outputs,
    freshSafeRun.outputs
);
const marker = parseNativeRunsMigrationMarker({
    version: NATIVE_RUNS_MIGRATION_VERSION,
    metadataOnlyRunIds: nativePlan.metadataOnlyRunIds,
    pendingRedactionRunIds: nativePlan.redactRunIds,
});
assert.deepEqual(marker.metadataOnlyRunIds, nativePlan.metadataOnlyRunIds);
assert.deepEqual(marker.pendingRedactionRunIds, nativePlan.redactRunIds);

const restarted = migrateFlowStudioStorage({
    currentWorkflows: firstBoot.workflows,
    currentRuns: firstBoot.runs,
});
assert.deepEqual(restarted.workflows, firstBoot.workflows);
assert.deepEqual(restarted.runs, firstBoot.runs);

restarted.workflows[0].pinnedOutputs = { 0: { safe: true } };
const afterNewPin = migrateFlowStudioStorage({
    currentWorkflows: restarted.workflows,
    currentRuns: [freshSafeRun],
});
assert.deepEqual(afterNewPin.workflows[0].pinnedOutputs, { 0: { safe: true } });
assert.deepEqual(afterNewPin.runs[0].outputs, { payload: "new safe result" });

console.log("Flow Studio secret migration check passed");
