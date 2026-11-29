import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const GUEST_CWD_RE = /^[A-Za-z]:\\(?:[A-Za-z0-9_.\\ -]{0,120})?$/;

const MIN_TIMEOUT_MS = 500;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BATCHES = 200;
const MAX_BATCHES_LIMIT = 5000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
const MAX_OUTPUT_BYTES_LIMIT = 1_048_576;
const MIN_OUTPUT_BYTES_LIMIT = 1024;
const DEFAULT_READ_MAX_BYTES = 524_288;
const MAX_READ_MAX_BYTES = 2_097_152;
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_MOUNTED_BYTES = 32 * 1024 * 1024;
const MAX_INLINE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PUBLISH_BYTES = 3 * 1024 * 1024;

export function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value)) {
    throw new Error(`Expected integer in [${min}, ${max}], got ${typeof value}`);
  }
  return Math.max(min, Math.min(max, value));
}

export function sanitizeArtifactId(raw) {
  const id = String(raw || "").trim();
  if (!ARTIFACT_ID_RE.test(id)) {
    throw new Error(`Invalid Ladybird artifact_id '${raw}'`);
  }
  return id;
}

export function sanitizeAppId(raw) {
  const id = String(raw || "").trim();
  if (!APP_ID_RE.test(id)) {
    throw new Error(`Invalid Berrry Wine app ID '${raw}' (must match [a-z0-9][a-z0-9_-]{0,47})`);
  }
  return id;
}

export function sanitizeRelativePath(relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new Error("Path must be a non-empty relative string");
  }
  const normalized = relPath.replace(/\\/g, "/").trim();
  if (
    normalized.startsWith("/")
    || /^[A-Za-z]:/.test(normalized)
    || normalized.includes("\0")
    || normalized.includes("\r")
    || normalized.includes("\n")
  ) {
    throw new Error("Absolute, drive-prefixed, or control-character paths are not allowed");
  }
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) {
    throw new Error("Path traversal ('..') or empty path is not allowed");
  }
  return segments.join("/");
}

export function sanitizeGuestCwd(rawCwd) {
  if (rawCwd === undefined || rawCwd === null || String(rawCwd).trim() === "") {
    return "C:\\out";
  }
  const cwd = String(rawCwd).trim();
  if (!GUEST_CWD_RE.test(cwd) || cwd.includes("..") || cwd.includes("\0")) {
    throw new Error(`Invalid guest cwd '${rawCwd}' (expected Windows guest path such as 'C:\\out')`);
  }
  return cwd;
}

function sanitizeSingleLineText(value, fieldName, maxLen = 2048) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`Parameter '${fieldName}' must be a string`);
  }
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) {
    throw new Error(`Parameter '${fieldName}' must not contain NUL or newline characters`);
  }
  if (value.length > maxLen) {
    throw new Error(`Parameter '${fieldName}' exceeds ${maxLen} characters`);
  }
  return value;
}

