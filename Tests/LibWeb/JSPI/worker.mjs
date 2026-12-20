// (module
//   (import "env" "pause" (func (param i32) (result i32)))
//   (func (export "run") (param i32) (result i32)
//     local.get 0
//     local.get 0
//     call 0
//     i32.add
//     call 0))
const program = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f, 0x02, 0x0d, 0x01,
    0x03, 0x65, 0x6e, 0x76, 0x05, 0x70, 0x61, 0x75, 0x73, 0x65, 0x00, 0x00, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01,
    0x03, 0x72, 0x75, 0x6e, 0x00, 0x01, 0x0a, 0x0d, 0x01, 0x0b, 0x00, 0x20, 0x00, 0x20, 0x00, 0x10, 0x00, 0x6a, 0x10,
    0x00, 0x0b,
]);

const port =
    typeof globalThis.postMessage === "function"
        ? {
              send: data => globalThis.postMessage(data),
              listen: callback => globalThis.addEventListener("message", ({ data }) => callback(data)),
          }
        : await import("node:worker_threads").then(({ parentPort }) => ({
              send: data => parentPort.postMessage(data),
              listen: callback => parentPort.on("message", callback),
          }));

if (typeof WebAssembly.Suspending !== "function" || typeof WebAssembly.promising !== "function") {
    port.send({ type: "unsupported" });
} else {
    const module = new WebAssembly.Module(program);
    const instantiate = pause => new WebAssembly.Instance(module, { env: { pause } });
    const sync = WebAssembly.promising(instantiate(new WebAssembly.Suspending(value => value + 1)).exports.run);
    const unwrapped = instantiate(new WebAssembly.Suspending(value => Promise.resolve(value + 1))).exports.run;
    const syncResult = await sync(20);
    let caughtSuspendError;
    try {
        unwrapped(20);
    } catch (error) {
        caughtSuspendError = error instanceof WebAssembly.SuspendError;
    }

    const pending = new Map();
    let nextRequest = 0;
    const pause = new WebAssembly.Suspending(
        value =>
            new Promise((resolve, reject) => {
                const request = ++nextRequest;
                pending.set(request, { resolve, reject, value });
                port.send({ type: "waiting", request, value });
            })
    );
    const instance = instantiate(pause);
    const run = WebAssembly.promising(instance.exports.run);

    port.listen(({ type, call, seed, request }) => {
        switch (type) {
            case "run":
                run(seed).then(
                    value => port.send({ type: "done", call, value }),
                    error => port.send({ type: "rejected", call, message: error.message })
                );
                if (call === "closed") {
                    setTimeout(() => {
                        // If termination failed to stop this worker, give both imports a chance to complete.
                        for (const { resolve, value } of pending.values()) resolve(value + 1);
                        setTimeout(() => {
                            for (const { resolve, value } of pending.values()) resolve(value + 1);
                        }, 20);
                    }, 100);
                }
                break;
            case "ping":
                port.send({ type: "pong" });
                break;
            case "resume":
            case "reject": {
                const operation = pending.get(request);
                pending.delete(request);
                if (type === "resume") operation.resolve(operation.value + 1);
                else operation.reject(new Error("fixture rejection"));
                break;
            }
        }
    });
    port.send({ type: "ready", syncResult, caughtSuspendError });
}
