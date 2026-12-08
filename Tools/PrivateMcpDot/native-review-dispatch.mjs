import { createHash } from "node:crypto";

export const sensitiveNativeTools = new Set([
    "upload_file",
    "call_page_tool",
    "install_unpacked_extension",
    "set_extension_enabled",
]);

// Credential principal, NOT a claim that two clients sharing a bearer are distinct.
// Never accept clientKey, dispatch actor/correlation or human cookies from model args.
export function authenticatedReviewClient(owner, auth) {
    if (
        typeof owner !== "string" ||
        !owner ||
        typeof auth?.clientId !== "string" ||
        !auth.clientId ||
        typeof auth.token !== "string" ||
        !auth.token
    )
        throw new Error("Authenticated connector credential required");
    return createHash("sha256")
        .update(JSON.stringify(["native-review-credential-v1", owner, auth.clientId, auth.token]))
        .digest("hex");
}

export async function dispatchWithNativeReview(method, params, clientKey, take, call) {
    if (method !== "tools/call" || !sensitiveNativeTools.has(params?.name) || !clientKey) return call(method, params);
    const review = await take({ action: "native_review_take", client_key: clientKey, method, params });
    if (review.error) throw new Error("Native review is not ready: " + review.error);
    if (review.state === "unrelated") return call(method, params);
    if (
        review.state !== "ready" ||
        !review.headers ||
        Object.keys(review.headers).sort().join(",") !== "X-Ladybird-Dispatch-Actor,X-Ladybird-Dispatch-Correlation"
    )
        throw new Error("Invalid trusted native review dispatch");
    // Local per-RPC headers. They are never returned by the public tool result.
    try {
        return await call(method, params, review.headers);
    } finally {
        // Return/throw the original native outcome. Cleanup cannot turn an
        // uncertain response into success, rollback, or a repeated operation.
        try {
            await take({
                action: "native_review_complete",
                client_key: clientKey,
                correlation: review.headers["X-Ladybird-Dispatch-Correlation"],
            });
        } catch {
            /* Native lease still expires closed. */
        }
    }
}

export async function notifyNativePolicyCommitted(request, owner) {
    try {
        const reply = await request({ owner, action: "native_permissions_changed" });
        return reply?.invalidated === true ? { invalidated: true } : { invalidated: false, pending: true };
    } catch {
        return { invalidated: false, pending: true };
    }
}
