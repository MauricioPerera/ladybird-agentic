import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { isSensitiveInputPath, pathContainsPath, UnkernelSandbox, wrapReadOnlyInputFs } from "../sandbox.mjs";

test("input path policy recognizes parent mounts and sensitive descendants", () => {
  const root = path.parse(process.cwd()).root;
  const home = path.join(root, "home", "alice");

  assert.equal(pathContainsPath(path.dirname(home), home), true);
  assert.equal(pathContainsPath(home, home), true);
  assert.equal(pathContainsPath(path.join(root, "home", "bob"), home), false);

  assert.equal(isSensitiveInputPath("/alice/.ssh/id_rsa"), true);
  assert.equal(isSensitiveInputPath("/alice/.AWS/credentials"), true);
  assert.equal(isSensitiveInputPath("/alice/AppData/Roaming/token"), true);
  assert.equal(isSensitiveInputPath("/alice/Ladybird/Profiles/Default/cookies"), true);
  assert.equal(isSensitiveInputPath("/datasets/../alice/.ssh/id_rsa"), true);
  assert.equal(isSensitiveInputPath("/datasets/public/report.csv"), false);
  assert.equal(isSensitiveInputPath("/datasets/myappdata/report.csv"), false);
});

test("read-only input wrapper blocks direct sensitive access and preserves ordinary reads", async () => {
  const calls = [];
  const innerFs = {
    async getattr(p) {
      calls.push(["getattr", p]);
      return { type: "file", mode: 0o666, size: 12 };
    },
    async readdir(p) {
      calls.push(["readdir", p]);
      return [
        { name: "report.csv", type: "file" },
        { name: ".env", type: "file" },
        { name: ".ssh", type: "dir" },
        { name: "AppData", type: "dir" },
        { name: "linked", type: "symlink" },
      ];
    },
    async open(p, flags) {
      calls.push(["open", p, flags]);
      return { path: p };
    },
    statfs() {
      return {};
    },
  };
  const inputFs = wrapReadOnlyInputFs(innerFs);

  await assert.rejects(() => inputFs.getattr("/alice/.ssh/id_rsa"), /Sensitive and hidden paths/);
  await assert.rejects(() => inputFs.open("/alice/.ssh/id_rsa", { read: true }), /Sensitive and hidden paths/);
  await assert.rejects(() => inputFs.readdir("/alice/AppData"), /Sensitive and hidden paths/);
  await assert.rejects(
    () => inputFs.open("/alice/Ladybird/Profiles/Default/cookies", { read: true }),
    /Sensitive and hidden paths/,
  );
  assert.deepEqual(calls, []);

  const attr = await inputFs.getattr("/datasets/report.csv");
  assert.equal(attr.mode, 0o444);
  assert.deepEqual(await inputFs.readdir("/datasets"), [{ name: "report.csv", type: "file" }]);
  assert.deepEqual(await inputFs.open("/datasets/report.csv", { read: true }), { path: "/datasets/report.csv" });
  assert.deepEqual(calls.at(-1), [
    "open",
    "/datasets/report.csv",
    { read: true, write: false, truncate: false },
  ]);
});

test("the output filesystem rejects writes beyond its byte quota", () => {
  const sandbox = new UnkernelSandbox({
    outMaxBytes: 8,
    outMaxEntries: 4,
    outMaxFiles: 4,
    outInventoryBytes: 256,
  });

  sandbox.outFs.writeFile("/allowed.bin", new Uint8Array(8));
  assert.throws(() => sandbox.outFs.writeFile("/rejected.bin", new Uint8Array(1)), /ENOSPC.*byte limit/);
  assert.deepEqual(sandbox.listOutFiles(), [{ path: "allowed.bin", size: 8 }]);
  assert.equal(sandbox.readOutput("allowed.bin").byte_length, 8);
});

