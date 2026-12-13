export const profilePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function whatsappProfiles(env = process.env) {
    const configured = env.LADYBIRD_DOT_WHATSAPP_PROFILES;
    const value =
        configured === undefined
            ? { personal: Number(env.LADYBIRD_DOT_SELF_PDF_NOT_BEFORE ?? 0) }
            : JSON.parse(configured);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("LADYBIRD_DOT_WHATSAPP_PROFILES must map profile IDs to PDF activation timestamps");
    }
    const profiles = new Map(Object.entries(value));
    for (const [id, since] of profiles) {
        if (!profilePattern.test(id) || !Number.isSafeInteger(since) || since < 0) {
            throw new Error("Invalid WhatsApp profile ID or PDF activation timestamp");
        }
    }
    return profiles;
}

export function profileEventParts(profile) {
    // Preserve Personal deduplication IDs and links from older installations.
    return profile === "personal" ? [] : [profile];
}
