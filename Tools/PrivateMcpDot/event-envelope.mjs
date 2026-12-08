// Bound the actual nested JSON wire body, not a JavaScript character count.
// Metadata, identity and scope are never removed to make a message fit.
export function fitEventEnvelope(event, limit = 256 * 1024) {
    if (Buffer.byteLength(JSON.stringify(event)) <= limit) return event;
    let payload;
    try {
        payload = JSON.parse(event.data.text);
    } catch {
        return null;
    }
    if (!payload || typeof payload.texto !== "string") return null;
    const original = payload.texto;
    let low = 0,
        high = original.length,
        best = null;
    while (low <= high) {
        const count = Math.floor((low + high) / 2);
        let end = count;
        if (end && /[\uD800-\uDBFF]/u.test(original[end - 1])) end--;
        const candidate = {
            ...event,
            data: {
                ...event.data,
                text: JSON.stringify({ ...payload, texto: original.slice(0, end), truncated: true }),
            },
        };
        if (Buffer.byteLength(JSON.stringify(candidate)) <= limit) {
            best = candidate;
            low = count + 1;
        } else high = count - 1;
    }
    return best;
}
