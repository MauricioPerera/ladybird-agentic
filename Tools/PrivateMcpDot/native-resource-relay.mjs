import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { consumeResourceEvents } from "./native-resource-events.mjs";

// Reuse the directory's existing authenticated Unix socket. Native credentials
// stay with its existing browser-role process; never send them to the frontend.
export function createNativeResourceRelay({
    origin = "http://127.0.0.1:7334/mcp",
    credential = () => readFileSync("/run/ladybird-private-mcp/token", "ascii").trim(),
    request = fetch,
} = {}) {
    const channels = new Map();
    async function rpc(method, params, consumer) {
        const response = await request(origin, {
            method: "POST",
            headers: {
                Authorization: "Bearer " + credential(),
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                ...(consumer && { "X-Ladybird-Resource-Consumer": consumer }),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error("Native resource transport unavailable");
        const reply = await response.json();
        if (reply.error) throw new Error("Native resource request rejected");
        return reply.result;
    }
    async function available() {
        const result = await rpc("server/discover", {});
        return result?.capabilities?.extensions?.["io.ladybird/resource-streams"]?.version === 1;
    }
    return {
        available,
        close() {
            for (const { stop, socket } of channels.values()) {
                stop.abort();
                socket.destroy();
            }
        },
        async open(socket) {
            if (channels.size >= 4 || socket.destroyed) throw new Error("Owned resource streams unavailable");
            const consumer = randomBytes(32).toString("base64url");
            const stop = new AbortController();
            const finish = () => stop.abort();
            socket.once("close", finish);
            socket.once("error", finish);
            const channel = { stop, socket };
            channels.set(consumer, channel);
            try {
                if (!(await available())) throw new Error("Owned resource streams unavailable");
                const deadline = setTimeout(() => stop.abort(), 10_000);
                let response;
                try {
                    response = await request(origin, {
                        headers: {
                            Authorization: "Bearer " + credential(),
                            Accept: "text/event-stream",
                            "X-Ladybird-Resource-Consumer": consumer,
                        },
                        signal: stop.signal,
                    });
                } finally {
                    clearTimeout(deadline);
                }
                if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream"))
                    throw new Error("Native resource stream unavailable");
                socket.setTimeout(0);
                socket.removeAllListeners("data");
                socket.on("data", () => socket.destroy());
                socket.resume();
                const nativeSession = response.headers.get("mcp-session-id");
                if (!nativeSession) throw new Error("Native resource generation missing");
                socket.write(JSON.stringify({ channel: consumer, nativeSession }) + "\n");
                await consumeResourceEvents(
                    response,
                    uri => {
                        if (!socket.write(JSON.stringify({ uri }) + "\n"))
                            throw new Error("Resource receiver backpressure");
                    },
                    { signal: stop.signal }
                );
            } finally {
                channels.delete(consumer);
                stop.abort();
                socket.destroy();
            }
        },
        async change(consumer, method, uri) {
            if (
                !channels.has(consumer) ||
                !["resources/subscribe", "resources/unsubscribe"].includes(method) ||
                typeof uri !== "string" ||
                uri.length > 512
            )
                throw new Error("Resource channel unavailable");
            await rpc(method, { uri }, consumer);
            return { accepted: true };
        },
    };
}
