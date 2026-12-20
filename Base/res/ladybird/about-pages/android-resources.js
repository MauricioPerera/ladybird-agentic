/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { BinaryReader, readChunk, requireFormat, stringPool } from "./android-binary.js";

export const ANDROID_SDK = 21;
export const ResourceType = Object.freeze({
    null: 0,
    reference: 1,
    attribute: 2,
    string: 3,
    float: 4,
    dimension: 5,
    fraction: 6,
    integer: 0x10,
    hex: 0x11,
    boolean: 0x12,
});

const platformColors = new Map([
    [0x0106000b, 0xffffffff], // android.R.color.white
    [0x0106000c, 0xff000000], // android.R.color.black
    [0x0106000d, 0x00000000], // android.R.color.transparent
]);

export function readResourceValue(data, offset) {
    requireFormat(data.u16(offset) === 8 && data.u8(offset + 2) === 0, "Invalid Android resource value.");
    return { type: data.u8(offset + 3), data: data.u32(offset + 4) };
}

const modeledConfigBytes = new Set([12, 24, 25, 29, 30, 31, 32, 33, 34, 35]);

function readConfiguration(data, headerSize) {
    const size = data.u32(20);
    requireFormat(size >= 4 && size <= headerSize - 20, "Invalid Android resource configuration.");
    const config = data.chunk(20, size);
    const byte = offset => (offset < size ? config.u8(offset) : 0);
    const word = offset => (offset + 2 <= size ? config.u16(offset) : 0);
    const uiMode = byte(29);
    // Locales, input devices, densities and the remaining configuration qualifiers are
    // not matched by this viewport model. Keep their entries separate from defaults.
    const unmodeled = config.bytes
        .subarray(4)
        .some((value, index) => value !== 0 && !modeledConfigBytes.has(index + 4));
    return {
        unmodeled: unmodeled || (uiMode & ~0x30) !== 0,
        orientation: byte(12),
        sdk: word(24),
        night: uiMode & 0x30,
        smallestWidth: word(30),
        width: word(32),
        height: word(34),
    };
}

function matches(config, device) {
    return (
        !config.unmodeled &&
        config.sdk <= ANDROID_SDK &&
        (!config.orientation || config.orientation === device.orientation) &&
        (!config.night || config.night === device.night) &&
        config.smallestWidth <= device.smallestWidth &&
        config.width <= device.width &&
        config.height <= device.height
    );
}

function isBetter(candidate, current) {
    for (const qualifier of ["smallestWidth", "width", "height", "orientation", "night", "sdk"]) {
        if (candidate[qualifier] !== current[qualifier]) return candidate[qualifier] > current[qualifier];
    }
    return false;
}

function entryOffset(chunk, index) {
    const { data, count, indexes, sparse, compactOffsets } = chunk;
    if (sparse) {
        let low = 0;
        let high = count;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (data.u16(indexes + 4 * mid) < index) low = mid + 1;
            else high = mid;
        }
        return low < count && data.u16(indexes + 4 * low) === index ? 4 * data.u16(indexes + 4 * low + 2) : null;
    }
    if (index >= count) return null;
    if (compactOffsets) {
        const offset = data.u16(indexes + 2 * index);
        return offset === 0xffff ? null : 4 * offset;
    }
    const offset = data.u32(indexes + 4 * index);
    return offset === 0xffffffff ? null : offset;
}

export class AndroidResources {
    constructor(bytes) {
        this.types = new Map();
        this.text = null;
        if (bytes === null) return;

        const table = readChunk(new BinaryReader(bytes, "Android resource table"), 0);
        requireFormat(
            table.type === 2 && table.headerSize >= 12 && table.size === bytes.length,
            "Invalid Android resource table."
        );
        const count = table.data.u32(8);
        requireFormat(count <= 16, "Too many Android resource packages.");
        let packageCount = 0;
        for (let offset = table.headerSize; offset < table.size; ) {
            const chunk = readChunk(table.data, offset);
            offset += chunk.size;
            if (chunk.type === 1) {
                requireFormat(!this.text, "Duplicate Android resource string pool.");
                this.text = stringPool(chunk, { count: 65536, units: 16384 });
            }
            if (chunk.type === 0x0200) {
                requireFormat(++packageCount <= count, "Invalid Android resource package count.");
                this.readPackage(chunk);
            }
        }
        requireFormat(this.text && packageCount === count, "Incomplete Android resource table.");
    }

