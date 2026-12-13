/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { BinaryReader, requireFormat } from "./android-binary.js";

const MAX_IDS = 65536;
const MAX_CLASS_MEMBERS = 1024;
const NO_INDEX = 0xffffffff;

class DexCursor {
    constructor(reader, offset) {
        this.reader = reader;
        this.offset = offset;
    }

    byte() {
        return this.reader.u8(this.offset++);
    }

    uleb128() {
        let value = 0;
        for (let shift = 0; shift <= 28; shift += 7) {
            const byte = this.byte();
            requireFormat(shift < 28 || byte < 16, "Invalid DEX ULEB128 integer.");
            value += (byte & 0x7f) * 2 ** shift;
            if (byte < 0x80) return value;
        }
        throw new Error("Invalid DEX ULEB128 integer.");
    }

    sleb128() {
        let value = 0;
        for (let shift = 0; shift <= 28; shift += 7) {
            const byte = this.byte();
            value |= (byte & 0x7f) << shift;
            if (byte < 0x80) {
                requireFormat(shift < 28 || byte < 8 || byte >= 0x78, "Invalid DEX SLEB128 integer.");
                return shift >= 28 || !(byte & 0x40) ? value : value | (-1 << (shift + 7));
            }
        }
        throw new Error("Invalid DEX SLEB128 integer.");
    }

    encodedScalar(type, stringAt) {
        const header = this.byte();
        const tag = header & 0x1f;
        const argument = header >> 5;
        if (tag === 0x1e && argument === 0 && isReferenceType(type)) return null;
        if (tag === 0x1f && argument <= 1 && type === "Z") return argument;

        if ((tag === 0x06 && type === "J") || (tag === 0x11 && type === "D")) {
            let value = 0n;
            for (let i = 0; i <= argument; ++i) value |= BigInt(this.byte()) << BigInt(8 * i);
            if (tag === 0x11) return BigInt.asIntN(64, value << BigInt(8 * (7 - argument)));
            return BigInt.asIntN(8 * (argument + 1), value);
        }

        if (tag === 0x10 && type === "F" && argument <= 3) {
            let bits = 0;
            for (let i = 0; i <= argument; ++i) bits |= this.byte() << (8 * (3 - argument + i));
            return bits;
        }

        const typeForTag = { 0x00: "B", 0x02: "S", 0x03: "C", 0x04: "I", 0x17: "Ljava/lang/String;" };
        const maxArgument = { 0x00: 0, 0x02: 1, 0x03: 1, 0x04: 3, 0x17: 3 };
        requireFormat(
            typeForTag[tag] === type && argument <= maxArgument[tag],
            "Unsupported DEX static field constant."
        );
        let value = 0;
        for (let i = 0; i <= argument; ++i) value += this.byte() * 2 ** (8 * i);
        if (tag === 0x17) return stringAt(value);
        if (tag === 0x03) return value;
        const shift = (3 - argument) * 8;
        return (value << shift) >> shift;
    }

    mutf8(remainingUnits) {
        const length = this.uleb128();
        requireFormat(length <= 4096 && length + 1 <= remainingUnits, "DEX strings exceed the supported limits.");
        let text = "";
        const continuation = () => {
            const byte = this.byte();
            requireFormat((byte & 0xc0) === 0x80, "Invalid DEX string continuation.");
            return byte & 0x3f;
        };
        for (let i = 0; i < length; ++i) {
            const first = this.byte();
            let unit;
            if (first > 0 && first < 0x80) {
                unit = first;
            } else if ((first & 0xe0) === 0xc0) {
                unit = ((first & 0x1f) << 6) | continuation();
                requireFormat(unit === 0 || unit >= 0x80, "Invalid DEX string encoding.");
            } else if ((first & 0xf0) === 0xe0) {
                unit = ((first & 0x0f) << 12) | (continuation() << 6) | continuation();
                requireFormat(unit >= 0x800, "Invalid DEX string encoding.");
            } else {
                throw new Error("Invalid DEX string encoding.");
            }
            text += String.fromCharCode(unit);
        }
        requireFormat(this.byte() === 0, "A DEX string is missing its terminator.");
        return text;
    }
}

