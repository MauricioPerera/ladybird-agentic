/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

export function requireFormat(condition, message) {
    if (!condition) throw new Error(message);
}

export class BinaryReader {
    constructor(bytes, format) {
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.format = format;
    }

    check(offset, length) {
        requireFormat(
            Number.isSafeInteger(offset) &&
                Number.isSafeInteger(length) &&
                offset >= 0 &&
                length >= 0 &&
                offset + length <= this.bytes.length,
            "Truncated or invalid " + this.format + "."
        );
    }

    u8(offset) {
        this.check(offset, 1);
        return this.view.getUint8(offset);
    }

    u16(offset) {
        this.check(offset, 2);
        return this.view.getUint16(offset, true);
    }

    u32(offset) {
        this.check(offset, 4);
        return this.view.getUint32(offset, true);
    }

    slice(offset, length) {
        this.check(offset, length);
        return this.bytes.subarray(offset, offset + length);
    }

    chunk(offset, length) {
        return new BinaryReader(this.slice(offset, length), this.format);
    }
}

const NO_STRING = 0xffffffff;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const utf16 = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });

export function readChunk(reader, offset) {
    const type = reader.u16(offset);
    const headerSize = reader.u16(offset + 2);
    const size = reader.u32(offset + 4);
    requireFormat(headerSize >= 8 && size >= headerSize, "Invalid Android binary resource chunk.");
    return { type, headerSize, size, data: reader.chunk(offset, size) };
}

export function stringPool(chunk, limits = { count: 8192, units: 4096 }) {
    const { data, headerSize, size } = chunk;
    requireFormat(headerSize >= 28, "Invalid Android resource string pool.");
    const count = data.u32(8);
    const useUtf8 = (data.u32(16) & 0x100) !== 0;
    const stringsStart = data.u32(20);
    const stylesStart = data.u32(24);
    const stringsEnd = stylesStart || size;
    requireFormat(
        count <= limits.count && headerSize + 4 * count <= stringsStart && stringsStart <= stringsEnd,
        "Invalid Android resource string bounds."
    );
    const strings = data.chunk(stringsStart, stringsEnd - stringsStart);
    const cache = new Map();

    function readLength(offset) {
        if (useUtf8) {
            const first = strings.u8(offset);
            return first < 0x80 ? [first, offset + 1] : [((first & 0x7f) << 8) | strings.u8(offset + 1), offset + 2];
        }
        const first = strings.u16(offset);
        return first < 0x8000
            ? [first, offset + 2]
            : [(first & 0x7fff) * 0x10000 + strings.u16(offset + 2), offset + 4];
    }

    return index => {
        if (index === NO_STRING) return null;
        requireFormat(index < count, "An Android resource string index is invalid.");
        if (cache.has(index)) return cache.get(index);
        const offset = data.u32(headerSize + 4 * index);
        const [units, afterLength] = readLength(offset);
        const [length, start] = useUtf8 ? readLength(afterLength) : [units * 2, afterLength];
        requireFormat(units <= limits.units && length <= 4 * limits.units, "An Android resource string is too long.");
        const encoded = strings.slice(start, length);
        const terminator = useUtf8 ? strings.u8(start + length) : strings.u16(start + length);
        const text = (useUtf8 ? utf8 : utf16).decode(encoded);
        requireFormat(terminator === 0 && text.length === units, "Invalid Android resource string encoding.");
        cache.set(index, text);
        return text;
    };
}
