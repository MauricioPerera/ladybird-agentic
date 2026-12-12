import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { profilePattern } from "./dot-whatsapp-profiles.mjs";

const artifactId = z.string().regex(/^[a-f0-9]{48}$/);
const filename = z
    .string()
    .min(1)
    .max(180)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const schema = z.strictObject({
    version: z.literal(1),
    artifactId,
    owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
    topic: z.string().min(1).max(64),
    containerId: z.string().regex(profilePattern),
    chatId: z.string().regex(/^chat_[a-f0-9]{36}$/),
    channelId: z.string().regex(/^[a-f0-9]{64}$/),
    generation: z.string().regex(/^[a-f0-9]{32}$/),
    eventId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/),
    timestamp: z.number().int().min(0).max(9_999_999_999),
    expiresAt: z.number().int().positive(),
    files: z
        .array(
            z.strictObject({
                name: filename,
                bytes: z
                    .number()
                    .int()
                    .positive()
                    .max(32 * 1024 * 1024),
                sha256: z.string().regex(/^[a-f0-9]{64}$/),
            })
        )
        .min(1)
        .max(2),
});

export async function writePublishedAttachmentManifest(root, value) {
    const manifest = schema.parse(value);
    if (new Set(manifest.files.map(file => file.name)).size !== manifest.files.length)
        throw new Error("Archivos duplicados en manifest.");
    const folder = join(await realpath(root), manifest.artifactId);
    if (!(await lstat(folder)).isDirectory() || (await realpath(folder)) !== folder)
        throw new Error("Directorio de artefacto inválido.");
    const temporary = join(folder, ".manifest-" + randomBytes(16).toString("hex"));
    let output;
    try {
        output = await open(temporary, "wx", 0o600);
        await output.writeFile(JSON.stringify(manifest));
        await output.sync();
        await output.close();
        output = undefined;
        await rename(temporary, join(folder, ".manifest.json"));
    } finally {
        await output?.close();
        await unlink(temporary).catch(() => {});
    }
}

// Called only over the existing private service socket. It never returns file
// contents and does not accept a caller-controlled filesystem path.
export async function readPublishedAttachmentManifest(owner, id, name, root = "/run/ladybird-auto-attachments") {
    if (!artifactId.safeParse(id).success || !filename.safeParse(name).success) return null;
    try {
        const folder = join(await realpath(root), id);
        const folderStat = await lstat(folder);
        if (!folderStat.isDirectory() || folderStat.isSymbolicLink() || (await realpath(folder)) !== folder)
            return null;
        if ((await lstat(join(folder, ".manifest.json"))).isSymbolicLink()) return null;
        const manifestFile = await open(join(folder, ".manifest.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
        let manifest;
        try {
            const info = await manifestFile.stat();
            if (!info.isFile() || info.size > 8192) return null;
            manifest = schema.parse(JSON.parse(await manifestFile.readFile("utf8")));
        } finally {
            await manifestFile.close();
        }
        if (manifest.owner !== owner || manifest.artifactId !== id || manifest.expiresAt <= Date.now()) return null;
        const file = manifest.files.find(file => file.name === name);
        if (!file) return null;
        if ((await lstat(join(folder, name))).isSymbolicLink()) return null;
        const resource = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const info = await resource.stat();
            if (!info.isFile() || info.size !== file.bytes) return null;
        } finally {
            await resource.close();
        }
        return manifest;
    } catch {
        return null;
    }
}

export function publishedAttachmentEnvelope(manifest) {
    return {
        source: "whatsapp",
        tipo: "whatsapp_attachment",
        containerId: manifest.containerId,
        chat_id: manifest.chatId,
    };
}
