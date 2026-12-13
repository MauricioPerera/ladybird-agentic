/*
 * Copyright (c) 2026, Ladybird contributors.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { isLocalNode, normalizeStep, sanitizeId } from "./workflow.js";

export const PINNED_OUTPUTS_VERSION = 1;
export const NATIVE_RUNS_MIGRATION_VERSION = 2;

function cloneJson(value) {
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value));
}

function copyPresentFields(value, fields) {
    const copy = {};
    if (!value || typeof value !== "object") return copy;
    for (const field of fields) {
        if (Object.prototype.hasOwnProperty.call(value, field)) copy[field] = cloneJson(value[field]);
    }
    return copy;
}

function sanitizeLegacyStepRecord(step) {
    return copyPresentFields(step, ["index", "action", "label", "serviceId", "status", "duration_ms", "attempts"]);
}

export function sanitizeLegacyRunRecord(run) {
    const safe = copyPresentFields(run, [
        "run_id",
        "flow_id",
        "flow_name",
        "status",
        "started_at_ms",
        "finished_at_ms",
        "duration_ms",
        "current_step_index",
        "total_steps",
    ]);
    if (Array.isArray(run?.steps)) safe.steps = run.steps.map(sanitizeLegacyStepRecord);
    return safe;
}

function nativeStepOwners(workflows) {
    const owners = new Map();
    const addOwner = (nativeFlowId, owner) => {
        if (!owners.has(nativeFlowId)) {
            owners.set(nativeFlowId, owner);
            return;
        }
        const previous = owners.get(nativeFlowId);
        if (!previous || previous.workflowId !== owner.workflowId || previous.stepIndex !== owner.stepIndex)
            owners.set(nativeFlowId, null);
    };
    for (const workflow of workflows || []) {
        if (!workflow || typeof workflow.id !== "string" || !Array.isArray(workflow.steps)) continue;
        for (let index = 0; index < workflow.steps.length; index++) {
            const step = normalizeStep(workflow.steps[index]);
            if (!isLocalNode(step)) {
                addOwner(sanitizeId(`${workflow.id}-s${index}`, "step-flow"), {
                    workflowId: workflow.id,
                    stepIndex: index,
                });
                continue;
            }
            if (step.kind !== "foreach" || isLocalNode(step.bodyStep)) continue;
            for (let iteration = 0; iteration < step.maxItems; iteration++) {
                addOwner(sanitizeId(`${workflow.id}-s${index}_it${iteration}`, "step-flow"), {
                    workflowId: workflow.id,
                    stepIndex: index,
                });
            }
        }
    }
    return owners;
}

function finiteTime(value) {
    const time = Number(value);
    return Number.isFinite(time) && time >= 0 ? time : null;
}

function corroboratesNativeRun(nativeRun, owner, pipelineRun) {
    if (pipelineRun?.flow_id !== owner.workflowId || !Array.isArray(pipelineRun.steps)) return false;
    const pipelineStep = pipelineRun.steps.find(step => Number(step?.index) === owner.stepIndex);
    if (!pipelineStep || typeof pipelineStep.label !== "string" || !pipelineStep.label) return false;
    if (typeof nativeRun?.flow_name !== "string" || nativeRun.flow_name !== pipelineStep.label) return false;
    const nativeStarted = finiteTime(nativeRun?.started_at_ms);
    const pipelineStarted = finiteTime(pipelineRun?.started_at_ms);
    const pipelineFinished = finiteTime(pipelineRun?.finished_at_ms);
    if (nativeStarted === null || pipelineStarted === null || pipelineFinished === null) return false;
    return nativeStarted >= pipelineStarted && nativeStarted <= pipelineFinished;
}

export function planLegacyNativeRunMigration({ nativeRuns, legacyWorkflows, legacyPipelineRuns } = {}) {
    const owners = nativeStepOwners(legacyWorkflows);
    const redactRunIds = new Set();
    const metadataOnlyRunIds = new Set();
    for (const run of nativeRuns || []) {
        if (!run || typeof run.run_id !== "string" || !run.run_id) continue;
        const owner = typeof run.flow_id === "string" ? owners.get(run.flow_id) : null;
        const knownFlowStudioRun = owner
            ? (legacyPipelineRuns || []).some(pipelineRun => corroboratesNativeRun(run, owner, pipelineRun))
            : false;
        (knownFlowStudioRun ? redactRunIds : metadataOnlyRunIds).add(run.run_id);
    }
    return {
        redactRunIds: [...redactRunIds],
        metadataOnlyRunIds: [...metadataOnlyRunIds],
    };
}

function uniqueRunIds(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter(entry => typeof entry === "string" && entry.length > 0))];
}

export function parseNativeRunsMigrationMarker(value) {
    // Revision 2 used true only after redacting every native run then present. Runs
    // written after that marker already pass through native structured redaction.
    if (value === true) {
        return { revision2Complete: true, metadataOnlyRunIds: [], pendingRedactionRunIds: [] };
    }
    if (!value || typeof value !== "object" || value.version !== NATIVE_RUNS_MIGRATION_VERSION) return null;
    return {
        revision2Complete: false,
        metadataOnlyRunIds: uniqueRunIds(value.metadataOnlyRunIds),
        pendingRedactionRunIds: uniqueRunIds(value.pendingRedactionRunIds),
    };
}

export function projectLegacyNativeRuns(records, metadataOnlyRunIds) {
    const selected = metadataOnlyRunIds instanceof Set ? metadataOnlyRunIds : new Set(uniqueRunIds(metadataOnlyRunIds));
    return (records || []).map(record => (selected.has(record?.run_id) ? sanitizeLegacyRunRecord(record) : record));
}

function normalizeCurrentWorkflow(workflow) {
    const copy = cloneJson(workflow || {});
    const pinsAreCurrent =
        copy.pinnedOutputsVersion === PINNED_OUTPUTS_VERSION &&
        copy.pinnedOutputs &&
        typeof copy.pinnedOutputs === "object" &&
        !Array.isArray(copy.pinnedOutputs);
    copy.pinnedOutputs = pinsAreCurrent ? copy.pinnedOutputs : {};
    copy.pinnedOutputsVersion = PINNED_OUTPUTS_VERSION;
    return copy;
}

function migrateLegacyWorkflow(workflow) {
    const copy = cloneJson(workflow || {});
    copy.pinnedOutputs = {};
    copy.pinnedOutputsVersion = PINNED_OUTPUTS_VERSION;
    return copy;
}

export function sanitizeImportedWorkflow(workflow) {
    return migrateLegacyWorkflow(workflow);
}

export function migrateFlowStudioStorage({ currentWorkflows, legacyWorkflows, currentRuns, legacyRuns } = {}) {
    const hasCurrentWorkflows = Array.isArray(currentWorkflows);
    const hasCurrentRuns = Array.isArray(currentRuns);
    return {
        workflows: (hasCurrentWorkflows ? currentWorkflows : Array.isArray(legacyWorkflows) ? legacyWorkflows : []).map(
            hasCurrentWorkflows ? normalizeCurrentWorkflow : migrateLegacyWorkflow
        ),
        runs: (hasCurrentRuns ? currentRuns : Array.isArray(legacyRuns) ? legacyRuns : []).map(
            hasCurrentRuns ? cloneJson : sanitizeLegacyRunRecord
        ),
        migratedWorkflows: !hasCurrentWorkflows && Array.isArray(legacyWorkflows),
        migratedRuns: !hasCurrentRuns && Array.isArray(legacyRuns),
    };
}
