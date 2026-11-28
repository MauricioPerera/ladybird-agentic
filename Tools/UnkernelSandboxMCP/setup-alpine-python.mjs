#!/usr/bin/env node
/**
 * One-time online provisioning script for UnkernelSandboxMCP.
 *
 * Downloads the official Alpine Linux EROFS image, creates a persistent kwdata
 * ext4 image inside Unkernel's cache directory (~/.cache/unkernel/sandbox-alpine-python.img),
 * installs `python3` via `apk`, syncs, and shuts down cleanly.
 *
 * Once created, `server.mjs` attaches this disk with `{ snapshot: true }` (in-memory
 * CoW overlay) while running completely OFFLINE (`net` disabled).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bundledBoot,
  bundledKernelUrl,
  createImageFromKwsparse,
  createKernel,
  defaultCacheDir,
  directBackend,
  fetchDistro,
  loadKernelModule,
  openDisk,
} from "unkernel/node";

function parseArgs(argv) {
  let force = false;
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--force") {
      force = true;
    } else if (argv[i] === "--out" && argv[i + 1]) {
      outPath = path.resolve(argv[++i]);
    }
  }
  return { force, outPath };
}

async function main() {
  if (typeof WebAssembly.Suspending !== "function" || typeof WebAssembly.promising !== "function") {
    throw new Error("Node 24 requires --experimental-wasm-jspi to run setup-alpine-python.mjs");
  }

  const { force, outPath } = parseArgs(process.argv.slice(2));
  const cacheDir = defaultCacheDir();
  fs.mkdirSync(cacheDir, { recursive: true });
  const diskPath = outPath || path.join(cacheDir, "sandbox-alpine-python.img");

  if (fs.existsSync(diskPath)) {
    if (!force) {
      console.log(`Alpine+Python disk already exists at: ${diskPath}`);
      console.log(`Use --force to rebuild. Set:`);
      console.log(`  UNKERNEL_DISTRO=alpine`);
      console.log(`  UNKERNEL_DATA_DISK=${diskPath}`);
      return;
    }
    fs.rmSync(diskPath, { force: true });
    fs.rmSync(`${diskPath}.kwsnap`, { force: true });
  }

  console.log("Fetching Alpine distro image...");
  const alpineErofs = await fetchDistro("alpine");
  console.log(`Alpine distro cached at: ${alpineErofs}`);

  console.log("Creating kwdata ext4 disk template...");
  const wasmBytes = fs.readFileSync(fileURLToPath(bundledKernelUrl));
  const mod = await loadKernelModule(wasmBytes);
  const boot = bundledBoot(mod);
  if (!boot.datadisk) {
    throw new Error("Bundled unkernel.wasm did not include a datadisk template");
  }
  await createImageFromKwsparse(diskPath, boot.datadisk);
  const disk = await openDisk(diskPath, { readOnly: false, snapshot: false });

  console.log("Booting Alpine with temporary online net to install python3...");
  const vm = await createKernel({
    distro: alpineErofs,
    disks: [disk],
    net: directBackend(),
    memoryMiB: 512,
  });

  try {
    const res = await vm.exec("sh", ["-c", "apk update && apk add --no-cache python3 && python3 --version"], {
      user: "root",
      env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
    });
    process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.exitCode !== 0) {
      throw new Error(`apk install failed with exitCode=${res.exitCode}`);
    }
    const synced = await vm.sync({ timeout: 10_000 });
    console.log(`Disk synced: ${synced}`);
    await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
    await Promise.race([vm.exited, new Promise((r) => setTimeout(r, 3000))]);
  } finally {
    await vm.stop().catch(() => {});
    disk.close();
  }

  console.log(`\nProvisioning complete!`);
  console.log(`UNKERNEL_DISTRO=alpine`);
  console.log(`UNKERNEL_DATA_DISK=${diskPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
