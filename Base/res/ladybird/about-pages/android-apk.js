/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { BinaryReader, readChunk, requireFormat, stringPool } from "./android-binary.js";
import { AndroidResources } from "./android-resources.js";

export const MAX_APK_SIZE = 32 * 1024 * 1024;
const MAX_MANIFEST_SIZE = 512 * 1024;
const MAX_DEX_SIZE = 8 * 1024 * 1024;
const MAX_RESOURCE_TABLE_SIZE = 8 * 1024 * 1024;
const MAX_COMPILED_XML_SIZE = 1024 * 1024;
const MAX_COMPILED_XML_TOTAL = 8 * 1024 * 1024;
const MAIN_ACTION = "android.intent.action.MAIN";
const LAUNCHER_CATEGORY = "android.intent.category.LAUNCHER";
const ANDROID_NAMESPACE = "http://schemas.android.com/apk/res/android";
const NO_STRING = 0xffffffff;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function zipEnd(reader) {
    const earliest = Math.max(0, reader.bytes.length - 22 - 0xffff);
    for (let offset = reader.bytes.length - 22; offset >= earliest; --offset) {
        if (reader.u32(offset) === 0x06054b50 && offset + 22 + reader.u16(offset + 20) === reader.bytes.length)
            return offset;
    }
    throw new Error("The selected file is missing an APK ZIP directory.");
}

function readZip(bytes) {
    const reader = new BinaryReader(bytes, "APK ZIP archive");
    const end = zipEnd(reader);
    const count = reader.u16(end + 10);
    const centralOffset = reader.u32(end + 16);
    const centralLength = reader.u32(end + 12);
    requireFormat(
        reader.u16(end + 4) === 0 &&
            reader.u16(end + 6) === 0 &&
            reader.u16(end + 8) === count &&
            count <= 4096 &&
            centralOffset + centralLength === end,
        "Unsupported APK ZIP directory."
    );

    const central = reader.chunk(centralOffset, centralLength);
    const entries = new Map();
    let offset = 0;
    for (let i = 0; i < count; ++i) {
        const entry = central.chunk(offset, 46);
        requireFormat(entry.u32(0) === 0x02014b50 && entry.u16(34) === 0, "Invalid APK ZIP entry.");
        const nameLength = entry.u16(28);
        const name = utf8.decode(central.slice(offset + 46, nameLength));
        offset += 46 + nameLength + entry.u16(30) + entry.u16(32);
        requireFormat(!entries.has(name), "The APK has duplicate ZIP entries.");
        entries.set(name, {
            flags: entry.u16(8),
            method: entry.u16(10),
            crc: entry.u32(16),
            compressedSize: entry.u32(20),
            uncompressedSize: entry.u32(24),
            localOffset: entry.u32(42),
        });
    }
    requireFormat(offset === centralLength, "Invalid APK ZIP directory length.");
    return { reader: reader.chunk(0, centralOffset), entries };
}

const crc32Table = Uint32Array.from({ length: 256 }, (_, byte) => {
    let crc = byte;
    for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    return crc;
});

function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; ++i) crc = (crc >>> 8) ^ crc32Table[(crc ^ bytes[i]) & 0xff];
    return (crc ^ 0xffffffff) >>> 0;
}

async function inflate(compressed, expectedLength) {
    // Bound both the parser's output and the size passed to the browser inflater per transform.
    let offset = 0;
    const source = new ReadableStream({
        pull(controller) {
            if (offset === compressed.length) {
                controller.close();
                return;
            }
            const end = Math.min(offset + 1024, compressed.length);
            controller.enqueue(compressed.subarray(offset, end));
            offset = end;
        },
    });
    const stream = source.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const output = new Uint8Array(expectedLength);
    let written = 0;

    try {
        for (;;) {
            const { value, done } = await stream.read();
            if (done) break;
            if (written + value.length > output.length) {
                await stream.cancel();
                throw new Error("An APK entry expanded beyond its declared size.");
            }
            output.set(value, written);
            written += value.length;
        }
    } finally {
        stream.releaseLock();
    }
    requireFormat(written === output.length, "An APK entry has the wrong uncompressed size.");
    return output;
}