export function isAllowedLoopbackHost(hostname) {
  const lower = String(hostname || "").toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

export function validateLadybirdMcpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("LADYBIRD_MCP_URL is not configured");
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:") {
    throw new Error("LADYBIRD_MCP_URL must use http:// on loopback");
  }
  if (parsed.username || parsed.password) {
    throw new Error("LADYBIRD_MCP_URL must not contain URL credentials");
  }
  if (!isAllowedLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing non-loopback Ladybird MCP host: ${parsed.hostname}`);
  }
  return parsed.origin;
}

export function extensionForArtifact(mimeType, kind, label = "") {
  const labelLower = String(label || "").trim().toLowerCase();
  if (labelLower.endsWith(".exe")) return ".exe";
  if (labelLower.endsWith(".dll")) return ".dll";
  if (labelLower.endsWith(".com")) return ".com";
  if (labelLower.endsWith(".bat")) return ".bat";
  const baseMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (
    baseMime === "application/x-msdownload"
    || baseMime === "application/vnd.microsoft.portable-executable"
    || baseMime === "application/x-dosexec"
  ) {
    return ".exe";
  }
  if (baseMime === "image/png" || kind === "screenshot") return ".png";
  if (baseMime === "image/jpeg") return ".jpg";
  if (baseMime === "image/webp") return ".webp";
  if (baseMime === "image/svg+xml") return ".svg";
  if (baseMime === "text/markdown" || kind === "markdown") return ".md";
  if (baseMime === "application/json" || kind === "webmcp_tool") return ".json";
  if (baseMime === "text/csv") return ".csv";
  if (baseMime === "application/zip") return ".zip";
  if (baseMime === "application/pdf") return ".pdf";
  if (baseMime === "application/xml" || baseMime === "text/xml") return ".xml";
  if (baseMime === "text/html") return ".html";
  if (baseMime === "text/plain" || kind === "text") return ".txt";
  return ".bin";
}

export function mimeTypeForOutputPath(relPath) {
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
  if (lower.endsWith(".txt") || lower.endsWith(".log") || lower.endsWith(".ini")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

export function sanitizeLabelFilename(label, fallbackId, ext) {
  const base = path.posix.basename(String(label || "").replace(/\\/g, "/")).trim();
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "");
  if (!safe) return `${fallbackId}${ext}`;
  const hasExt = path.posix.extname(safe).length > 0;
  return hasExt ? safe.slice(0, 96) : `${safe.slice(0, 88)}${ext}`;
}

function assertInsideDir(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path escapes sandbox directory");
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (fs.existsSync(cursor)) {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`Symbolic links are forbidden inside sandbox: ${rel}`);
      }
    }
  }
  return resolvedTarget;
}

function writeConfinedFile(rootDir, relPath, data) {
  const rel = sanitizeRelativePath(relPath);
  const target = assertInsideDir(rootDir, path.join(rootDir, ...rel.split("/")));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
  return { rel, hostPath: target };
}

function walkConfinedFiles(rootDir, currentDir = rootDir, prefix = "", out = []) {
  if (!fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      continue;
    }
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (st.isDirectory()) {
      walkConfinedFiles(rootDir, full, rel, out);
    } else if (st.isFile()) {
      out.push({
        path: rel,
        guest_path: `C:\\out\\${rel.replace(/\//g, "\\")}`,
        byte_length: st.size,
      });
    }
  }
  return out;
}

function truncateText(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  return {
    text: buf.subarray(0, maxBytes).toString("utf8"),
    truncated: true,
  };
}

function killChildTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/F", "/PID", String(child.pid), "/T"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Ignore kill errors when process already exited.
    }
  }
}

export class Win32Sandbox {
  constructor(options = {}) {
    this.berrryWineDirOption = options.berrryWineDir || null;
    this.jailDir = null;
    this.mountedArtifacts = new Map();
    this.inlineFiles = new Set();
    this.sensitiveTainted = false;
    this.activeChild = null;
    this.totalMountedBytes = 0;
  }

  resolveBerrryWineDir() {
    const raw = this.berrryWineDirOption || process.env.BERRRY_WINE_DIR || path.join(HERE, "vendor", "berrry-wine");
    return path.resolve(raw);
  }

  hasWasmRuntime(dir) {
    const wasmMain = path.join(dir, "build", "wine-assembly.wasm");
    const wasmCompat = path.join(dir, "build", "wine-assembly.compat.wasm");
    return fs.existsSync(wasmMain) || fs.existsSync(wasmCompat);
  }

