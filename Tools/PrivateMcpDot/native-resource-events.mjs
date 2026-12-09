/** Consume native MCP resource notifications. No polling or scan timer. */
export async function consumeResourceEvents(response, onUpdate, { signal, maxFrameBytes = 64 * 1024 } = {}) {
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body)
        throw new Error("The native MCP did not open an SSE stream");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let line = "";
    let data = [];
    let frameBytes = 0;
    let carriageReturn = false;
    async function completeLine() {
        if (line === "") {
            if (data.length) {
                const message = JSON.parse(data.join("\n"));
                if (message.jsonrpc === "2.0" && message.method === "notifications/resources/updated") {
                    const uri = message.params?.uri;
                    if (typeof uri !== "string" || uri.length > 4096)
                        throw new Error("Invalid native resource notification");
                    await onUpdate(uri);
                }
            }
            data = [];
            frameBytes = 0;
        } else if (line.startsWith("data:")) {
            data.push(line.slice(5).replace(/^ /, ""));
        }
        line = "";
    }
    for await (const bytes of response.body) {
        signal?.throwIfAborted();
        for (const character of decoder.decode(bytes, { stream: true })) {
            if (carriageReturn && character === "\n") {
                carriageReturn = false;
                continue;
            }
            carriageReturn = character === "\r";
            frameBytes += Buffer.byteLength(character, "utf8");
            if (frameBytes > maxFrameBytes) throw new Error("Native SSE frame exceeds its limit");
            if (character === "\n" || character === "\r") await completeLine();
            else line += character;
        }
    }
    decoder.decode();
    signal?.throwIfAborted();
    throw new Error("The native MCP SSE stream closed");
}

/** Coalesce invalidations while an event-triggered read is already running. */
export function createResourceWorkQueue(work, onError = () => {}) {
    const pending = new Map();
    let running;
    let closed = false;
    function start() {
        if (!closed && pending.size && !running) {
            running = Promise.resolve()
                .then(async () => {
                    while (!closed && pending.size) {
                        const batch = [...pending.keys()];
                        const waiters = [...pending.values()].flat();
                        pending.clear();
                        try {
                            await work(batch);
                            for (const waiter of waiters) waiter.resolve();
                        } catch (error) {
                            for (const waiter of waiters) waiter.reject(error);
                            try {
                                onError(error);
                            } catch {
                                /* Preserve the original work failure. */
                            }
                        }
                    }
                })
                .finally(() => {
                    running = undefined;
                    // An invalidation can arrive between the last empty check and
                    // this continuation. It must start another event-driven drain.
                    start();
                });
        }
    }
    function signal(resource) {
        if (closed) return Promise.reject(new DOMException("Resource worker closed", "AbortError"));
        const waiter = Promise.withResolvers();
        const entries = pending.get(resource) ?? [];
        entries.push(waiter);
        pending.set(resource, entries);
        start();
        return waiter.promise;
    }
    return {
        signal,
        invalidate(resource) {
            if (closed) return;
            if (!pending.has(resource)) pending.set(resource, []);
            start();
        },
        async close() {
            closed = true;
            for (const waiters of pending.values())
                for (const waiter of waiters) waiter.reject(new DOMException("Resource worker closed", "AbortError"));
            pending.clear();
            await running;
        },
    };
}
