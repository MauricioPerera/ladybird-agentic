import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { computeEntropy, parsePeOrNe, parsePngHeader, sha256Hex } from "../pe-parser.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..", "..");

function buildSyntheticPe({ rwx = false } = {}) {
    const buf = Buffer.alloc(512, 0);
    // DOS MZ header
    buf[0] = 0x4d;
    buf[1] = 0x5a;
    buf.writeUInt32LE(0x80, 0x3c); // e_lfanew = 0x80

    // PE\0\0 signature
    buf[0x80] = 0x50;
    buf[0x81] = 0x45;
    buf[0x82] = 0x00;
    buf[0x83] = 0x00;

    // COFF header (0x84)
    const coff = 0x84;
    buf.writeUInt16LE(0x014c, coff); // i386
    buf.writeUInt16LE(1, coff + 2); // 1 section
    buf.writeUInt32LE(1_700_000_000, coff + 4);
    buf.writeUInt16LE(224, coff + 16); // SizeOfOptionalHeader
    buf.writeUInt16LE(0x0102, coff + 18);

    // Optional header (0x98)
    const opt = coff + 20;
    buf.writeUInt16LE(0x10b, opt); // PE32
    buf.writeUInt32LE(0x1000, opt + 16); // AddressOfEntryPoint
    buf.writeUInt16LE(2, opt + 68); // Windows GUI

    // Section 0 header (0x98 + 224 = 0x178)
    const sec = opt + 224;
    buf.write(".text", sec, "ascii");
    buf.writeUInt32LE(0x40, sec + 8); // VirtualSize
    buf.writeUInt32LE(0x1000, sec + 12); // VirtualAddress
    buf.writeUInt32LE(0x40, sec + 16); // SizeOfRawData
    buf.writeUInt32LE(0x1b0, sec + 20); // PointerToRawData
    buf.writeUInt32LE(rwx ? 0xe0000020 : 0x60000020, sec + 36);

    // Sample section bytes
    for (let i = 0; i < 0x40; i++) {
        buf[0x1b0 + i] = (i * 17) & 0xff;
    }
    return buf;
}

function buildSyntheticNe() {
    const buf = Buffer.alloc(256, 0);
    buf[0] = 0x4d;
    buf[1] = 0x5a;
    buf.writeUInt32LE(0x40, 0x3c);
    buf[0x40] = 0x4e; // N
    buf[0x41] = 0x45; // E
    return buf;
}

function buildSyntheticPng(width, height) {
    const buf = Buffer.alloc(32, 0);
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    sig.forEach((b, i) => {
        buf[i] = b;
    });
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    buf[24] = 8; // bit depth
    buf[25] = 6; // RGBA
    return buf;
}

test("manifest enforces offline isolation, COI, storage, and WebMCP", () => {
    const manifestPath = path.join(APP_ROOT, "ladybird-app.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.id, "win32-sandbox-inspector");
    assert.equal(manifest.permissions.network, "offline");
    assert.equal(manifest.permissions.crossOriginIsolated, true);
    assert.equal(manifest.permissions.storage, true);
    assert.equal(manifest.mcp.enabled, true);
    assert.equal(manifest.mcp.allowWebMCP, true);
    assert.ok(fs.existsSync(path.join(APP_ROOT, manifest.entry)));
    assert.ok(fs.existsSync(path.join(APP_ROOT, manifest.icon)));
});

test("parsePeOrNe validates non-MZ, Win16 NE, PE32 RWX warnings, and real ski32.exe when present", () => {
    const bad = parsePeOrNe(Buffer.from("NOT_A_PE_BINARY"));
    assert.equal(bad.valid, false);
    assert.equal(bad.format, "unknown");

    const ne = parsePeOrNe(buildSyntheticNe());
    assert.equal(ne.valid, true);
    assert.equal(ne.format, "NE-16bit");
    assert.equal(ne.architecture, "x86-16 (Win16)");

    const peRwx = parsePeOrNe(buildSyntheticPe({ rwx: true }));
    assert.equal(peRwx.valid, true);
    assert.equal(peRwx.format, "PE32");
    assert.equal(peRwx.architecture, "x86 (i386)");
    assert.equal(peRwx.subsystem, "Windows GUI");
    assert.equal(peRwx.sections.length, 1);
    assert.equal(peRwx.sections[0].name, ".text");
    assert.equal(peRwx.sections[0].rwx, true);
    assert.ok(peRwx.sections[0].entropy > 0);
    assert.ok(peRwx.warnings.some(w => w.includes("RWX")));

    assert.equal(computeEntropy(new Uint8Array(64)), 0);

    const ski32Path = path.join(
        REPO_ROOT,
        "Tools",
        "Win32SandboxMCP",
        "vendor",
        "berrry-wine",
        "test",
        "binaries",
        "entertainment-pack",
        "ski32.exe"
    );
    if (fs.existsSync(ski32Path)) {
        const ski = parsePeOrNe(fs.readFileSync(ski32Path));
        assert.equal(ski.valid, true);
        assert.equal(ski.format, "PE32");
        assert.equal(ski.architecture, "x86 (i386)");
        assert.equal(ski.subsystem, "Windows GUI");
        assert.ok(ski.sections.length > 0);
    }
});

test("parsePngHeader and sha256Hex validate binary payloads accurately", async () => {
    const png = buildSyntheticPng(640, 480);
    const parsed = parsePngHeader(png);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.width, 640);
    assert.equal(parsed.height, 480);
    assert.equal(parsed.bit_depth, 8);
    assert.equal(parsed.color_type, 6);

    const corrupt = parsePngHeader(Buffer.from([1, 2, 3, 4]));
    assert.equal(corrupt.valid, false);

    const sample = Buffer.from("ladybird-win32-inspector");
    const expectedSha = crypto.createHash("sha256").update(sample).digest("hex");
    assert.equal(await sha256Hex(sample), expectedSha);
});