export class DexFile {
    constructor(bytes) {
        this.reader = new BinaryReader(bytes, "DEX file");
        const header = this.reader;
        const magic = String.fromCharCode(...header.slice(0, 8));
        requireFormat(/^dex\n0(?:35|37|38|39|40)\0$/.test(magic), "Unsupported DEX version.");
        requireFormat(
            header.u32(32) === bytes.length && header.u32(36) === 112 && header.u32(40) === 0x12345678,
            "Invalid DEX header."
        );
        this.dataSize = header.u32(104);
        this.dataOffset = header.u32(108);
        requireFormat(
            this.dataOffset >= 112 && this.dataOffset % 4 === 0 && this.dataSize > 0,
            "Invalid DEX data section."
        );
        this.data = header.chunk(this.dataOffset, this.dataSize);
        this.stringIds = this.table(56, 4);
        this.typeIds = this.table(64, 4);
        this.protoIds = this.table(72, 12);
        this.fieldIds = this.table(80, 8);
        this.methodIds = this.table(88, 8);
        this.classDefs = this.table(96, 32);
        this.strings = new Map();
        this.remainingStringUnits = 256 * 1024;
        this.classEntries = null;
        this.classes = new Map();
        this.methodRefs = new Map();
        this.fieldRefs = new Map();
        this.enclosures = new Map();
    }

    table(headerOffset, width) {
        const count = this.reader.u32(headerOffset);
        const offset = this.reader.u32(headerOffset + 4);
        if (count === 0) {
            requireFormat(offset === 0, "Invalid empty DEX table.");
            return { count, width, data: this.reader.chunk(0, 0) };
        }
        requireFormat(count <= MAX_IDS && offset >= 112 && offset % 4 === 0, "Invalid DEX table.");
        return { count, width, data: this.reader.chunk(offset, count * width) };
    }

    item({ data, count, width }, index) {
        requireFormat(Number.isInteger(index) && index >= 0 && index < count, "Invalid DEX table index.");
        return data.chunk(index * width, width);
    }

    dataIndex(offset, alignment = 1) {
        requireFormat(
            offset >= this.dataOffset && offset < this.dataOffset + this.dataSize && offset % alignment === 0,
            "Invalid DEX data offset."
        );
        return offset - this.dataOffset;
    }

    string(index) {
        const offset = this.item(this.stringIds, index).u32(0);
        if (!this.strings.has(offset)) {
            const text = new DexCursor(this.data, this.dataIndex(offset)).mutf8(this.remainingStringUnits);
            this.remainingStringUnits -= text.length + 1;
            this.strings.set(offset, text);
        }
        return this.strings.get(offset);
    }

    type(index) {
        return this.string(this.item(this.typeIds, index).u32(0));
    }

    prototype(index) {
        const item = this.item(this.protoIds, index);
        const returnType = this.type(item.u32(4));
        return { params: this.typeList(item.u32(8)), returnType };
    }

    typeList(offset) {
        if (offset === 0) return [];
        const list = this.dataIndex(offset, 4);
        const count = this.data.u32(list);
        requireFormat(count <= 32, "A DEX type list exceeds the supported size.");
        const types = [];
        for (let i = 0; i < count; ++i) types.push(this.type(this.data.u16(list + 4 + 2 * i)));
        return types;
    }

    method(index) {
        if (!this.methodRefs.has(index)) {
            const entry = this.item(this.methodIds, index);
            this.methodRefs.set(index, {
                owner: this.type(entry.u16(0)),
                ...this.prototype(entry.u16(2)),
                name: this.string(entry.u32(4)),
            });
        }
        return this.methodRefs.get(index);
    }