async function extract({ reader, entries }, name, sizeLimit) {
    const entry = entries.get(name);
    requireFormat(entry !== undefined, "The APK is missing " + name + ".");
    requireFormat(
        (entry.flags & 0x41) === 0 && (entry.method === 0 || entry.method === 8),
        "Unsupported ZIP compression or encryption in " + name + "."
    );
    requireFormat(
        entry.uncompressedSize > 0 && entry.uncompressedSize <= sizeLimit,
        "The APK entry exceeds the size limit for " + name + "."
    );

    const local = entry.localOffset;
    requireFormat(
        reader.u32(local) === 0x04034b50 &&
            reader.u16(local + 6) === entry.flags &&
            reader.u16(local + 8) === entry.method,
        "The APK entry disagrees with its ZIP directory."
    );
    const nameLength = reader.u16(local + 26);
    requireFormat(
        utf8.decode(reader.slice(local + 30, nameLength)) === name,
        "The APK entry has the wrong ZIP filename."
    );
    const start = local + 30 + nameLength + reader.u16(local + 28);
    const compressed = reader.slice(start, entry.compressedSize);
    const data = entry.method === 0 ? compressed : await inflate(compressed, entry.uncompressedSize);
    requireFormat(
        data.length === entry.uncompressedSize && crc32(data) === entry.crc,
        "APK data integrity check failed for " + name + "."
    );
    return data;
}

function parseManifest(bytes) {
    const root = new BinaryReader(bytes, "Android manifest");
    const xml = readChunk(root, 0);
    requireFormat(xml.type === 3 && xml.size === bytes.length, "AndroidManifest.xml must use Android binary XML.");
    const data = xml.data;
    const stack = [];
    const launcherActivities = new Map();
    let text;
    let packageName;
    let sawManifest = false;
    let applicationName = null;
    let applicationTheme = 0;
    let applicationLabel = null;

    for (let offset = xml.headerSize; offset < xml.size; ) {
        const chunk = readChunk(data, offset);
        offset += chunk.size;
        if (chunk.type === 1) {
            requireFormat(!text, "Duplicate Android XML string pool.");
            text = stringPool(chunk);
            continue;
        }

        if (chunk.type !== 0x0102 && chunk.type !== 0x0103) continue;
        requireFormat(text && chunk.headerSize >= 16, "Invalid Android XML element.");
        const node = chunk.data;
        const start = chunk.headerSize;
        const name = text(node.u32(start + 4));
        const namespace = text(node.u32(start));
        if (chunk.type === 0x0103) {
            const element = stack.pop();
            requireFormat(
                element?.name === name && element.namespace === namespace,
                "Mismatched Android XML elements."
            );
            if (element.filter && element.filter.main && element.filter.launcher && stack.at(-1)?.activity)
                launcherActivities.set(stack.at(-1).activity, stack.at(-1));
            continue;
        }

        const attributeStart = node.u16(start + 8);
        const attributeSize = node.u16(start + 10);
        const attributeCount = node.u16(start + 12);
        requireFormat(
            attributeStart >= 20 && attributeSize >= 20 && attributeCount <= 256 && stack.length < 32,
            "Invalid Android XML attribute list."
        );
        node.check(start + attributeStart, attributeCount * attributeSize);

        function attribute(key, attributeNamespace, types = null) {
            for (let i = 0; i < attributeCount; ++i) {
                const field = start + attributeStart + i * attributeSize;
                if (text(node.u32(field)) !== attributeNamespace || text(node.u32(field + 4)) !== key) continue;
                if (types === "label") {
                    const type = node.u8(field + 15);
                    const data = node.u32(field + 16);
                    if (type === 1) return { type, data };
                    if (type === 3) return { type, text: text(data) };
                    return null;
                }
                if (types) {
                    const type = node.u8(field + 15);
                    requireFormat(types.includes(type), "Invalid compiled Android manifest attribute: " + key + ".");
                    return node.u32(field + 16);
                }
                const raw = node.u32(field + 8);
                if (raw !== NO_STRING) return text(raw);
                if (node.u8(field + 15) === 3) return text(node.u32(field + 16));
            }
            return null;
        }

        const element = { name, namespace };
        const parent = stack.at(-1);
        if (stack.length === 0) {
            requireFormat(!sawManifest && name === "manifest" && namespace === null, "Missing Android manifest root.");
            sawManifest = true;
            packageName = attribute("package", null);
        }
        if (namespace === null && parent?.namespace === null) {
            if (name === "application" && stack.length === 1 && parent.name === "manifest") {
                applicationName = attribute("name", ANDROID_NAMESPACE);
                applicationTheme = attribute("theme", ANDROID_NAMESPACE, [1]) ?? 0;
                applicationLabel = attribute("label", ANDROID_NAMESPACE, "label");
            }
            if (name === "activity" && stack.length === 2 && parent.name === "application") {
                element.activity = attribute("name", ANDROID_NAMESPACE);
                element.configChanges = attribute("configChanges", ANDROID_NAMESPACE, [0x10, 0x11]) ?? 0;
                element.theme = attribute("theme", ANDROID_NAMESPACE, [1]);
                element.label = attribute("label", ANDROID_NAMESPACE, "label");
                element.parentActivity = attribute("parentActivityName", ANDROID_NAMESPACE);
                element.metadata = new Map();
            }
            if (name === "meta-data" && parent.activity) {
                const key = attribute("name", ANDROID_NAMESPACE);
                if (key) {
                    requireFormat(parent.metadata.size < 256, "Too many Android activity metadata entries.");
                    for (let i = 0; i < attributeCount; ++i) {
                        const field = start + attributeStart + i * attributeSize;
                        if (text(node.u32(field)) !== ANDROID_NAMESPACE) continue;
                        const fieldName = text(node.u32(field + 4));
                        if (fieldName !== "value" && fieldName !== "resource") continue;
                        const type = node.u8(field + 15);
                        const data = node.u32(field + 16);
                        if (type === 3) parent.metadata.set(key, text(data));
                        else if (type === 1 || (type >= 0x10 && type <= 0x12)) parent.metadata.set(key, data | 0);
                    }
                }
            }
            if (name === "intent-filter" && parent.activity) element.filter = { main: false, launcher: false };
            if (parent.filter && name === "action" && attribute("name", ANDROID_NAMESPACE) === MAIN_ACTION)
                parent.filter.main = true;
            if (parent.filter && name === "category" && attribute("name", ANDROID_NAMESPACE) === LAUNCHER_CATEGORY)
                parent.filter.launcher = true;
        }
        stack.push(element);
    }

    const packagePattern = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;
    requireFormat(
        stack.length === 0 && typeof packageName === "string" && packagePattern.test(packageName),
        "The APK has an invalid Android package name."
    );
    const candidates = [...launcherActivities.keys()];
    requireFormat(candidates.length === 1, "This runtime requires exactly one launcher activity.");
    function descriptor(name) {
        if (name.startsWith(".")) name = packageName + name;
        else if (!name.includes(".")) name = packageName + "." + name;
        requireFormat(
            /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(name),
            "The APK has an invalid Android component name."
        );
        return "L" + name.replaceAll(".", "/") + ";";
    }
    const activity = launcherActivities.get(candidates[0]);
    return {
        packageName,
        activity: descriptor(candidates[0]),
        activityConfigChanges: activity.configChanges,
        applicationTheme,
        activityTheme: activity.theme ?? applicationTheme,
        activityLabel: activity.label ?? applicationLabel,
        parentActivityName:
            activity.parentActivity === null
                ? null
                : descriptor(activity.parentActivity).slice(1, -1).replaceAll("/", "."),
        activityMetadata: activity.metadata,
        application: applicationName === null ? null : descriptor(applicationName),
    };
}