test("switching triage runs clears the previous PNG, even if its load is still pending", async t => {
    const makeElement = () => {
        const classes = new Set();
        return {
            children: [],
            style: {},
            classList: {
                add(name) {
                    classes.add(name);
                },
                remove(name) {
                    classes.delete(name);
                },
                contains(name) {
                    return classes.has(name);
                },
                toggle(name, force) {
                    if (force) classes.add(name);
                    else classes.delete(name);
                },
            },
            set innerHTML(value) {
                this.markup = value;
                this.children.length = 0;
            },
            appendChild(child) {
                this.children.push(child);
            },
            addEventListener(type, callback) {
                this[type] = callback;
            },
            removeAttribute(name) {
                delete this[name];
            },
        };
    };
    const elements = new Map();
    const getElementById = id => {
        if (!elements.has(id)) elements.set(id, makeElement());
        return elements.get(id);
    };
    const tools = new Map();
    let registrations = 0;
    const globals = {
        document: { getElementById, createElement: makeElement },
        navigator: {},
        window: Object.assign(new EventTarget(), {
            ladybirdApp: {
                artifacts: {
                    async readBytes(id) {
                        return buildSyntheticPng(Number(id), 480);
                    },
                },
            },
        }),
    };
    for (const [name, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { value, configurable: true });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, name, previous);
            else delete globalThis[name];
        });
    }

    const preview = getElementById("preview-img");
    const revocations = t.mock.method(URL, "revokeObjectURL");
    let notifyImageAssigned = callback => queueMicrotask(callback);
    let assignedUrl;
    Object.defineProperty(preview, "src", {
        get: () => assignedUrl,
        set(url) {
            assignedUrl = url;
            notifyImageAssigned(preview.onload);
        },
    });
    preview.removeAttribute = name => {
        assert.equal(name, "src");
        assignedUrl = undefined;
    };
    await import("../app.js");
    assert.equal(tools.size, 0);
    globals.navigator.modelContext = {
        registerTool(tool) {
            ++registrations;
            tools.set(tool.name, tool.execute);
        },
    };
    window.dispatchEvent(new Event("ladybird:webmcp-ready"));
    assert.ok(tools.has("record_win32_run"));
    window.dispatchEvent(new Event("ladybird:webmcp-ready"));
    assert.equal(registrations, tools.size);
    const record = tools.get("record_win32_run");
    const runs = getElementById("runs-list");
    const select = title => runs.children.find(button => button.markup.includes(`>${title}</span>`)).click();

    await record({ run_title: "Older clean run", screenshot_handle: { artifact_id: "320" } });
    await record({
        run_title: "Newer tainted run",
        screenshot_handle: { artifact_id: "640" },
        sensitive_tainted: true,
    });
    const newerUrl = preview.src;
    assert.ok(newerUrl);
    select("Newer tainted run");
    assert.equal(preview.src, newerUrl);
    assert.equal(preview.classList.contains("visible"), true);

    select("Older clean run");
    assert.equal(getElementById("badge-taint").textContent, "PROVENANCE: CLEAN");
    assert.equal(preview.src, undefined);
    assert.equal(preview.classList.contains("visible"), false);
    assert.match(getElementById("preview-meta").textContent, /320x480/);
    assert.ok(revocations.mock.calls.some(call => call.arguments[0] === newerUrl));

    const imageAssigned = new Promise(resolve => {
        notifyImageAssigned = resolve;
    });
    const recording = record({
        run_title: "Pending tainted run",
        screenshot_handle: { artifact_id: "800" },
        sensitive_tainted: true,
    });
    const finishLoading = await imageAssigned;
    select("Older clean run");
    await finishLoading();
    await recording;
    assert.equal(getElementById("badge-taint").textContent, "PROVENANCE: CLEAN");
    assert.equal(preview.src, undefined);
    assert.equal(preview.classList.contains("visible"), false);
    assert.match(getElementById("preview-meta").textContent, /320x480/);
});