    readPackage({ data, headerSize, size }) {
        requireFormat(headerSize >= 284, "Invalid Android resource package header.");
        const packageId = data.u32(8);
        const typeIdOffset = headerSize >= 288 ? data.u32(284) : 0;
        requireFormat(
            packageId > 0 && packageId <= 255 && typeIdOffset <= 254,
            "Invalid Android resource identifiers."
        );
        for (let offset = headerSize; offset < size; ) {
            const chunk = readChunk(data, offset);
            offset += chunk.size;
            if (chunk.type === 0x0201) this.readType(chunk, packageId, typeIdOffset);
        }
    }

    readType({ data, headerSize, size }, packageId, typeIdOffset) {
        requireFormat(headerSize >= 24, "Invalid Android resource type header.");
        const id = data.u8(8);
        const flags = data.u8(9);
        const count = data.u32(12);
        const entries = data.u32(16);
        const sparse = (flags & 1) !== 0;
        const compactOffsets = !sparse && (flags & 2) !== 0;
        requireFormat(
            id > 0 &&
                id + typeIdOffset <= 255 &&
                !(flags & ~3) &&
                count <= 65536 &&
                entries >= headerSize + count * (compactOffsets ? 2 : 4) &&
                entries <= size,
            "Invalid Android resource entry offsets."
        );
        const typeKey = packageId * 256 + id + typeIdOffset;
        if (!this.types.has(typeKey)) this.types.set(typeKey, []);
        const variants = this.types.get(typeKey);
        requireFormat(variants.length < 1024, "Too many Android resource configurations for a type.");
        variants.push({
            data,
            count,
            indexes: headerSize,
            entries,
            sparse,
            compactOffsets,
            configuration: readConfiguration(data, headerSize),
        });
    }

    entry(id, device) {
        const variants = this.types.get(id >>> 16);
        let best = null;
        let bestOffset;
        for (const chunk of variants ?? []) {
            if (!matches(chunk.configuration, device) || (best && !isBetter(chunk.configuration, best.configuration)))
                continue;
            const offset = entryOffset(chunk, id & 0xffff);
            if (offset !== null) {
                best = chunk;
                bestOffset = offset;
            }
        }
        if (!best) {
            const color = platformColors.get(id);
            return color === undefined ? null : { type: 0x1c, data: color };
        }
        const offset = best.entries + bestOffset;
        const { data } = best;
        data.check(offset, 8);
        const flags = data.u16(offset + 2);
        if (flags & 8) {
            requireFormat(!(flags & 1), "A compact Android resource cannot be a map.");
            return { type: flags >>> 8, data: data.u32(offset + 4) };
        }
        const size = data.u16(offset);
        requireFormat(size >= 8, "Invalid Android resource entry header.");
        if (!(flags & 1)) return readResourceValue(data, offset + size);
        requireFormat(size >= 16, "Invalid Android resource map header.");
        const count = data.u32(offset + 12);
        requireFormat(count <= 4096, "Too many entries in an Android resource map.");
        data.check(offset + size, 12 * count);
        const values = new Map();
        for (let i = 0; i < count; ++i) {
            const field = offset + size + 12 * i;
            values.set(data.u32(field), readResourceValue(data, field + 4));
        }
        return { parent: data.u32(offset + 8), values };
    }

    style(id, device, into = new Map()) {
        const seen = new Set();
        const chain = [];
        while (id) {
            requireFormat(seen.size < 64 && !seen.has(id), "Circular or too deeply nested Android resource style.");
            seen.add(id);
            const entry = this.entry(id, device);
            if (!entry && id >>> 24 === 1) break; // Framework resources are supplied separately from the guest APK.
            requireFormat(entry?.values, "Missing Android resource style 0x" + id.toString(16) + ".");
            chain.push(entry.values);
            id = entry.parent;
        }
        for (const values of chain.reverse()) {
            for (const [attribute, value] of values) into.set(attribute, value);
        }
        return into;
    }

