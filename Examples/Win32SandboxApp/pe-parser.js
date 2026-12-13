// Zero-dependency PE / NE / PNG inspector & SHA-256 helper for offline App Mode and Node tests.

function toUint8Array(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError("Expected Uint8Array, ArrayBuffer, or typed array view");
}

function formatMachine(machine) {
    switch (machine) {
        case 0x014c:
            return "x86 (i386)";
        case 0x8664:
            return "x64 (AMD64)";
        case 0xaa64:
            return "ARM64";
        default:
            return `0x${machine.toString(16).padStart(4, "0")}`;
    }
}

function formatSubsystem(subsystem) {
    switch (subsystem) {
        case 1:
            return "Native";
        case 2:
            return "Windows GUI";
        case 3:
            return "Windows CUI";
        default:
            return String(subsystem);
    }
}

export function computeEntropy(input) {
    const bytes = toUint8Array(input);
    if (bytes.byteLength === 0) return 0;
    const counts = new Uint32Array(256);
    for (let i = 0; i < bytes.byteLength; i++) {
        counts[bytes[i]]++;
    }
    let entropy = 0;
    const len = bytes.byteLength;
    for (let i = 0; i < 256; i++) {
        if (counts[i] === 0) continue;
        const p = counts[i] / len;
        entropy -= p * Math.log2(p);
    }
    return Math.round(entropy * 1000) / 1000;
}