    field(index) {
        if (!this.fieldRefs.has(index)) {
            const entry = this.item(this.fieldIds, index);
            this.fieldRefs.set(index, {
                owner: this.type(entry.u16(0)),
                type: this.type(entry.u16(2)),
                name: this.string(entry.u32(4)),
            });
        }
        return this.fieldRefs.get(index);
    }

    classDefinition(descriptor) {
        if (!this.classEntries) {
            this.classEntries = new Map();
            for (let i = 0; i < this.classDefs.count; ++i) {
                const entry = this.item(this.classDefs, i);
                const type = this.type(entry.u32(0));
                requireFormat(!this.classEntries.has(type), "Duplicate DEX class.");
                this.classEntries.set(type, i);
            }
        }
        if (this.classes.has(descriptor)) return this.classes.get(descriptor);
        const index = this.classEntries.get(descriptor);
        if (index === undefined) return null;

        const entry = this.item(this.classDefs, index);
        const superIndex = entry.u32(8);
        const classData = entry.u32(24);
        const definition = {
            descriptor,
            parent: superIndex === NO_INDEX ? null : this.type(superIndex),
            accessFlags: entry.u32(4),
            interfaces: this.typeList(entry.u32(12)),
            staticFields: new Map(),
            instanceFields: new Map(),
            encodedValues: entry.u32(28),
            annotations: entry.u32(20),
            methods: new Map(),
        };
        if (classData !== 0) {
            const data = new DexCursor(this.data, this.dataIndex(classData));
            const staticCount = data.uleb128();
            const instanceCount = data.uleb128();
            const directCount = data.uleb128();
            const virtualCount = data.uleb128();
            requireFormat(
                staticCount + instanceCount + directCount + virtualCount <= MAX_CLASS_MEMBERS,
                "DEX class has too many members."
            );

            definition.staticFields = this.readFields(data, descriptor, staticCount, true);
            definition.instanceFields = this.readFields(data, descriptor, instanceCount, false);
            for (const count of [directCount, virtualCount]) {
                let methodIndex = 0;
                for (let i = 0; i < count; ++i) {
                    methodIndex += data.uleb128();
                    const accessFlags = data.uleb128();
                    const codeOffset = data.uleb128();
                    const method = this.method(methodIndex);
                    requireFormat(method.owner === descriptor, "Invalid DEX method declaration.");
                    const signature = signatureOf(method);
                    requireFormat(!definition.methods.has(signature), "Duplicate DEX method.");
                    definition.methods.set(signature, { ...method, accessFlags, codeOffset });
                }
            }
        }
        this.classes.set(descriptor, definition);
        return definition;
    }

