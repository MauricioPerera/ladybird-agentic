import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel, defaultCacheDir, fetchDistro, FsError, MemoryFs, nodeFs, openDisk } from "unkernel/node";
import { artifactSha256, openArtifactBus } from "../ArtifactBus/client.mjs";
import { beginArtifactRun, OutputLineage, snapshotOutputs } from "../ArtifactBus/lineage.mjs";

const ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const MIN_EXEC_TIMEOUT_MS = 100;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
const MAX_OUTPUT_BYTES_LIMIT = 1_048_576;
const MIN_OUTPUT_BYTES_LIMIT = 1024;
const DEFAULT_READ_MAX_BYTES = 524_288;
const MAX_READ_MAX_BYTES = 2_097_152;
const MAX_INLINE_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_OUT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_OUT_MAX_ENTRIES = 512;
const DEFAULT_OUT_MAX_FILES = 256;
const DEFAULT_OUT_INVENTORY_BYTES = 64 * 1024;

const SENSITIVE_INPUT_COMPONENTS = new Set([
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".azure",
    "appdata",
    "program files",
    "programdata",
]);

const MEMORY_FS_READ_METHODS = new Set([
    "access",
    "constructor",
    "exists",
    "getattr",
    "list",
    "lstat",
    "readFile",
    "readlink",
    "readdir",
    "realpath",
    "stat",
    "statfs",
    "toString",
    "valueOf",
]);
const MEMORY_FS_CREATE_RE =
    /^(?:appendFile|copy|cp|create|link|mkdir|mkdirp|mknod|open|symlink|touch|writeFile|writeLink)$/i;

function quotaError(message) {
    return new FsError("ENOSPC", message);
}