  ensureJail() {
    if (!this.jailDir) {
      this.jailDir = fs.mkdtempSync(path.join(os.tmpdir(), "ladybird-win32-sandbox-"));
    }
    const vfsDir = path.join(this.jailDir, "vfs");
    const inDir = path.join(vfsDir, "in");
    const outSeedDir = path.join(vfsDir, "out");
    const overlayDir = path.join(this.jailDir, "overlay");
    const outDir = path.join(this.jailDir, "out");
    for (const d of [vfsDir, inDir, outSeedDir, overlayDir, outDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    // berrry-wine's --vfs-tree scanner only materializes directories that contain at
    // least one file; seed a zero-byte sentinel so default --cwd=C:\out exists in VFS.
    const outSentinel = path.join(outSeedDir, ".ladybird-win32-dir");
    if (!fs.existsSync(outSentinel)) {
      fs.writeFileSync(outSentinel, "");
    }
    return { jailDir: this.jailDir, vfsDir, inDir, outSeedDir, overlayDir, outDir };
  }

  listOutFiles() {
    if (!this.jailDir) return [];
    const outDir = path.join(this.jailDir, "out");
    return walkConfinedFiles(outDir);
  }

  status() {
    const dir = this.resolveBerrryWineDir();
    const runnerExists = fs.existsSync(path.join(dir, "test", "run.js"));
    const wasmReady = this.hasWasmRuntime(dir);
    return {
      ready: runnerExists && wasmReady,
      runner_present: runnerExists,
      wasm_ready: wasmReady,
      berrry_wine_dir: dir,
      network_enabled: false,
      host_fs_enabled: false,
      sensitive_tainted: this.sensitiveTainted,
      guest_in_dir: "C:\\in",
      guest_out_dir: "C:\\out",
      mounted_artifacts: Array.from(this.mountedArtifacts.values()),
      inline_files: Array.from(this.inlineFiles.values()),
      out_files: this.listOutFiles(),
    };
  }

  writeManifest() {
    const { inDir } = this.ensureJail();
    const manifest = {
      schema_version: 1,
      sensitive_tainted: this.sensitiveTainted,
      artifacts: Array.from(this.mountedArtifacts.values()),
      inline_files: Array.from(this.inlineFiles.values()),
    };
    fs.writeFileSync(path.join(inDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  }

  async mountLadybirdArtifacts(artifactIds, { ladybirdMcpUrl, signal } = {}) {
    if (!Array.isArray(artifactIds) || artifactIds.length === 0) {
      throw new Error("artifact_ids must be a non-empty array");
    }
    if (artifactIds.length > 32) {
      throw new Error("At most 32 artifacts can be mounted in a single call");
    }

    const origin = validateLadybirdMcpUrl(ladybirdMcpUrl || process.env.LADYBIRD_MCP_URL);
    const token = (process.env.LADYBIRD_MCP_TOKEN || "").trim();
    if (!token) {
      throw new Error("LADYBIRD_MCP_TOKEN is not configured");
    }
    const sessionId = (process.env.LADYBIRD_MCP_SESSION_ID || "").trim();
    const { inDir } = this.ensureJail();
    const mounted = [];

    for (const rawItem of artifactIds) {
      const id = sanitizeArtifactId(rawItem);
      const headers = { Authorization: `Bearer ${token}` };
      if (sessionId) headers["Mcp-Session-Id"] = sessionId;

      const resp = await fetch(`${origin}/mcp/artifacts/${encodeURIComponent(id)}`, { headers, signal });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        throw new Error(`Ladybird MCP returned ${resp.status} for artifact '${id}': ${errBody}`);
      }

      const rawBuf = Buffer.from(await resp.arrayBuffer());
      if (rawBuf.byteLength > MAX_ARTIFACT_BYTES) {
        throw new Error(`Artifact '${id}' exceeds 8 MiB sandbox mount limit`);
      }

      const expectedSha = (resp.headers.get("x-ladybird-artifact-sha256") || "").trim().toLowerCase();
      const actualSha = crypto.createHash("sha256").update(rawBuf).digest("hex").toLowerCase();
      if (expectedSha && expectedSha !== actualSha) {
        throw new Error(`SHA-256 mismatch for artifact '${id}'`);
      }

      const previousMeta = this.mountedArtifacts.get(id);
      const previousLen = previousMeta ? previousMeta.byte_length : 0;
      if (this.totalMountedBytes - previousLen + rawBuf.byteLength > MAX_TOTAL_MOUNTED_BYTES) {
        throw new Error(`Mounting artifact '${id}' exceeds 32 MiB total mounted sandbox limit`);
      }
      this.totalMountedBytes = this.totalMountedBytes - previousLen + rawBuf.byteLength;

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
      const ext = extensionForArtifact(mimeType, kind, label);
      const idRel = `${id}${ext}`;
      writeConfinedFile(inDir, idRel, rawBuf);

      const usedLabels = new Set(
        Array.from(this.mountedArtifacts.entries())
          .filter(([existingId]) => existingId !== id)
          .map(([, m]) => m.label_filename)
          .filter(Boolean),
      );
      let candidateLabel = sanitizeLabelFilename(label, id, ext);
      if (usedLabels.has(candidateLabel)) {
        const parsedExt = path.posix.extname(candidateLabel);
        const stem = parsedExt ? candidateLabel.slice(0, -parsedExt.length) : candidateLabel;
        let idx = 2;
        while (usedLabels.has(`${stem}_${idx}${parsedExt}`)) {
          idx += 1;
        }
        candidateLabel = `${stem}_${idx}${parsedExt}`;
      }
      writeConfinedFile(inDir, `by-label/${candidateLabel}`, rawBuf);

      const meta = {
        id,
        rel_path: idRel,
        guest_path: `C:\\in\\${idRel.replace(/\//g, "\\")}`,
        guest_label_path: `C:\\in\\by-label\\${candidateLabel}`,
        label_filename: candidateLabel,
        kind,
        label,
        source_container: container,
        source_origin: sourceOrigin,
        sensitive_source: sensitiveSource,
        mime_type: mimeType,
        byte_length: rawBuf.byteLength,
        sha256: actualSha,
      };
      this.mountedArtifacts.set(id, meta);
      mounted.push(meta);
    }

    this.writeManifest();
    return {
      mounted_count: mounted.length,
      sensitive_tainted: this.sensitiveTainted,
      mounted,
    };
  }

  stageInlineFiles(filesObj) {
    if (!filesObj || typeof filesObj !== "object" || Array.isArray(filesObj)) {
      throw new Error("files must be a plain object mapping relative path -> UTF-8 string");
    }
    const { inDir } = this.ensureJail();
    let totalBytes = 0;
    const staged = [];
    for (const [rawRel, content] of Object.entries(filesObj)) {
      if (typeof content !== "string") {
        throw new Error(`Inline file '${rawRel}' content must be a UTF-8 string`);
      }
      const bytes = Buffer.from(content, "utf8");
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_INLINE_FILE_BYTES) {
        throw new Error("Inline files exceed 2 MiB limit");
      }
      const rel = sanitizeRelativePath(rawRel);
      const inlineRel = `inline/${rel}`;
      writeConfinedFile(inDir, inlineRel, bytes);
      const guestPath = `C:\\in\\inline\\${rel.replace(/\//g, "\\")}`;
      this.inlineFiles.add(guestPath);
      staged.push(guestPath);
    }
    this.writeManifest();
    return staged;
  }

  async run({
    exe,
    app,
    args,
    cwd,
    input,
    renderPng,
    maxBatches,
    timeoutMs,
    maxOutputBytes,
    ladybirdArtifacts,
    files,
    ladybirdMcpUrl,
  } = {}, { signal } = {}) {
    signal?.throwIfAborted();
    const hasExe = typeof exe === "string" && exe.trim().length > 0;
    const hasApp = typeof app === "string" && app.trim().length > 0;
    if (hasExe === hasApp) {
      throw new Error("Provide exactly one of 'exe' (relative to C:\\in) or 'app' (Berrry Wine app ID)");
    }

    const berrryWineDir = this.resolveBerrryWineDir();
    const runnerScript = path.join(berrryWineDir, "test", "run.js");
    if (!fs.existsSync(runnerScript) || !this.hasWasmRuntime(berrryWineDir)) {
      throw new Error(
        `Berrry Wine runtime not ready at '${berrryWineDir}'. Run 'npm run setup' in Tools/Win32SandboxMCP or set BERRRY_WINE_DIR.`,
      );
    }

    const { vfsDir, inDir, overlayDir, outDir } = this.ensureJail();

    if (Array.isArray(ladybirdArtifacts) && ladybirdArtifacts.length > 0) {
      await this.mountLadybirdArtifacts(ladybirdArtifacts, { ladybirdMcpUrl, signal });
    }
    signal?.throwIfAborted();
    if (files !== undefined) {
      this.stageInlineFiles(files);
    }

    const boundedTimeout = clampInt(timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const boundedBatches = clampInt(maxBatches, DEFAULT_MAX_BATCHES, 1, MAX_BATCHES_LIMIT);
    const boundedOutBytes = clampInt(
      maxOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES,
      MIN_OUTPUT_BYTES_LIMIT,
      MAX_OUTPUT_BYTES_LIMIT,
    );
    const guestCwd = sanitizeGuestCwd(cwd);
    const safeArgs = sanitizeSingleLineText(args, "args");
    const safeInput = sanitizeSingleLineText(input, "input");

    const cliArgs = [
      runnerScript,
      "--no-build",
      `--vfs-tree=${vfsDir}`,
      `--overlay-dir=${overlayDir}`,
      `--save-vfs=${outDir}`,
      "--save-vfs-prefix=c:\\out",
      `--cwd=${guestCwd}`,
      `--max-batches=${boundedBatches}`,
      `--max-seconds=${Math.max(1, Math.ceil(boundedTimeout / 1000))}`,
    ];

    if (hasExe) {
      const relExe = sanitizeRelativePath(exe);
      const hostExe = assertInsideDir(inDir, path.join(inDir, ...relExe.split("/")));
      if (!fs.existsSync(hostExe) || !fs.statSync(hostExe).isFile()) {
        throw new Error(`Executable 'C:\\in\\${relExe.replace(/\//g, "\\")}' does not exist`);
      }
      cliArgs.push(`--exe=${hostExe}`);
    } else {
      const safeApp = sanitizeAppId(app);
      cliArgs.push(`--app=${safeApp}`);
    }

    if (safeArgs !== null) cliArgs.push(`--args=${safeArgs}`);
    if (safeInput !== null) cliArgs.push(`--input=${safeInput}`);

    let pngRel = null;
    if (renderPng !== undefined && renderPng !== null && String(renderPng).trim() !== "") {
      pngRel = sanitizeRelativePath(renderPng);
      if (!pngRel.toLowerCase().endsWith(".png")) {
        throw new Error("Parameter 'render_png' must end with '.png'");
      }
      const pngHostPath = assertInsideDir(outDir, path.join(outDir, ...pngRel.split("/")));
      fs.mkdirSync(path.dirname(pngHostPath), { recursive: true });
      // The output directory survives runs, so start this capture with an empty path.
      fs.rmSync(pngHostPath, { force: true });
      cliArgs.push(`--png=${pngHostPath}`);
    }

    // Never forward LADYBIRD_MCP_TOKEN or unrelated host secrets into the guest host runner.
    const childEnv = {
      PATH: process.env.PATH || "",
      SystemRoot: process.env.SystemRoot || "",
      TEMP: outDir,
      TMP: outDir,
    };

    const started = Date.now();
    let timedOut = false;
    const childResult = await new Promise((resolve, reject) => {
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const child = spawn(process.execPath, cliArgs, {
        cwd: berrryWineDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
      this.activeChild = child;
      const interrupt = () => killChildTree(child);
      signal?.addEventListener("abort", interrupt, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killChildTree(child);
      }, boundedTimeout);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", interrupt);
        if (this.activeChild === child) this.activeChild = null;
      };

      child.stdout.on("data", (chunk) => {
        if (stdoutBytes <= boundedOutBytes * 2) {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.byteLength;
        }
      });
      child.stderr.on("data", (chunk) => {
        if (stderrBytes <= boundedOutBytes * 2) {
          stderrChunks.push(chunk);
          stderrBytes += chunk.byteLength;
        }
      });
      child.once("error", (err) => {
        cleanup();
        reject(err);
      });
      child.once("close", (code, exitSignal) => {
        cleanup();
        resolve({
          exitCode: code,
          signal: exitSignal,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });
    });
    signal?.throwIfAborted();

    for (const sentinelPath of [
      path.join(outDir, ".ladybird-win32-dir"),
      path.join(outDir, "out", ".ladybird-win32-dir"),
    ]) {
      if (fs.existsSync(sentinelPath)) {
        fs.rmSync(sentinelPath, { force: true });
      }
    }
    const nestedOutDir = path.join(outDir, "out");
    if (fs.existsSync(nestedOutDir) && fs.readdirSync(nestedOutDir).length === 0) {
      fs.rmdirSync(nestedOutDir);
    }

    const outClipped = truncateText(childResult.stdout, boundedOutBytes);
    const errClipped = truncateText(childResult.stderr, boundedOutBytes);
    const outFiles = this.listOutFiles();

    return {
      exit_code: childResult.exitCode,
      signal: childResult.signal,
      timed_out: timedOut,
      elapsed_ms: Date.now() - started,
      stdout: outClipped.text,
      stderr: errClipped.text,
      truncated: outClipped.truncated || errClipped.truncated,
      sensitive_tainted: this.sensitiveTainted,
      png_output: pngRel && outFiles.some((f) => f.path === pngRel) ? pngRel : null,
      out_files: outFiles,
      mounted_artifacts: Array.from(this.mountedArtifacts.values()),
    };
  }

  readOutput(relativePath, { encoding = "utf8", maxBytes } = {}) {
    const rel = sanitizeRelativePath(relativePath);
    if (encoding !== "utf8" && encoding !== "base64") {
      throw new Error("Parameter 'encoding' must be 'utf8' or 'base64'");
    }
    const boundedMax = clampInt(maxBytes, DEFAULT_READ_MAX_BYTES, 1, MAX_READ_MAX_BYTES);
    const { outDir } = this.ensureJail();
    const target = assertInsideDir(outDir, path.join(outDir, ...rel.split("/")));
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`Output file 'C:\\out\\${rel.replace(/\//g, "\\")}' does not exist`);
    }
    const raw = fs.readFileSync(target);
    const truncated = raw.byteLength > boundedMax;
    const slice = truncated ? raw.subarray(0, boundedMax) : raw;
    return {
      path: rel,
      guest_path: `C:\\out\\${rel.replace(/\//g, "\\")}`,
      byte_length: raw.byteLength,
      returned_bytes: slice.byteLength,
      truncated,
      encoding,
      sensitive_tainted: this.sensitiveTainted,
      content: encoding === "base64" ? slice.toString("base64") : slice.toString("utf8"),
    };
  }

  async publishOutput(relativePath, { label, mimeType, ladybirdMcpUrl } = {}) {
    const rel = sanitizeRelativePath(relativePath);
    const { outDir } = this.ensureJail();
    const target = assertInsideDir(outDir, path.join(outDir, ...rel.split("/")));
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`Output file 'C:\\out\\${rel.replace(/\//g, "\\")}' does not exist`);
    }
    const raw = fs.readFileSync(target);
    if (raw.byteLength > MAX_PUBLISH_BYTES) {
      throw new Error(`Output file 'C:\\out\\${rel.replace(/\//g, "\\")}' exceeds 3 MiB publish limit`);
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
      body: raw,
    });
    const respText = await resp.text().catch(() => "");
    if (!resp.ok) {
      throw new Error(`Ladybird MCP refused artifact publish (${resp.status}): ${respText}`);
    }
    return JSON.parse(respText);
  }

  async reset() {
    if (this.activeChild) {
      killChildTree(this.activeChild);
      this.activeChild = null;
    }
    if (this.jailDir) {
      fs.rmSync(this.jailDir, { recursive: true, force: true });
      this.jailDir = null;
    }
    this.mountedArtifacts.clear();
    this.inlineFiles.clear();
    this.sensitiveTainted = false;
    this.totalMountedBytes = 0;
    return {
      reset: true,
      network_enabled: false,
      host_fs_enabled: false,
      sensitive_tainted: false,
    };
  }
}