    runtimeAnnotation(owner, type, field = null) {
        const directory = this.classDefinition(owner)?.annotations;
        if (!directory) return null;
        const table = this.dataIndex(directory, 16);
        let set = this.data.u32(table);
        if (field) {
            const count = this.data.u32(table + 4);
            requireFormat(count <= MAX_CLASS_MEMBERS, "Too many DEX field annotations.");
            this.data.check(table + 16, count * 8);
            for (let index = 0; index < count; ++index) {
                const entry = table + 16 + 8 * index;
                if (this.data.u32(entry) === field.index) {
                    set = this.data.u32(entry + 4);
                    break;
                }
                set = 0;
            }
            if (!count) set = 0;
        }
        if (!set) return null;
        const start = this.dataIndex(set, 4);
        const count = this.data.u32(start);
        requireFormat(count <= 4096, "Too many DEX annotations.");
        this.data.check(start + 4, count * 4);
        const declaration = this.classDefinition(type);
        for (let index = 0; index < count; ++index) {
            const address = this.data.u32(start + 4 + 4 * index);
            const cursor = new DexCursor(this.data, this.dataIndex(address));
            if (cursor.byte() !== 1 || this.type(cursor.uleb128()) !== type) continue;
            const elements = cursor.uleb128();
            requireFormat(elements <= 256 && declaration, "Invalid DEX runtime annotation.");
            const attributes = new Map();
            for (let i = 0; i < elements; ++i) {
                const name = this.string(cursor.uleb128());
                const method = [...declaration.methods.values()].find(
                    method => method.name === name && !method.params.length
                );
                requireFormat(method, "Unknown DEX annotation element.");
                let value;
                if (method.returnType.startsWith("[")) {
                    requireFormat(cursor.byte() === 0x1c, "Invalid DEX annotation array.");
                    const items = cursor.uleb128();
                    requireFormat(items <= 256, "Too many DEX annotation values.");
                    value = Array.from({ length: items }, () =>
                        cursor.encodedScalar(method.returnType.slice(1), index => this.string(index))
                    );
                } else if (method.returnType === "Ljava/lang/Class;") {
                    const header = cursor.byte();
                    requireFormat(
                        (header & 31) === 0x18 && header >>> 5 <= 3,
                        "Invalid DEX annotation class reference."
                    );
                    let typeIndex = 0;
                    for (let byte = 0; byte <= header >>> 5; ++byte) typeIndex += cursor.byte() * 2 ** (8 * byte);
                    value = this.type(typeIndex);
                } else {
                    value = cursor.encodedScalar(method.returnType, index => this.string(index));
                }
                attributes.set(signatureOf(method), { type: method.returnType, value });
            }
            return attributes;
        }
        return null;
    }

    enclosure(descriptor) {
        if (this.enclosures.has(descriptor)) return this.enclosures.get(descriptor);
        const metadata = { name: undefined, parent: null, local: false };
        const directory = this.classDefinition(descriptor)?.annotations;
        const annotations = directory ? this.data.u32(this.dataIndex(directory, 4)) : 0;
        if (annotations) {
            const start = this.dataIndex(annotations, 4);
            const count = this.data.u32(start);
            requireFormat(count <= 4096, "Too many DEX class annotations.");
            for (let i = 0; i < count; ++i) {
                const address = this.data.u32(start + 4 + 4 * i);
                const cursor = new DexCursor(this.data, this.dataIndex(address));
                cursor.byte(); // visibility
                const type = this.type(cursor.uleb128());
                if (type === "Ldalvik/annotation/InnerClass;") {
                    const size = cursor.uleb128();
                    requireFormat(size <= 2, "Invalid DEX inner class annotation.");
                    for (let element = 0; element < size; ++element) {
                        const name = this.string(cursor.uleb128());
                        if (name === "name")
                            metadata.name = cursor.encodedScalar("Ljava/lang/String;", index => this.string(index));
                        else {
                            requireFormat(name === "accessFlags", "Invalid DEX inner class attribute.");
                            cursor.encodedScalar("I");
                        }
                    }
                } else if (
                    type === "Ldalvik/annotation/EnclosingClass;" ||
                    type === "Ldalvik/annotation/EnclosingMethod;"
                ) {
                    requireFormat(
                        cursor.uleb128() === 1 && this.string(cursor.uleb128()) === "value",
                        "Invalid DEX enclosure attribute."
                    );
                    const header = cursor.byte();
                    const method = type === "Ldalvik/annotation/EnclosingMethod;";
                    requireFormat(
                        (header & 0x1f) === (method ? 0x1a : 0x18) && header >>> 5 < 4,
                        "Invalid DEX enclosure reference."
                    );
                    let index = 0;
                    for (let i = 0; i <= header >>> 5; ++i) index += cursor.byte() * 2 ** (8 * i);
                    metadata.parent = method ? this.method(index).owner : this.type(index);
                    metadata.local = method;
                }
            }
        }
        this.enclosures.set(descriptor, metadata);
        return metadata;
    }

