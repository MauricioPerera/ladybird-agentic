import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel, defaultCacheDir, fetchDistro, FsError, MemoryFs, nodeFs, openDisk } from "unkernel/node";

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
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_PUBLISH_BYTES = 3 * 1024 * 1024;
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
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) {
    throw new Error("Path traversal ('..') or empty path is not allowed");
  }
  return segments.join("/");
}

function isAllowedLoopbackHost(hostname) {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

function validateLadybirdMcpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("LADYBIRD_MCP_URL is not configured");
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:") {
    throw new Error("LADYBIRD_MCP_URL must use http:// on loopback");
  }
  if (!isAllowedLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing non-loopback Ladybird MCP host: ${parsed.hostname}`);
  }
  return parsed.origin;
}

function extensionForArtifact(mimeType, kind) {
  const baseMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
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
    .filter((segment) => segment && segment !== ".");
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  if (segments.some((segment) => segment === ".." || segment.startsWith("."))) return true;
  if (lowerSegments.some((segment) => SENSITIVE_INPUT_COMPONENTS.has(segment))) return true;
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
    forbiddenFragments.some((frag) => normLower.includes(frag))
  ) {
    throw new Error(`UNKERNEL_INPUT_DIR refuses sensitive/system path: ${resolved}`);
  }
  return resolved;
}

export function wrapReadOnlyInputFs(innerFs) {
  const rejectRo = () => {
    throw new FsError("EROFS", "/mnt/input is mounted read-only");
  };
  const rejectSensitivePath = (p) => {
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
        (entry) => entry.type !== "symlink" && !isSensitiveInputPath(path.posix.join(String(p), entry.name)),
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
  constructor() {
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
      2048,
    );
    this.vm = null;
    this.activeDisk = null;
    this.bootPromise = null;
    this.bootMs = null;
    this.artifactsFs = new MemoryFs();
    this.outFs = new MemoryFs();
    this.mountedArtifacts = new Map();
    this.inlineFiles = new Set();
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
          `Distro '${this.distroName}' is not cached locally and UNKERNEL_ALLOW_DISTRO_DOWNLOAD!=1. Set UNKERNEL_DISTRO=base or UNKERNEL_ALLOW_DISTRO_DOWNLOAD=1.`,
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

  listOutFiles(dir = "/") {
    const results = [];
    let names = [];
    try {
      names = this.outFs.list(dir);
    } catch {
      return results;
    }
    for (const name of names) {
      if (name === "." || name === "..") continue;
      const fullPath = dir === "/" ? `/${name}` : `${dir}/${name}`;
      const st = this.outFs.stat(fullPath);
      if (!st) continue;
      if (st.type === "dir") {
        results.push(...this.listOutFiles(fullPath));
      } else if (st.type === "file") {
        results.push({
          path: fullPath.slice(1),
          size: Number(st.size ?? 0),
        });
      }
    }
    return results;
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
      mounted_artifacts: Array.from(this.mountedArtifacts.values()),
      inline_files: Array.from(this.inlineFiles.values()),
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

    const origin = validateLadybirdMcpUrl(opts.ladybirdMcpUrl || process.env.LADYBIRD_MCP_URL);
    const token = (process.env.LADYBIRD_MCP_TOKEN || "").trim();
    if (!token) {
      throw new Error("LADYBIRD_MCP_TOKEN is not configured");
    }
    const sessionId = (process.env.LADYBIRD_MCP_SESSION_ID || "").trim();

    const headers = {
      Authorization: `Bearer ${token}`,
    };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }

    const mounted = [];
    for (const rawId of artifactIds) {
      if (typeof rawId !== "string" || !ARTIFACT_ID_RE.test(rawId)) {
        throw new Error(`Invalid artifact ID '${String(rawId)}'`);
      }

      const resp = await fetch(`${origin}/mcp/artifacts/${encodeURIComponent(rawId)}`, {
        method: "GET",
        headers,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        throw new Error(`Ladybird MCP refused artifact '${rawId}' (${resp.status}): ${errText}`);
      }

      const rawBuf = Buffer.from(await resp.arrayBuffer());
      if (rawBuf.byteLength > MAX_ARTIFACT_BYTES) {
        throw new Error(`Artifact '${rawId}' exceeds 8 MiB sandbox mount limit`);
      }

      const actualSha = crypto.createHash("sha256").update(rawBuf).digest("hex");
      const declaredSha = (resp.headers.get("x-ladybird-artifact-sha256") || "").trim().toLowerCase();
      if (declaredSha && actualSha !== declaredSha) {
        throw new Error(`SHA-256 mismatch while fetching artifact '${rawId}'`);
      }

      const kind = resp.headers.get("x-ladybird-artifact-kind") || "unknown";
      const label = resp.headers.get("x-ladybird-artifact-label") || "";
      const container = resp.headers.get("x-ladybird-artifact-container") || "";
      const sourceOrigin = resp.headers.get("x-ladybird-artifact-origin") || "";
      const sensitiveHeader = (resp.headers.get("x-ladybird-artifact-sensitive") || "").trim().toLowerCase();
      const sensitiveSource = sensitiveHeader === "true" || sensitiveHeader === "1" || sensitiveHeader === "yes";
      if (sensitiveSource) {
        this.sensitiveTainted = true;
      }
      const mimeType = resp.headers.get("content-type") || "application/octet-stream";
      const ext = extensionForArtifact(mimeType, kind);
      const guestRel = `${rawId}${ext}`;

      this.artifactsFs.writeFile(`/${guestRel}`, new Uint8Array(rawBuf), { mode: 0o444 });
      this.artifactsFs.mkdirp("/by-label", { mode: 0o555 });
      const usedLabels = new Set(
        Array.from(this.mountedArtifacts.values())
          .map((m) => m.guest_label_path && path.posix.basename(m.guest_label_path))
          .filter(Boolean),
      );
      let candidateLabel = sanitizeLabelFilename(label, rawId, ext);
      if (usedLabels.has(candidateLabel)) {
        const parsedExt = path.posix.extname(candidateLabel);
        const stem = parsedExt ? candidateLabel.slice(0, -parsedExt.length) : candidateLabel;
        let idx = 2;
        while (usedLabels.has(`${stem}_${idx}${parsedExt}`)) {
          idx += 1;
        }
        candidateLabel = `${stem}_${idx}${parsedExt}`;
      }
      this.artifactsFs.writeFile(`/by-label/${candidateLabel}`, new Uint8Array(rawBuf), { mode: 0o444 });
      const meta = {
        id: rawId,
        guest_path: `/mnt/artifacts/${guestRel}`,
        guest_label_path: `/mnt/artifacts/by-label/${candidateLabel}`,
        kind,
        label,
        source_container: container,
        source_origin: sourceOrigin,
        sensitive_source: sensitiveSource,
        mime_type: mimeType,
        byte_length: rawBuf.byteLength,
        sha256: actualSha,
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
      this.inlineFiles.add(`/mnt/artifacts${fsPath}`);
    }
  }

  async exec({
    cmd,
    args = [],
    stdin,
    cwd = "/mnt/out",
    timeoutMs,
    maxOutputBytes,
    files,
    ladybirdArtifacts,
  }) {
    if (typeof cmd !== "string" || !cmd.trim()) {
      throw new Error("Parameter 'cmd' must be a non-empty string");
    }
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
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
      MAX_OUTPUT_BYTES_LIMIT,
    );

    if (Array.isArray(ladybirdArtifacts) && ladybirdArtifacts.length > 0) {
      await this.mountLadybirdArtifacts(ladybirdArtifacts);
    }
    if (files !== undefined) {
      this.mountInlineFiles(files);
    }

    const vm = await this.ensureBooted();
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

    return {
      exit_code: result.exitCode,
      signal: result.signal,
      stdout: stdoutClipped.text,
      stderr: stderrClipped.text,
      truncated: stdoutClipped.truncated || stderrClipped.truncated,
      elapsed_ms: Date.now() - started,
      out_files: this.listOutFiles(),
      mounted_artifacts: Array.from(this.mountedArtifacts.values()),
    };
  }

  readOutput(relativePath, { encoding = "utf8", maxBytes } = {}) {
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
    const raw = this.outFs.readFile(fsPath);
    if (raw.byteLength === 0) {
      throw new Error(`Output file '/mnt/out/${rel}' is empty`);
    }
    if (raw.byteLength > MAX_PUBLISH_BYTES) {
      throw new Error(`Output file '/mnt/out/${rel}' exceeds 3 MiB publish limit`);
    }

    const origin = validateLadybirdMcpUrl(ladybirdMcpUrl || process.env.LADYBIRD_MCP_URL);
    const token = (process.env.LADYBIRD_MCP_TOKEN || "").trim();
    if (!token) {
      throw new Error("LADYBIRD_MCP_TOKEN is not configured");
    }
    const sessionId = (process.env.LADYBIRD_MCP_SESSION_ID || "").trim();
    const resolvedMime = String(mimeType || mimeTypeForOutputPath(rel)).replace(/[\r\n]+/g, " ").trim();
    const resolvedLabel = String(label || path.posix.basename(rel))
      .replace(/[^\x20-\x7e]+/g, "_")
      .trim()
      .slice(0, 128);

    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": resolvedMime,
      "X-Ladybird-Artifact-Kind": "sandbox_output",
      "X-Ladybird-Artifact-Label": resolvedLabel || path.posix.basename(rel),
    };
    if (this.sensitiveTainted) {
      headers["X-Ladybird-Artifact-Sensitive"] = "true";
    }
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }

    const resp = await fetch(`${origin}/mcp/artifacts`, {
      method: "POST",
      headers,
      body: Buffer.from(raw),
    });
    const respText = await resp.text().catch(() => "");
    if (!resp.ok) {
      throw new Error(`Ladybird MCP refused artifact publish (${resp.status}): ${respText}`);
    }
    return JSON.parse(respText);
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
    this.outFs = new MemoryFs();
    this.mountedArtifacts.clear();
    this.inlineFiles.clear();
    this.sensitiveTainted = false;
    return {
      reset: true,
      running: false,
      network_enabled: false,
      host_fs_enabled: false,
    };
  }
}