    resolve(value, device, theme) {
        const seen = new Set();
        let resourceId = 0;
        while (value && (value.type === ResourceType.reference || value.type === ResourceType.attribute)) {
            if (value.data === 0) return null;
            const key = value.type + ":" + value.data;
            requireFormat(
                seen.size < 64 && !seen.has(key),
                "Circular or too deeply nested Android resource reference."
            );
            seen.add(key);
            if (value.type === ResourceType.attribute) {
                value = theme.get(value.data);
                continue;
            }
            resourceId = value.data;
            const entry = this.entry(resourceId, device);
            if (!entry || entry.values) break;
            value = entry;
        }
        return value?.type === ResourceType.null || !value ? null : { ...value, resourceId };
    }
}

export class AndroidXml {
    constructor(bytes) {
        const xml = readChunk(new BinaryReader(bytes, "Android binary XML"), 0);
        requireFormat(xml.type === 3 && xml.size === bytes.length, "Invalid Android binary XML root.");
        let text;
        let resourceMap;
        const stack = [];
        this.events = [{ type: 0, depth: 0 }];
        this.positions = new Map();
        for (let offset = xml.headerSize; offset < xml.size; ) {
            const chunk = readChunk(xml.data, offset);
            offset += chunk.size;
            if (chunk.type === 1) {
                requireFormat(!text, "Duplicate Android XML string pool.");
                text = stringPool(chunk);
            } else if (chunk.type === 0x0180) {
                requireFormat(
                    !resourceMap && (chunk.size - chunk.headerSize) % 4 === 0,
                    "Invalid Android XML resource map."
                );
                resourceMap = chunk.data.chunk(chunk.headerSize, chunk.size - chunk.headerSize);
            } else if (chunk.type >= 0x0102 && chunk.type <= 0x0104) {
                requireFormat(
                    text && chunk.headerSize >= 16 && this.events.length < 8192,
                    "Invalid Android XML node bounds."
                );
                this.readEvent(chunk, text, resourceMap, stack);
            }
        }
        requireFormat(this.root && stack.length === 0, "Incomplete Android binary XML document.");
        this.events.push({ type: 1, depth: 0 });
    }

    readEvent({ type, data, headerSize }, text, resourceMap, stack) {
        const line = data.u32(8);
        if (type === 0x0104) {
            requireFormat(stack.length > 0, "Android XML text is outside the root.");
            this.events.push({ type: 4, text: text(data.u32(headerSize)), depth: stack.length, line });
            return;
        }
        const namespace = text(data.u32(headerSize));
        const name = text(data.u32(headerSize + 4));
        requireFormat(name, "Android XML element is missing a name.");
        if (type === 0x0103) {
            const element = stack.pop();
            requireFormat(
                element?.name === name && element.namespace === namespace,
                "Mismatched Android XML elements."
            );
            this.events.push({ type: 3, element, depth: stack.length + 1, line });
            return;
        }

        const start = data.u16(headerSize + 8);
        const size = data.u16(headerSize + 10);
        const count = data.u16(headerSize + 12);
        const styleIndex = data.u16(headerSize + 18);
        requireFormat(
            start >= 20 && size >= 20 && count <= 256 && styleIndex <= count && stack.length < 32,
            "Invalid Android XML attribute bounds."
        );
        data.check(headerSize + start, count * size);
        const attributes = [];
        for (let index = 0; index < count; ++index) {
            const field = headerSize + start + index * size;
            const nameIndex = data.u32(field + 4);
            const value = readResourceValue(data, field + 12);
            if (value.type === ResourceType.string) value.text = text(value.data);
            const raw = text(data.u32(field + 8));
            attributes.push({
                namespace: text(data.u32(field)),
                name: text(nameIndex),
                id: resourceMap && nameIndex * 4 < resourceMap.bytes.length ? resourceMap.u32(nameIndex * 4) : 0,
                value,
                raw,
            });
        }
        const element = { name, namespace, attributes, style: attributes[styleIndex - 1]?.value, children: [] };
        if (stack.length) {
            stack.at(-1).children.push(element);
        } else {
            requireFormat(!this.root, "Android XML contains multiple roots.");
            this.root = element;
        }
        stack.push(element);
        this.positions.set(element, this.events.length);
        this.events.push({ type: 2, element, depth: stack.length, line });
    }
}