    readFields(cursor, descriptor, count, isStatic) {
        const fields = new Map();
        let index = 0;
        for (let i = 0; i < count; ++i) {
            index += cursor.uleb128();
            const accessFlags = cursor.uleb128();
            const field = this.field(index);
            requireFormat(
                field.owner === descriptor &&
                    Boolean(accessFlags & 8) === isStatic &&
                    !fields.has(field.name + ":" + field.type),
                "Invalid DEX field declaration."
            );
            fields.set(field.name + ":" + field.type, { ...field, index, accessFlags });
        }
        return fields;
    }

    staticValues({ staticFields, encodedValues }) {
        const values = new Map();
        for (const field of staticFields.values())
            values.set(
                field.index,
                isReferenceType(field.type) ? null : field.type === "J" || field.type === "D" ? 0n : 0
            );
        if (encodedValues === 0) return values;
        const cursor = new DexCursor(this.data, this.dataIndex(encodedValues));
        let remaining = cursor.uleb128();
        requireFormat(remaining <= staticFields.size, "Invalid DEX static field values.");
        for (const field of staticFields.values()) {
            if (remaining === 0) break;
            values.set(
                field.index,
                cursor.encodedScalar(field.type, stringIndex => this.string(stringIndex))
            );
            --remaining;
        }
        return values;
    }

    code(method) {
        requireFormat(
            (method.accessFlags & 0x500) === 0 && method.codeOffset !== 0,
            "Unsupported DEX method flags for " + method.owner + "." + signatureOf(method) + "."
        );
        const offset = this.dataIndex(method.codeOffset, 4);
        const registers = this.data.u16(offset);
        const inputs = this.data.u16(offset + 2);
        const units = this.data.u32(offset + 12);
        const tries = this.data.u16(offset + 6);
        requireFormat(
            registers >= inputs && registers <= 256 && units <= 8192 && tries <= 512,
            "Unsupported DEX code size in " + method.owner + "." + signatureOf(method) + "."
        );
        const code = this.data.chunk(offset + 16, units * 2);
        const tryRegions = tries === 0 ? [] : this.tryRegions(offset + 16 + (units + (units % 2)) * 2, tries, units);
        return { registers, inputs, code, tryRegions };
    }

    tryRegions(offset, count, codeUnits) {
        const table = this.data.chunk(offset, count * 8);
        const handlerOffset = offset + count * 8;
        const cursor = new DexCursor(this.data, handlerOffset);
        const handlerCount = cursor.uleb128();
        requireFormat(handlerCount <= 512, "Too many DEX exception handlers.");
        const handlersByOffset = new Map();
        for (let i = 0; i < handlerCount; ++i) {
            const start = cursor.offset - handlerOffset;
            const size = cursor.sleb128();
            requireFormat(Math.abs(size) <= 32, "Too many catch clauses in a DEX exception handler.");
            const handlers = [];
            for (let j = 0; j < Math.abs(size); ++j)
                handlers.push({ type: this.type(cursor.uleb128()), address: cursor.uleb128() });
            if (size <= 0) handlers.push({ type: null, address: cursor.uleb128() });
            requireFormat(
                handlers.every(handler => handler.address < codeUnits),
                "Invalid DEX exception handler address."
            );
            handlersByOffset.set(start, handlers);
        }
        const regions = [];
        let previousEnd = 0;
        for (let i = 0; i < count; ++i) {
            const address = table.u32(i * 8);
            const end = address + table.u16(i * 8 + 4);
            const handlers = handlersByOffset.get(table.u16(i * 8 + 6));
            requireFormat(
                address >= previousEnd && end > address && end <= codeUnits && handlers,
                "Invalid DEX try region."
            );
            regions.push({ address, end, handlers });
            previousEnd = end;
        }
        return regions;
    }
}

export function isReferenceType(type) {
    return type.startsWith("L") || type.startsWith("[");
}

export function signatureOf({ name, params, returnType }) {
    return name + "(" + params.join("") + ")" + returnType;
}
