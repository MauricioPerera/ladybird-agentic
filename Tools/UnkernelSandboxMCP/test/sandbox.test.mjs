import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { isSensitiveInputPath, pathContainsPath, wrapReadOnlyInputFs } from "../sandbox.mjs";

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
