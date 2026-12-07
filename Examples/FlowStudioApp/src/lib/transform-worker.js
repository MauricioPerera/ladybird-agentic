/*
 * Copyright (c) 2026, Ladybird contributors.
 * SPDX-License-Identifier: BSD-2-Clause
 */

// These fragments are assembled into a per-run blob: Worker only inside the
// opaque-origin frame in sandbox.js, avoiding AsyncFunction/'unsafe-eval'.
export const TRANSFORM_WORKER_PREFIX = `'use strict';

const __post = self.postMessage.bind(self);
const __run = async function (
  input,
  outputs,
  vars,
  fetch,
  XMLHttpRequest,
  WebSocket,
  EventSource,
  importScripts,
  self,
  globalThis,
  navigator,
  indexedDB,
  caches,
  Worker,
  SharedWorker,
  BroadcastChannel
) {
  'use strict';
`;

export const TRANSFORM_WORKER_SUFFIX = `
};

self.onmessage = async (event) => {
  const { input, outputs, vars } = event.data || {};
  try {
    const result = await __run(input, outputs, vars);
    __post({ ok: true, result });
  } catch (error) {
    __post({ ok: false, error: error?.message || String(error) });
  }
};
`;

export function buildTransformWorkerSource(code) {
    return `${TRANSFORM_WORKER_PREFIX}${String(code || "return input;")}${TRANSFORM_WORKER_SUFFIX}`;
}