export function parsePeOrNe(input) {
    const bytes = toUint8Array(input);
    const byteLength = bytes.byteLength;
    if (byteLength < 64 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
        return {
            valid: false,
            format: "unknown",
            byte_length: byteLength,
            sections: [],
            warnings: ["Missing MZ DOS header"],
        };
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eLfanew = view.getUint32(0x3c, true);
    if (eLfanew + 2 > byteLength) {
        return {
            valid: false,
            format: "unknown",
            byte_length: byteLength,
            e_lfanew: eLfanew,
            sections: [],
            warnings: ["Invalid e_lfanew offset outside file bounds"],
        };
    }

    // Win16 New Executable ('NE')
    if (bytes[eLfanew] === 0x4e && bytes[eLfanew + 1] === 0x45) {
        return {
            valid: true,
            format: "NE-16bit",
            byte_length: byteLength,
            e_lfanew: eLfanew,
            architecture: "x86-16 (Win16)",
            subsystem: "Windows 16-bit",
            sections: [],
            warnings: [],
        };
    }

    // PE32 / PE32+ ('PE\0\0')
    if (
        eLfanew + 24 > byteLength ||
        bytes[eLfanew] !== 0x50 ||
        bytes[eLfanew + 1] !== 0x45 ||
        bytes[eLfanew + 2] !== 0x00 ||
        bytes[eLfanew + 3] !== 0x00
    ) {
        return {
            valid: false,
            format: "unknown",
            byte_length: byteLength,
            e_lfanew: eLfanew,
            sections: [],
            warnings: ["Missing PE\\0\\0 or NE signature at e_lfanew"],
        };
    }

    const coffOffset = eLfanew + 4;
    const machine = view.getUint16(coffOffset, true);
    const numberOfSections = view.getUint16(coffOffset + 2, true);
    const rawTimestamp = view.getUint32(coffOffset + 4, true);
    const sizeOfOptionalHeader = view.getUint16(coffOffset + 16, true);
    const characteristicsVal = view.getUint16(coffOffset + 18, true);

    let format = "PE";
    let entryPointRva = null;
    let subsystem = "Unknown";
    const warnings = [];

    const optOffset = coffOffset + 20;
    if (sizeOfOptionalHeader >= 24 && optOffset + sizeOfOptionalHeader <= byteLength) {
        const optMagic = view.getUint16(optOffset, true);
        if (optMagic === 0x10b) format = "PE32";
        else if (optMagic === 0x20b) format = "PE32+";
        else format = `PE(0x${optMagic.toString(16)})`;

        entryPointRva = `0x${view
            .getUint32(optOffset + 16, true)
            .toString(16)
            .padStart(8, "0")}`;
        if (sizeOfOptionalHeader >= 70) {
            subsystem = formatSubsystem(view.getUint16(optOffset + 68, true));
        }
    } else if (sizeOfOptionalHeader > 0) {
        warnings.push("Optional header truncated or outside file bounds");
    }

    const sections = [];
    const secTableOffset = optOffset + sizeOfOptionalHeader;
    const cappedSections = Math.min(numberOfSections, 64);

    if (numberOfSections === 0) {
        warnings.push("PE reports 0 sections");
    }

    for (let i = 0; i < cappedSections; i++) {
        const secOff = secTableOffset + i * 40;
        if (secOff + 40 > byteLength) {
            warnings.push("Section table truncated before declared numberOfSections");
            break;
        }

        let name = "";
        for (let j = 0; j < 8; j++) {
            const ch = bytes[secOff + j];
            if (ch === 0) break;
            if (ch >= 0x20 && ch <= 0x7e) name += String.fromCharCode(ch);
        }
        name = name || `.sec${i}`;

        const virtualSize = view.getUint32(secOff + 8, true);
        const virtualAddress = view.getUint32(secOff + 12, true);
        const rawSize = view.getUint32(secOff + 16, true);
        const rawPointer = view.getUint32(secOff + 20, true);
        const secChar = view.getUint32(secOff + 36, true);
        const rwx = (secChar & 0xe0000000) >>> 0 === 0xe0000000;

        let entropy = 0;
        if (rawSize > 0 && rawPointer < byteLength) {
            const end = Math.min(byteLength, rawPointer + rawSize);
            entropy = computeEntropy(bytes.subarray(rawPointer, end));
        }

        if (rwx) {
            warnings.push(`Section ${name} is RWX (writable + executable)`);
        }
        if (entropy >= 7.2) {
            warnings.push(`Section ${name} has high entropy (${entropy}) — possibly packed/encrypted`);
        }

        sections.push({
            name,
            virtual_size: virtualSize,
            virtual_address: `0x${virtualAddress.toString(16).padStart(8, "0")}`,
            raw_size: rawSize,
            raw_pointer: `0x${rawPointer.toString(16).padStart(8, "0")}`,
            characteristics: `0x${secChar.toString(16).padStart(8, "0")}`,
            rwx,
            entropy,
        });
    }

    return {
        valid: true,
        format,
        byte_length: byteLength,
        e_lfanew: eLfanew,
        architecture: formatMachine(machine),
        machine: `0x${machine.toString(16).padStart(4, "0")}`,
        numberOfSections,
        timeDateStamp: new Date(rawTimestamp * 1000).toISOString(),
        sizeOfOptionalHeader,
        characteristics: `0x${characteristicsVal.toString(16).padStart(4, "0")}`,
        entryPointRva,
        subsystem,
        sections,
        warnings,
    };
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function parsePngHeader(input) {
    const bytes = toUint8Array(input);
    const byteLength = bytes.byteLength;
    if (byteLength < 26) {
        return { valid: false, byte_length: byteLength, width: 0, height: 0, bit_depth: 0, color_type: 0 };
    }
    for (let i = 0; i < PNG_MAGIC.length; i++) {
        if (bytes[i] !== PNG_MAGIC[i]) {
            return { valid: false, byte_length: byteLength, width: 0, height: 0, bit_depth: 0, color_type: 0 };
        }
    }
    if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
        return { valid: false, byte_length: byteLength, width: 0, height: 0, bit_depth: 0, color_type: 0 };
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
        valid: true,
        byte_length: byteLength,
        width: view.getUint32(16, false),
        height: view.getUint32(20, false),
        bit_depth: bytes[24],
        color_type: bytes[25],
    };
}

export async function sha256Hex(input) {
    const bytes = toUint8Array(input);
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
        throw new Error("WebCrypto crypto.subtle.digest is unavailable");
    }
    const digest = await subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