test("the output filesystem rejects entries beyond its inode quota", () => {
  const sandbox = new UnkernelSandbox({
    outMaxBytes: 64,
    outMaxEntries: 2,
    outMaxFiles: 2,
    outInventoryBytes: 256,
  });

  sandbox.outFs.writeFile("/one", new Uint8Array(1));
  sandbox.outFs.writeFile("/two", new Uint8Array(1));
  assert.throws(() => sandbox.outFs.writeFile("/three", new Uint8Array(1)), /ENOSPC.*entry limit/);
  assert.deepEqual(sandbox.listOutFiles(), [
    { path: "one", size: 1 },
    { path: "two", size: 1 },
  ]);
});

test("symlink creation respects the output entry quota before modifying the filesystem", () => {
  const sandbox = new UnkernelSandbox({ outMaxBytes: 64, outMaxEntries: 2, outMaxFiles: 2 });
  sandbox.outFs.writeFile("/report.txt", "ok");
  sandbox.outFs.symlink("/report-link", "/report.txt");
  assert.equal(sandbox.outFs.readlink("/report-link"), "/report.txt");

  const entries = sandbox.outFs.list("/");
  assert.throws(() => sandbox.outFs.symlink("/extra-link", "/report.txt"), {
    code: "ENOSPC",
    message: /entry limit/,
  });
  assert.deepEqual(sandbox.outFs.list("/"), entries);

  sandbox.outFs.remove("/report-link", false);
  sandbox.outFs.symlink("/replacement-link", "/report.txt");
  assert.equal(sandbox.outFs.readlink("/replacement-link"), "/report.txt");
});

test("output file descriptors share the byte quota", () => {
  const sandbox = new UnkernelSandbox({ outMaxBytes: 8 });
  const file = sandbox.outFs.create("/report.bin", 0o644);
  try {
    assert.equal(file.write(0, new Uint8Array(4)), 4);
    sandbox.outFs.rename("/report.bin", "/final.bin");
    file.setattr({ size: 8 });
    assert.throws(() => file.write(8, new Uint8Array(1)), { code: "ENOSPC" });
    assert.throws(() => file.setattr({ size: 9 }), { code: "ENOSPC" });
    assert.deepEqual(sandbox.listOutFiles(), [{ path: "final.bin", size: 8 }]);
    assert.equal(file.write(7, new Uint8Array([1])), 1);
    assert.deepEqual(file.read(7, 1), new Uint8Array([1]));
  } finally {
    file.close();
  }
});

test("retained output storage counts until the file has been removed and closed", () => {
  const sandbox = new UnkernelSandbox({ outMaxBytes: 8, outMaxEntries: 2, outMaxFiles: 2 });
  sandbox.outFs.writeFile("/first.bin", new Uint8Array(8));
  const file = sandbox.outFs.open("/first.bin", { read: true, write: true, truncate: true, append: false });
  try {
    assert.equal(file.getattr().size, 0);
    assert.throws(() => sandbox.outFs.writeFile("/second.bin", new Uint8Array(1)), { code: "ENOSPC" });
    sandbox.outFs.remove("/first.bin", false);
    assert.throws(() => sandbox.outFs.writeFile("/second.bin", new Uint8Array(1)), { code: "ENOSPC" });
  } finally {
    file.close();
  }
  sandbox.outFs.writeFile("/second.bin", new Uint8Array(8));
  assert.deepEqual(sandbox.listOutFiles(), [{ path: "second.bin", size: 8 }]);
});

test("output inventories fail closed instead of returning oversized JSON", () => {
  const sandbox = new UnkernelSandbox({
    outMaxBytes: 64,
    outMaxEntries: 4,
    outMaxFiles: 4,
    outInventoryBytes: 32,
  });

  sandbox.outFs.writeFile("/a-long-output-name", new Uint8Array(1));
  assert.throws(() => sandbox.listOutFiles(), /inventory exceeds 32 serialized bytes/);
  assert.equal(sandbox.readOutput("a-long-output-name").content, "\0");
});