function requirePositiveInt(value, name) {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive safe integer`);
    }
    return value;
}

function statOrNull(memoryFs, fsPath) {
    try {
        return memoryFs.stat(fsPath) || null;
    } catch {
        return null;
    }
}

function inspectMemoryFs(memoryFs, limits, collectFiles = false, accounting) {
    const pendingDirs = ["/"];
    const files = [];
    const linkedInodes = accounting && new Set();
    let entries = 0;
    let bytes = 0;
    let inventoryBytes = 2; // JSON array brackets.

    function retainedSize(stat) {
        const size = Number(stat.size ?? 0);
        if (!accounting) return size;
        // MemoryFs keeps a file's backing buffer when its logical size shrinks.
        const highWater = Math.max(size, accounting.sizes.get(stat.ino) ?? 0);
        accounting.sizes.set(stat.ino, highWater);
        return highWater;
    }

    while (pendingDirs.length > 0) {
        const dir = pendingDirs.pop();
        let names;
        try {
            names = memoryFs.list(dir);
        } catch {
            continue;
        }

        for (const name of names) {
            if (name === "." || name === "..") continue;
            entries += 1;
            if (entries > limits.maxEntries) {
                throw quotaError(`/mnt/out entry limit exceeded (${limits.maxEntries})`);
            }

            const fullPath = dir === "/" ? `/${name}` : `${dir}/${name}`;
            const st = statOrNull(memoryFs, fullPath);
            if (!st) continue;
            if (st.type === "dir") {
                pendingDirs.push(fullPath);
                continue;
            }
            if (st.type !== "file") continue;

            const size = Number(st.size ?? 0);
            linkedInodes?.add(st.ino);
            bytes += retainedSize(st);
            if (!Number.isSafeInteger(bytes) || bytes > limits.maxBytes) {
                throw quotaError(`/mnt/out byte limit exceeded (${limits.maxBytes})`);
            }
            if (!collectFiles) continue;
            if (files.length >= limits.maxFiles) {
                throw new Error(`Output file inventory exceeds ${limits.maxFiles} files`);
            }

            const record = { path: fullPath.slice(1), size };
            inventoryBytes += Buffer.byteLength(JSON.stringify(record), "utf8") + (files.length > 0 ? 1 : 0);
            if (inventoryBytes > limits.maxInventoryBytes) {
                throw new Error(`Output file inventory exceeds ${limits.maxInventoryBytes} serialized bytes`);
            }
            files.push(record);
        }
    }

    if (accounting) {
        // Unlinked files still occupy memory while a guest descriptor is open.
        for (const [ino, { file }] of accounting.openFiles) {
            if (linkedInodes.has(ino)) continue;
            entries += 1;
            bytes += retainedSize(file.getattr());
        }
        for (const ino of accounting.sizes.keys()) {
            if (!linkedInodes.has(ino) && !accounting.openFiles.has(ino)) accounting.sizes.delete(ino);
        }
        if (entries > limits.maxEntries) throw quotaError(`/mnt/out entry limit exceeded (${limits.maxEntries})`);
        if (!Number.isSafeInteger(bytes) || bytes > limits.maxBytes)
            throw quotaError(`/mnt/out byte limit exceeded (${limits.maxBytes})`);
    }

    return { bytes, entries, files };
}

function estimateValueBytes(value, seen = new Set()) {
    if (typeof value === "string") return Buffer.byteLength(value, "utf8");
    if (ArrayBuffer.isView(value)) return value.byteLength;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (!value || typeof value !== "object" || seen.has(value)) return 0;
    seen.add(value);
    let bytes = 0;
    for (const nested of Object.values(value)) {
        bytes += estimateValueBytes(nested, seen);
    }
    return bytes;
}

function numericAllocationHint(methodName, args) {
    if (!/(?:alloc|setattr|truncate|write)/i.test(methodName)) return 0;
    let largest = 0;
    const visit = (value, key = "") => {
        if (Number.isSafeInteger(value) && value > largest && /^(?:length|offset|size)$/i.test(key)) {
            largest = value;
            return;
        }
        if (!value || typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
        for (const [nestedKey, nested] of Object.entries(value)) visit(nested, nestedKey);
    };
    for (const value of args) visit(value);

    // Path-first write/truncate APIs commonly carry offsets or target sizes as
    // positional numbers rather than named object properties.
    if (/(?:alloc|truncate|write)/i.test(methodName)) {
        for (const value of args.slice(1)) {
            if (Number.isSafeInteger(value) && value > largest) largest = value;
        }
    }
    return largest;
}

function estimateMutationBytes(methodName, args, memoryFs, usage) {
    if (methodName === "rename" || methodName === "move") return 0;
    // MemoryFs path-first methods carry file content in the remaining arguments.
    // Object-form requests are counted in full so nested byte buffers are reserved.
    const payload = typeof args[0] === "string" ? args.slice(1) : args;
    let bytes = payload.reduce((total, value) => total + estimateValueBytes(value), 0);
    bytes += numericAllocationHint(methodName, args);

    // A backend-level copy can duplicate retained content without receiving its
    // bytes as an argument, so reserve the source (or the whole bounded tree for
    // a directory) before delegating.
    if (/^(?:copy|cp)$/i.test(methodName) && typeof args[0] === "string") {
        const source = statOrNull(memoryFs, args[0]);
        if (source?.type === "file") bytes += Number(source.size ?? 0);
        if (source?.type === "dir") bytes += usage.bytes;
    }
    return bytes;
}

function destinationPath(methodName, args) {
    if (/^(?:copy|cp|link|rename)$/i.test(methodName)) {
        return typeof args[1] === "string" ? args[1] : null;
    }
    if (typeof args[0] === "string") return args[0];
    if (args[0] && typeof args[0] === "object" && typeof args[0].path === "string") return args[0].path;
    return null;
}

function missingPathEntries(memoryFs, fsPath) {
    if (!fsPath) return 1;
    const absolutePath = fsPath.startsWith("/") ? fsPath : `/${fsPath}`;
    const segments = absolutePath.split("/").filter(Boolean);
    let current = "";
    let missing = 0;
    for (const segment of segments) {
        current += `/${segment}`;
        if (!statOrNull(memoryFs, current)) missing += 1;
    }
    return missing;
}

function createBoundedMemoryFs(limits) {
    const memoryFs = new MemoryFs();
    const accounting = { sizes: new Map(), openFiles: new Map() };
    const inspect = () => inspectMemoryFs(memoryFs, limits, false, accounting);
    let pendingBytes = 0;
    let pendingEntries = 0;

    function withQuota(usage, bytes, entries, operation) {
        if (bytes > limits.maxBytes - usage.bytes - pendingBytes) {
            throw quotaError(`/mnt/out byte limit exceeded (${limits.maxBytes})`);
        }
        if (entries > limits.maxEntries - usage.entries - pendingEntries) {
            throw quotaError(`/mnt/out entry limit exceeded (${limits.maxEntries})`);
        }
        pendingBytes += bytes;
        pendingEntries += entries;
        const settle = () => {
            pendingBytes -= bytes;
            pendingEntries -= entries;
            inspect();
        };
        let result;
        try {
            result = operation();
        } catch (error) {
            settle();
            throw error;
        }
        if (result && typeof result.then === "function") return Promise.resolve(result).finally(settle);
        settle();
        return result;
    }

    function bytesForSize(stat, size) {
        if (!Number.isSafeInteger(size) || size < 0) throw new FsError("EINVAL", "Invalid output file size");
        const retained = stat ? Math.max(stat.size, accounting.sizes.get(stat.ino) ?? 0) : 0;
        return Math.max(0, size - retained);
    }

    function wrapOpenFile(file) {
        const { ino } = file.getattr();
        let entry = accounting.openFiles.get(ino);
        if (!entry) {
            entry = { file, count: 0 };
            accounting.openFiles.set(ino, entry);
        }
        entry.count += 1;
        const requireOpen = () => {
            if (!file) throw new FsError("EBADF");
            return file;
        };
        return {
            read: (offset, length) => requireOpen().read(offset, length),
            getattr: () => requireOpen().getattr(),
            write(offset, data) {
                if (!Number.isSafeInteger(offset) || offset < 0)
                    throw new FsError("EINVAL", "Invalid output file offset");
                const handle = requireOpen();
                const usage = inspect();
                return withQuota(usage, bytesForSize(handle.getattr(), offset + data.byteLength), 0, () =>
                    handle.write(offset, data)
                );
            },
            setattr(attributes) {
                const handle = requireOpen();
                const usage = inspect();
                const bytes = attributes.size === undefined ? 0 : bytesForSize(handle.getattr(), attributes.size);
                return withQuota(usage, bytes, 0, () => handle.setattr(attributes));
            },
            close() {
                if (!file) return;
                file = null;
                if (--entry.count === 0) {
                    entry.file = null;
                    accounting.openFiles.delete(ino);
                }
            },
        };
    }

    return new Proxy(memoryFs, {
        get(target, property) {
            const member = Reflect.get(target, property, target);
            if (typeof member !== "function" || typeof property !== "string" || MEMORY_FS_READ_METHODS.has(property)) {
                return typeof member === "function" ? member.bind(target) : member;
            }

            return (...args) => {
                const usage = inspect();
                const reservedBytes =
                    property === "setattr" && args[1]?.size !== undefined
                        ? bytesForSize(statOrNull(target, args[0]), args[1].size)
                        : estimateMutationBytes(property, args, target, usage);
                let reservedEntries = MEMORY_FS_CREATE_RE.test(property)
                    ? missingPathEntries(target, destinationPath(property, args))
                    : 0;
                if (/^(?:copy|cp)$/i.test(property) && statOrNull(target, args[0])?.type === "dir") {
                    reservedEntries += usage.entries;
                }
                return withQuota(usage, reservedBytes, reservedEntries, () => {
                    const result = Reflect.apply(member, target, args);
                    return property === "open" || property === "create" ? wrapOpenFile(result) : result;
                });
            };
        },
    });
}

function clampInt(value, fallback, min, max) {
    if (value === undefined || value === null) return fallback;
    if (!Number.isInteger(value)) {
        throw new Error(`Expected integer in [${min}, ${max}], got ${typeof value}`);
    }
    return Math.max(min, Math.min(max, value));
}

function sanitizeRelativePath(relPath) {
    if (typeof relPath !== "string" || !relPath.trim()) {
        throw new Error("Path must be a non-empty relative string");
    }
    const normalized = relPath.replace(/\\/g, "/").trim();
    if (normalized.startsWith("/") || normalized.includes("\0")) {
        throw new Error("Absolute or NUL-containing paths are not allowed");
    }
    const segments = normalized.split("/").filter(s => s.length > 0 && s !== ".");
    if (segments.length === 0 || segments.some(s => s === "..")) {
        throw new Error("Path traversal ('..') or empty path is not allowed");
    }
    return segments.join("/");
}

function extensionForArtifact(mimeType, kind) {
    const baseMime = String(mimeType || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
    if (baseMime === "image/png" || kind === "screenshot") return ".png";
    if (baseMime === "image/jpeg") return ".jpg";
    if (baseMime === "image/webp") return ".webp";
    if (baseMime === "image/svg+xml") return ".svg";
    if (baseMime === "text/markdown" || kind === "markdown") return ".md";
    if (baseMime === "application/json" || kind === "webmcp_tool") return ".json";
    if (baseMime === "text/csv") return ".csv";
    if (baseMime === "application/zip") return ".zip";
    if (baseMime === "application/pdf") return ".pdf";
    if (baseMime === "application/gzip") return ".gz";
    if (baseMime === "application/x-tar") return ".tar";
    if (baseMime === "application/xml" || baseMime === "text/xml") return ".xml";
    if (baseMime === "text/html") return ".html";
    if (baseMime === "text/plain" || kind === "text") return ".txt";
    return ".bin";
}

function mimeTypeForOutputPath(relPath) {
    const lower = String(relPath || "").toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
    if (lower.endsWith(".svg")) return "image/svg+xml";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
    if (lower.endsWith(".json")) return "application/json";
    if (lower.endsWith(".csv")) return "text/csv; charset=utf-8";
    if (lower.endsWith(".pdf")) return "application/pdf";
    if (lower.endsWith(".txt") || lower.endsWith(".log")) return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

function sanitizeLabelFilename(rawLabel, fallbackId, ext) {
    const base = path.posix.basename(String(rawLabel || "").replace(/\\/g, "/")).trim();
    let cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
    if (!cleaned || cleaned === "." || cleaned === "..") {
        cleaned = `${fallbackId}${ext}`;
    }
    if (!cleaned.includes(".") && ext && ext !== ".bin") {
        cleaned = `${cleaned}${ext}`;
    }
    if (cleaned.length > 96) {
        const parsedExt = path.posix.extname(cleaned);
        const stem = cleaned.slice(0, Math.max(1, 96 - parsedExt.length));
        cleaned = `${stem}${parsedExt}`;
    }
    return cleaned;
}

function truncateUtf8OrBytes(bytes, maxBytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (arr.byteLength <= maxBytes) {
        return {
            text: Buffer.from(arr).toString("utf8"),
            truncated: false,
        };
    }
    // Slice safely at UTF-8 byte budget without failing on split multi-byte tail
    const sliced = arr.subarray(0, maxBytes);
    return {
        text: Buffer.from(sliced).toString("utf8"),
        truncated: true,
    };
}

export function pathContainsPath(parentPath, candidatePath) {
    const relative = path.relative(parentPath, candidatePath);
    return (
        relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
}

export function isSensitiveInputPath(inputPath) {
    const raw = String(inputPath);
    if (raw.includes("\0")) return true;
    const segments = raw
        .replace(/\\/g, "/")
        .split("/")
        .filter(segment => segment && segment !== ".");
    const lowerSegments = segments.map(segment => segment.toLowerCase());
    if (segments.some(segment => segment === ".." || segment.startsWith("."))) return true;
    if (lowerSegments.some(segment => SENSITIVE_INPUT_COMPONENTS.has(segment))) return true;
    return lowerSegments.some((segment, index) => segment === "ladybird" && lowerSegments[index + 1] === "profiles");
}

export function validateInputDir(rawDir) {
    if (!rawDir || !String(rawDir).trim()) return null;
    const resolved = fs.realpathSync(String(rawDir).trim());
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) {
        throw new Error(`UNKERNEL_INPUT_DIR '${resolved}' is not a directory`);
    }
    const parsedRoot = path.parse(resolved).root;
    if (resolved.toLowerCase() === parsedRoot.toLowerCase()) {
        throw new Error(`UNKERNEL_INPUT_DIR cannot be a filesystem root (${resolved})`);
    }
    const homeDir = fs.realpathSync(os.homedir());
    if (pathContainsPath(resolved, homeDir)) {
        throw new Error("UNKERNEL_INPUT_DIR cannot be the user's home directory or one of its ancestors");
    }
    const normLower = resolved.replace(/\\/g, "/").toLowerCase();
    const forbiddenFragments = [
        "/.ssh",
        "/.gnupg",
        "/.aws",
        "/.kube",
        "/.azure",
        "/appdata/",
        "/ladybird/profiles",
        "/program files",
        "/programdata",
    ];
    if (
        normLower === "c:/windows" ||
        normLower.startsWith("c:/windows/") ||
        forbiddenFragments.some(frag => normLower.includes(frag))
    ) {
        throw new Error(`UNKERNEL_INPUT_DIR refuses sensitive/system path: ${resolved}`);
    }
    return resolved;
}

export function wrapReadOnlyInputFs(innerFs) {
    const rejectRo = () => {
        throw new FsError("EROFS", "/mnt/input is mounted read-only");
    };
    const rejectSensitivePath = p => {
        if (isSensitiveInputPath(p)) {
            throw new FsError("EACCES", "Sensitive and hidden paths are disabled in /mnt/input");
        }
    };
    return {
        async getattr(p) {
            rejectSensitivePath(p);
            const attr = await innerFs.getattr(p);
            if (attr.type === "symlink") {
                throw new FsError("EACCES", "Symlinks are disabled in /mnt/input");
            }
            return {
                ...attr,
                mode: attr.type === "dir" ? 0o555 : 0o444,
            };
        },
        async readdir(p) {
            rejectSensitivePath(p);
            const entries = await innerFs.readdir(p);
            return entries.filter(
                entry => entry.type !== "symlink" && !isSensitiveInputPath(path.posix.join(String(p), entry.name))
            );
        },
        async readlink() {
            throw new FsError("EACCES", "Symlinks are disabled in /mnt/input");
        },
        async open(p, flags) {
            rejectSensitivePath(p);
            if (flags && (flags.write || flags.truncate)) {
                rejectRo();
            }
            const attr = await innerFs.getattr(p);
            if (attr.type !== "file") {
                throw new FsError("EACCES", "Only regular files may be opened in /mnt/input");
            }
            return await innerFs.open(p, { ...flags, read: true, write: false, truncate: false });
        },
        create: rejectRo,
        mkdir: rejectRo,
        symlink: rejectRo,
        remove: rejectRo,
        rename: rejectRo,
        setattr: rejectRo,
        statfs: () => innerFs.statfs(),
    };
}

function validateDataDisk(rawPath) {
    if (!rawPath || !String(rawPath).trim()) return null;
    const resolved = fs.realpathSync(String(rawPath).trim());
    const st = fs.statSync(resolved);
    if (!st.isFile()) {
        throw new Error(`UNKERNEL_DATA_DISK '${resolved}' is not a regular file`);
    }
    return resolved;
}

export class UnkernelSandbox {
    constructor({
        outMaxBytes = DEFAULT_OUT_MAX_BYTES,
        outMaxEntries = DEFAULT_OUT_MAX_ENTRIES,
        outMaxFiles = DEFAULT_OUT_MAX_FILES,
        outInventoryBytes = DEFAULT_OUT_INVENTORY_BYTES,
    } = {}) {
        this.distroName = (process.env.UNKERNEL_DISTRO || "base").trim().toLowerCase();
        if (!["base", "alpine", "debian"].includes(this.distroName)) {
            throw new Error(`Unsupported UNKERNEL_DISTRO '${this.distroName}' (expected base, alpine, or debian)`);
        }
        this.allowDistroDownload = process.env.UNKERNEL_ALLOW_DISTRO_DOWNLOAD === "1";
        this.inputDir = validateInputDir(process.env.UNKERNEL_INPUT_DIR);
        this.dataDiskPath = validateDataDisk(process.env.UNKERNEL_DATA_DISK);
        const defaultMem = this.distroName === "base" ? 256 : 512;
        this.memoryMiB = clampInt(
            process.env.UNKERNEL_MEM_MIB ? Number.parseInt(process.env.UNKERNEL_MEM_MIB, 10) : defaultMem,
            defaultMem,
            64,
            2048
        );
        this.vm = null;
        this.activeDisk = null;
        this.bootPromise = null;
        this.bootMs = null;
        this.artifactsFs = new MemoryFs();
        this.outLimits = Object.freeze({
            maxBytes: requirePositiveInt(outMaxBytes, "outMaxBytes"),
            maxEntries: requirePositiveInt(outMaxEntries, "outMaxEntries"),
            maxFiles: requirePositiveInt(outMaxFiles, "outMaxFiles"),
            maxInventoryBytes: requirePositiveInt(outInventoryBytes, "outInventoryBytes"),
        });
        if (this.outLimits.maxFiles > this.outLimits.maxEntries) {
            throw new Error("outMaxFiles cannot exceed outMaxEntries");
        }
        this.outFs = createBoundedMemoryFs(this.outLimits);
        this.mountedArtifacts = new Map();
        this.inlineFiles = new Map();
        this.outputLineage = new OutputLineage();
        this.sensitiveTainted = false;
    }

    async resolveDistroSpec() {
        if (this.distroName === "base") {
            return undefined;
        }
        if (!this.allowDistroDownload) {
            // Check cached path only if download is disabled
            const cacheRoot = defaultCacheDir();
            const expectedName = `${this.distroName}.erofs`;
            let foundCached = null;
            if (fs.existsSync(cacheRoot)) {
                for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
                    if (entry.isDirectory()) {
                        const candidate = path.join(cacheRoot, entry.name, expectedName);
                        if (fs.existsSync(candidate)) {
                            foundCached = candidate;
                            break;
                        }
                    }
                }
            }
            if (!foundCached) {
                throw new Error(
                    `Distro '${this.distroName}' is not cached locally and UNKERNEL_ALLOW_DISTRO_DOWNLOAD!=1. Set UNKERNEL_DISTRO=base or UNKERNEL_ALLOW_DISTRO_DOWNLOAD=1.`
                );
            }
            return foundCached;
        }
        return await fetchDistro(this.distroName);
    }

    async ensureBooted() {
        if (this.vm) return this.vm;
        if (this.bootPromise) return await this.bootPromise;

        this.bootPromise = (async () => {
            const started = Date.now();
            const distro = await this.resolveDistroSpec();
            const mounts = {
                "/mnt/artifacts": { fs: this.artifactsFs, readOnly: true },
                "/mnt/out": { fs: this.outFs, readOnly: false },
            };
            if (this.inputDir) {
                mounts["/mnt/input"] = { fs: wrapReadOnlyInputFs(nodeFs(this.inputDir)), readOnly: true };
            }
            const disks = [];
            let openedDisk = null;
            if (this.dataDiskPath) {
                // Attach pre-provisioned ext4 image in snapshot (in-memory CoW) mode so host file never mutates.
                openedDisk = await openDisk(this.dataDiskPath, { snapshot: true });
                disks.push(openedDisk);
            }
            // Airgap invariant: NEVER pass `net`.
            const vm = await createKernel({
                distro,
                disks: disks.length > 0 ? disks : undefined,
                memoryMiB: this.memoryMiB,
                mounts,
            });
            this.vm = vm;
            this.activeDisk = openedDisk;
            this.bootMs = Date.now() - started;
            vm.exited
                .then(() => {
                    if (this.vm === vm) {
                        this.vm = null;
                    }
                    if (openedDisk) {
                        try {
                            openedDisk.close();
                        } catch {}
                        if (this.activeDisk === openedDisk) this.activeDisk = null;
                    }
                })
                .catch(() => {
                    if (this.vm === vm) {
                        this.vm = null;
                    }
                    if (openedDisk) {
                        try {
                            openedDisk.close();
                        } catch {}
                        if (this.activeDisk === openedDisk) this.activeDisk = null;
                    }
                });
            return vm;
        })();

        try {
            return await this.bootPromise;
        } finally {
            this.bootPromise = null;
        }
    }

    writeManifest() {
        const manifest = {
            generated_at: new Date().toISOString(),
            network_policy: "offline",
            artifacts: Array.from(this.mountedArtifacts.values()),
        };
        this.artifactsFs.writeFile("/manifest.json", `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o444 });
    }

    listOutFiles() {
        return inspectMemoryFs(this.outFs, this.outLimits, true).files;
    }

    listInputFiles() {
        if (!this.inputDir) return [];
        const results = [];
        for (const entry of fs.readdirSync(this.inputDir, { withFileTypes: true })) {
            if (entry.name.startsWith(".")) continue;
            if (entry.isFile()) {
                const st = fs.statSync(path.join(this.inputDir, entry.name));
                results.push({ path: entry.name, size: st.size });
            }
        }
        return results;
    }

    status() {
        return {
            running: Boolean(this.vm),
            jspi_available: typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function",
            distro: this.distroName,
            memory_mib: this.memoryMiB,
            boot_ms: this.bootMs,
            network_enabled: false,
            host_fs_enabled: Boolean(this.inputDir),
            input_mount: this.inputDir ? "/mnt/input (read-only)" : null,
            input_files: this.listInputFiles(),
            data_disk_configured: Boolean(this.dataDiskPath),
            artifacts_mount: "/mnt/artifacts (read-only MemoryFs)",
            out_mount: "/mnt/out (read-write MemoryFs)",
            sensitive_tainted: this.sensitiveTainted,
            out_limits: {
                max_bytes: this.outLimits.maxBytes,
                max_entries: this.outLimits.maxEntries,
                max_files_in_inventory: this.outLimits.maxFiles,
                max_inventory_bytes: this.outLimits.maxInventoryBytes,
            },
            mounted_artifacts: Array.from(this.mountedArtifacts.values()),
            inline_files: Array.from(this.inlineFiles.keys()),
            out_files: this.listOutFiles(),
            vm_stats: this.vm ? this.vm.stats() : null,
        };
    }

    async mountLadybirdArtifacts(artifactIds, opts = {}) {
        if (!Array.isArray(artifactIds) || artifactIds.length === 0) {
            throw new Error("artifact_ids must be a non-empty array");
        }
        if (artifactIds.length > 32) {
            throw new Error("Cannot mount more than 32 artifacts per call");
        }

        const bus = openArtifactBus(opts.ladybirdMcpUrl);

        const mounted = [];
        for (const rawId of artifactIds) {
            if (typeof rawId !== "string" || !ARTIFACT_ID_RE.test(rawId)) {
                throw new Error(`Invalid artifact ID '${String(rawId)}'`);
            }

            const { bytes, metadata } = await bus.fetchArtifact(rawId);
            if (metadata.sensitive_source) {
                this.sensitiveTainted = true;
            }
            const ext = extensionForArtifact(metadata.mime_type, metadata.kind);
            const guestRel = `${rawId}${ext}`;

            this.artifactsFs.writeFile(`/${guestRel}`, new Uint8Array(bytes), { mode: 0o444 });
            this.artifactsFs.mkdirp("/by-label", { mode: 0o555 });
            const usedLabels = new Set(
                Array.from(this.mountedArtifacts.values())
                    .map(m => m.guest_label_path && path.posix.basename(m.guest_label_path))
                    .filter(Boolean)
            );
            let candidateLabel = sanitizeLabelFilename(metadata.label, rawId, ext);
            if (usedLabels.has(candidateLabel)) {
                const parsedExt = path.posix.extname(candidateLabel);
                const stem = parsedExt ? candidateLabel.slice(0, -parsedExt.length) : candidateLabel;
                let idx = 2;
                while (usedLabels.has(`${stem}_${idx}${parsedExt}`)) {
                    idx += 1;
                }
                candidateLabel = `${stem}_${idx}${parsedExt}`;
            }
            this.artifactsFs.writeFile(`/by-label/${candidateLabel}`, new Uint8Array(bytes), { mode: 0o444 });
            const meta = {
                ...metadata,
                guest_path: `/mnt/artifacts/${guestRel}`,
                guest_label_path: `/mnt/artifacts/by-label/${candidateLabel}`,
            };
            this.mountedArtifacts.set(rawId, meta);
            mounted.push(meta);
        }

        this.writeManifest();
        return {
            mounted_count: mounted.length,
            mounted,
            manifest_path: "/mnt/artifacts/manifest.json",
        };
    }

    mountInlineFiles(files) {
        if (!files || typeof files !== "object" || Array.isArray(files)) return;
        const entries = Object.entries(files);
        if (entries.length > 32) {
            throw new Error("At most 32 inline files may be passed per exec call");
        }
        this.artifactsFs.mkdirp("/inline", { mode: 0o555 });
        for (const [rawRel, content] of entries) {
            const rel = sanitizeRelativePath(rawRel);
            if (typeof content !== "string") {
                throw new Error(`Inline file '${rel}' content must be a UTF-8 string`);
            }
            const encoded = Buffer.from(content, "utf8");
            if (encoded.byteLength > MAX_INLINE_FILE_BYTES) {
                throw new Error(`Inline file '${rel}' exceeds 2 MiB limit`);
            }
            const fsPath = `/inline/${rel}`;
            this.artifactsFs.writeFile(fsPath, new Uint8Array(encoded), { mode: 0o444 });
            this.inlineFiles.set(`/mnt/artifacts${fsPath}`, artifactSha256(encoded));
        }
    }

    async exec({ cmd, args = [], stdin, cwd = "/mnt/out", timeoutMs, maxOutputBytes, files, ladybirdArtifacts }) {
        if (typeof cmd !== "string" || !cmd.trim()) {
            throw new Error("Parameter 'cmd' must be a non-empty string");
        }
        if (!Array.isArray(args) || args.some(a => typeof a !== "string")) {
            throw new Error("Parameter 'args' must be an array of strings");
        }
        if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0")) {
            throw new Error("Parameter 'cwd' must be a valid guest path starting with '/'");
        }
        if (stdin !== undefined && typeof stdin !== "string") {
            throw new Error("Parameter 'stdin' must be a UTF-8 string");
        }

        const boundedTimeout = clampInt(timeoutMs, DEFAULT_EXEC_TIMEOUT_MS, MIN_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS);
        const boundedMaxOut = clampInt(
            maxOutputBytes,
            DEFAULT_MAX_OUTPUT_BYTES,
            MIN_OUTPUT_BYTES_LIMIT,
            MAX_OUTPUT_BYTES_LIMIT
        );

        if (Array.isArray(ladybirdArtifacts) && ladybirdArtifacts.length > 0) {
            await this.mountLadybirdArtifacts(ladybirdArtifacts);
        }
        if (files !== undefined) {
            this.mountInlineFiles(files);
        }

        const vm = await this.ensureBooted();
        const run = beginArtifactRun(this.mountedArtifacts, this.inlineFiles);
        const readOutputBytes = relativePath => this.outFs.readFile(`/${relativePath}`);
        const before = snapshotOutputs(this.listOutFiles(), readOutputBytes);
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, boundedTimeout);

        const started = Date.now();
        let result;
        try {
            result = await vm.exec(cmd, args, {
                input: stdin,
                encoding: "buffer",
                cwd,
                env: {
                    PATH: "/usr/local/bin:/usr/bin:/bin:/sbin:/usr/sbin",
                    HOME: "/root",
                    TERM: "dumb",
                    ARTIFACTS_DIR: "/mnt/artifacts",
                    OUT_DIR: "/mnt/out",
                },
                maxBuffer: boundedMaxOut,
                signal: controller.signal,
            });
        } catch (err) {
            clearTimeout(timer);
            if (timedOut) {
                await this.reset().catch(() => {});
                throw new Error(`Sandbox command timed out after ${boundedTimeout}ms (VM reset)`);
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }

        const stdoutClipped = truncateUtf8OrBytes(result.stdout, boundedMaxOut);
        const stderrClipped = truncateUtf8OrBytes(result.stderr, boundedMaxOut);
        const outFiles = this.listOutFiles();
        this.outputLineage.record(run, before, snapshotOutputs(outFiles, readOutputBytes));

        return {
            sandbox_run_id: run.run_id,
            exit_code: result.exitCode,
            signal: result.signal,
            stdout: stdoutClipped.text,
            stderr: stderrClipped.text,
            truncated: stdoutClipped.truncated || stderrClipped.truncated,
            elapsed_ms: Date.now() - started,
            out_files: outFiles,
            mounted_artifacts: Array.from(this.mountedArtifacts.values()),
        };
    }

    readOutput(relativePath, { encoding = "utf8", maxBytes, includeLineage = false } = {}) {
        const rel = sanitizeRelativePath(relativePath);
        if (encoding !== "utf8" && encoding !== "base64") {
            throw new Error("Parameter 'encoding' must be 'utf8' or 'base64'");
        }
        const boundedMax = clampInt(maxBytes, DEFAULT_READ_MAX_BYTES, 1, MAX_READ_MAX_BYTES);
        const fsPath = `/${rel}`;
        const st = this.outFs.stat(fsPath);
        if (!st || st.type !== "file") {
            throw new Error(`Output file '/mnt/out/${rel}' does not exist`);
        }
        const raw = this.outFs.readFile(fsPath);
        const truncated = raw.byteLength > boundedMax;
        if (includeLineage && truncated) {
            throw new Error("Reading output provenance requires the complete file");
        }
        const lineage = includeLineage ? this.outputLineage.require(rel, raw) : null;
        const slice = truncated ? raw.subarray(0, boundedMax) : raw;
        const buf = Buffer.from(slice);
        return {
            path: rel,
            guest_path: `/mnt/out/${rel}`,
            byte_length: raw.byteLength,
            returned_bytes: slice.byteLength,
            truncated,
            encoding,
            sensitive_tainted: this.sensitiveTainted,
            ...(lineage ? { sandbox_lineage: lineage } : {}),
            content: encoding === "base64" ? buf.toString("base64") : buf.toString("utf8"),
        };
    }

    async publishOutput(relativePath, { label, mimeType, ladybirdMcpUrl } = {}) {
        const rel = sanitizeRelativePath(relativePath);
        const fsPath = `/${rel}`;
        const st = this.outFs.stat(fsPath);
        if (!st || st.type !== "file") {
            throw new Error(`Output file '/mnt/out/${rel}' does not exist`);
        }
        const bytes = this.outFs.readFile(fsPath);
        const lineage = this.outputLineage.require(rel, bytes);
        const bus = openArtifactBus(ladybirdMcpUrl);
        return bus.publishArtifact(bytes, {
            runtime: "unkernel",
            label: String(label || path.posix.basename(rel)),
            mimeType: String(mimeType || mimeTypeForOutputPath(rel)),
            sensitive: this.sensitiveTainted,
            lineage,
        });
    }

    async reset() {
        const currentVm = this.vm;
        const disk = this.activeDisk;
        this.vm = null;
        this.activeDisk = null;
        this.bootMs = null;
        if (currentVm) {
            try {
                await currentVm.stop({ code: 0, reason: "sandbox_reset" });
            } catch {
                // Ignore if already exited
            }
        }
        if (disk) {
            try {
                disk.close();
            } catch {
                // Ignore if already closed
            }
        }
        this.artifactsFs = new MemoryFs();
        this.outFs = createBoundedMemoryFs(this.outLimits);
        this.mountedArtifacts.clear();
        this.inlineFiles.clear();
        this.outputLineage.clear();
        this.sensitiveTainted = false;
        return {
            reset: true,
            running: false,
            network_enabled: false,
            host_fs_enabled: false,
        };
    }
}
