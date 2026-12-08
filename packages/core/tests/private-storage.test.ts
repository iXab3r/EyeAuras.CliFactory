import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { privateDirectory } from "../src/private-storage.js";

test("POSIX private storage creates and repairs a directory owned by the caller", {
  skip: process.platform === "win32",
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "factory-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "runtime");
  await privateDirectory(path);
  assert.equal((await stat(path)).mode & 0o7777, 0o700);
  await chmod(path, 0o750);
  await privateDirectory(path);
  assert.equal((await stat(path)).mode & 0o7777, 0o700);
  const link = join(root, "link");
  await symlink(path, link);
  await assert.rejects(privateDirectory(link), /directory owned by the current user/);
});

test("a macOS sandbox can use an already private directory when chmod is denied", {
  skip: process.platform !== "darwin",
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-sandbox-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "runtime");
  await mkdir(path, { mode: 0o700 });
  const moduleUrl = new URL("../src/private-storage.js", import.meta.url).href;
  const policy = `(version 1)(allow default)(deny file-write-mode (literal ${JSON.stringify(path)}))`;
  const prepare = () => promisify(execFile)("/usr/bin/sandbox-exec", [
    "-p", policy, process.execPath, "--input-type=module", "-e",
    `import { privateDirectory } from ${JSON.stringify(moduleUrl)}; await privateDirectory(process.argv[1]);`,
    path,
  ]);
  await prepare();
  await chmod(path, 0o750);
  await assert.rejects(prepare(), /EPERM/);
});
