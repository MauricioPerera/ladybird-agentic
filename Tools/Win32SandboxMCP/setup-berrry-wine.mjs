#!/usr/bin/env node
/**
 * Setup helper for Tools/Win32SandboxMCP.
 *
 * Clones MIT-licensed vgrichina/berrry-wine into gitignored ./vendor/berrry-wine,
 * installs production Node dependencies, creates the `binaries` -> `test/binaries`
 * link expected by test/run.js, and compiles `build/wine-assembly.wasm` via
 * Berrry Wine's pure-JS WAT compiler (no bash or C++ toolchain required).
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDOR_ROOT = path.join(HERE, "vendor");
const TARGET_DIR = path.join(VENDOR_ROOT, "berrry-wine");
const REPO_URL = "https://github.com/vgrichina/berrry-wine.git";
const BERRRY_WINE_COMMIT = "d7115d7b8b5b5cf248f6a32d9266e4c712d6ca81";

function run(cmd, args, cwd) {
    const res = spawnSync(cmd, args, {
        cwd,
        stdio: "inherit",
        shell: false,
    });
    if (res.error) {
        throw res.error;
    }
    if (res.status !== 0) {
        throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
    }
}

function verifyRevision(checkout) {
    const revision = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: checkout,
        encoding: "utf8",
    }).trim();
    if (revision !== BERRRY_WINE_COMMIT) {
        throw new Error(
            `Berrry Wine checkout at ${checkout} is at ${revision}; expected ${BERRRY_WINE_COMMIT}. ` +
                "Run npm run setup -- --force to replace it."
        );
    }
}

function fetchPinnedRevision() {
    const staging = fs.mkdtempSync(path.join(VENDOR_ROOT, "berrry-wine-"));
    try {
        run("git", ["init", "--quiet"], staging);
        run("git", ["config", "core.autocrlf", "false"], staging);
        run("git", ["remote", "add", "origin", REPO_URL], staging);
        run("git", ["fetch", "--depth", "1", "--no-tags", "origin", BERRRY_WINE_COMMIT], staging);
        run("git", ["checkout", "--detach", "--quiet", BERRRY_WINE_COMMIT], staging);
        verifyRevision(staging);
        fs.renameSync(staging, TARGET_DIR);
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

function main() {
    const args = new Set(process.argv.slice(2));
    const force = args.has("--force");

    fs.mkdirSync(VENDOR_ROOT, { recursive: true });

    if (force && fs.existsSync(TARGET_DIR)) {
        fs.rmSync(TARGET_DIR, { recursive: true, force: true });
    }

    if (!fs.existsSync(TARGET_DIR)) {
        console.log(`[setup] Fetching Berrry Wine at ${BERRRY_WINE_COMMIT} from ${REPO_URL}...`);
        fetchPinnedRevision();
    } else {
        verifyRevision(TARGET_DIR);
        console.log(`[setup] Using existing checkout at ${TARGET_DIR}`);
        const cacheWatPath = path.join(TARGET_DIR, "src", "04-cache.wat");
        const needsLfReset = force || (fs.existsSync(cacheWatPath) && fs.readFileSync(cacheWatPath).includes("\r\n"));
        if (needsLfReset) {
            run("git", ["-C", TARGET_DIR, "config", "core.autocrlf", "false"], TARGET_DIR);
            run("git", ["-C", TARGET_DIR, "read-tree", "--empty"], TARGET_DIR);
            run("git", ["-C", TARGET_DIR, "reset", "--hard", "HEAD"], TARGET_DIR);
        }
    }

    const nodeModulesDir = path.join(TARGET_DIR, "node_modules");
    if (force || !fs.existsSync(nodeModulesDir)) {
        console.log("[setup] Installing production dependencies (npm ci --omit=dev)...");
        if (process.platform === "win32") {
            const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
            if (fs.existsSync(npmCli)) {
                run(process.execPath, [npmCli, "ci", "--omit=dev"], TARGET_DIR);
            } else {
                run(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm.cmd", "ci", "--omit=dev"], TARGET_DIR);
            }
        } else {
            run("npm", ["ci", "--omit=dev"], TARGET_DIR);
        }
    } else {
        console.log("[setup] Production dependencies already installed; skipping npm ci.");
    }

    const testBinaries = path.join(TARGET_DIR, "test", "binaries");
    const binariesLink = path.join(TARGET_DIR, "binaries");
    if (fs.existsSync(testBinaries) && !fs.existsSync(binariesLink)) {
        console.log("[setup] Linking binaries -> test/binaries...");
        const linkType = process.platform === "win32" ? "junction" : "dir";
        fs.symlinkSync(testBinaries, binariesLink, linkType);
    }

    const buildDir = path.join(TARGET_DIR, "build");
    fs.mkdirSync(buildDir, { recursive: true });
    const wasmPath = path.join(buildDir, "wine-assembly.wasm");

    if (force || !fs.existsSync(wasmPath)) {
        console.log("[setup] Concatenating WAT sources (tools/concat-wat.js)...");
        run(process.execPath, ["tools/concat-wat.js"], TARGET_DIR);

        console.log("[setup] Compiling Win32/x86 WAT -> Wasm (tools/build-compile-wat.js)...");
        run(process.execPath, ["--max-old-space-size=384", "tools/build-compile-wat.js"], TARGET_DIR);
    } else {
        console.log("[setup] Compiled Wasm runtime already present; skipping WAT build.");
    }

    if (!fs.existsSync(wasmPath)) {
        throw new Error(`Expected compiled Wasm runtime missing at ${wasmPath}`);
    }

    if (process.platform === "win32") {
        // On Windows, Node's net.Server.listen() requires a Named Pipe (\\.\pipe\...)
        // rather than a filesystem UNIX-domain socket path inside os.tmpdir().
        const desktopJsPath = path.join(TARGET_DIR, "lib", "process-desktop.js");
        if (fs.existsSync(desktopJsPath)) {
            const src = fs.readFileSync(desktopJsPath, "utf8");
            const target = "endpoint = { path: path.join(this.directory, 'socket'), token: randomUUID() };";
            const replacement =
                "const pipeName = process.platform === 'win32' ? `\\\\\\\\.\\\\pipe\\\\wine-desktop-${randomUUID()}` : path.join(this.directory, 'socket');\n" +
                "      endpoint = { path: pipeName, token: randomUUID() };";
            if (src.includes(target)) {
                fs.writeFileSync(desktopJsPath, src.replace(target, replacement), "utf8");
                console.log("[setup] Patched lib/process-desktop.js for Windows named pipes.");
            }
        }

        const eventAuthPath = path.join(TARGET_DIR, "lib", "named-event-authority.js");
        if (fs.existsSync(eventAuthPath)) {
            const src = fs.readFileSync(eventAuthPath, "utf8");
            const target =
                "this.endpoint = Object.freeze({ path: path.join(this.directory, 'socket'), token: randomUUID() });";
            const replacement =
                "const eventSock = process.platform === 'win32' ? `\\\\\\\\.\\\\pipe\\\\wine-event-${randomUUID()}` : path.join(this.directory, 'socket');\n" +
                "    this.endpoint = Object.freeze({ path: eventSock, token: randomUUID() });";
            if (src.includes(target)) {
                fs.writeFileSync(eventAuthPath, src.replace(target, replacement), "utf8");
                console.log("[setup] Patched lib/named-event-authority.js for Windows named pipes.");
            }
        }

        const childObsPath = path.join(TARGET_DIR, "lib", "cli-child-observation.js");
        if (fs.existsSync(childObsPath)) {
            const src = fs.readFileSync(childObsPath, "utf8");
            const target = "  const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8');";
            const guard =
                "  if(process.platform==='win32'){\n" +
                "    try{process.kill(pid,0);}catch{check(false,'dead process');}\n" +
                "    return {pid,startToken:String(pid),bootId:'win32'};\n" +
                "  }\n";
            if (!src.includes("process.platform==='win32'") && src.includes(target)) {
                fs.writeFileSync(childObsPath, src.replace(target, guard + target), "utf8");
                console.log("[setup] Patched lib/cli-child-observation.js for Windows PID check.");
            }
        }
    }

    const stat = fs.statSync(wasmPath);
    console.log(`[setup] Ready: ${wasmPath} (${stat.size} bytes)`);
}

main();