export async function readApk(buffer) {
    requireFormat(buffer.byteLength <= MAX_APK_SIZE, "Choose an APK no larger than 32 MiB.");
    const zip = readZip(new Uint8Array(buffer));
    for (const name of zip.entries.keys()) {
        requireFormat(!/^classes\d+\.dex$/.test(name), "APKs with multiple DEX files are unsupported.");
        requireFormat(!/^lib\/.*\.so$/.test(name), "APKs containing native Android libraries are unsupported.");
    }
    const manifest = parseManifest(await extract(zip, "AndroidManifest.xml", MAX_MANIFEST_SIZE));
    const resources = new AndroidResources(
        zip.entries.has("resources.arsc") ? await extract(zip, "resources.arsc", MAX_RESOURCE_TABLE_SIZE) : null
    );
    const resourceFiles = new Map();
    let xmlBytes = 0;
    for (const [name, entry] of zip.entries) {
        if (!name.startsWith("res/") || !name.endsWith(".xml")) continue;
        xmlBytes += entry.uncompressedSize;
        requireFormat(xmlBytes <= MAX_COMPILED_XML_TOTAL, "The APK exceeds the compiled Android XML limit.");
        resourceFiles.set(name, await extract(zip, name, MAX_COMPILED_XML_SIZE));
    }
    return { ...manifest, resources, resourceFiles, dex: await extract(zip, "classes.dex", MAX_DEX_SIZE) };
}
