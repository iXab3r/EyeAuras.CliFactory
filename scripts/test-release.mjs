import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// WHAT: Exercise the supported Cake release targets with a local repository and stubbed npm.
// HOW: Supply the Core and IPC archives, stage/download both, retain evidence, then verify the registry/release.
// IPC is a first publication (absent from the registry), so no stage list is requested for it.
test("Cake release targets preserve archive evidence and require owner approval", { timeout: 180_000 }, async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const temp = await mkdtemp(join(tmpdir(), "factory-release-test-"));
  const fixture = join(temp, "repository");
  const bins = join(temp, "bin");
  const log = join(temp, "calls.jsonl");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/token|^npm_config_/i.test(key)) delete env[key];
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = bins + delimiter + env[pathKey];
  env.STUB_LOG = log;
  env.NPM_TOKEN = "synthetic-stage-credential";
  env.NODE_AUTH_TOKEN = "synthetic-unwanted-credential";
  env.GITHUB_TOKEN = "synthetic-release-credential";
  env.SSH_CONNECTION_STRING = "synthetic-unrelated-credential";
  function run(tool, args, options = {}) {
    const result = spawnSync(tool, args, { cwd: fixture, env, encoding: "utf8", timeout: 120_000, windowsHide: true, ...options });
    assert.equal(result.status, 0, `${tool} failed: ${result.stdout}\n${result.stderr}`);
    return result.stdout.trim();
  }
  try {
    for (const path of [bins, join(temp, "nuget"), join(fixture, "build"), join(fixture, "packages/core"), join(fixture, "packages/ipc"), join(fixture, "output", "release")]) await mkdir(path, { recursive: true });
    for (const file of await readdir(join(root, "build"))) if (/\.(cs|csproj)$/.test(file)) await copyFile(join(root, "build", file), join(fixture, "build", file));
    await writeFile(join(fixture, ".gitignore"), "build/bin/\nbuild/obj/\noutput/\n");
    await writeFile(join(fixture, "packages/core/package.json"), JSON.stringify({ name: "@eyeauras/cli-factory", version: "0.1.0" }));
    const ipcPackage = { name: "@eyeauras/cli-factory-ipc", version: "0.1.0", dependencies: { "@eyeauras/cli-factory": "0.1.0" } };
    await writeFile(join(fixture, "packages/ipc/package.json"), JSON.stringify(ipcPackage));
    await writeFile(join(fixture, "package-lock.json"), JSON.stringify({ version: "0.1.0", packages: { "packages/core": { version: "0.1.0" },
      "packages/ipc": { version: "0.1.0", dependencies: { "@eyeauras/cli-factory": "0.1.0" } } } }));
    run("git", ["init", "--initial-branch=main"]);
    run("git", ["add", "."]);
    run("git", ["-c", "user.name=Synthetic Builder", "-c", "user.email=builder@example.invalid", "commit", "-m", "Synthetic release fixture"]);
    run("git", ["remote", "add", "origin", "."]);
    env.RELEASE_REVISION = run("git", ["rev-parse", "HEAD"]);
    const archive = (name, file) => { const bytes = Buffer.from(`synthetic tested archive of ${name}\n`);
      return { bytes, entry: { name, file, shasum: createHash("sha1").update(bytes).digest("hex"), integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") } }; };
    const archives = [archive("@eyeauras/cli-factory", "synthetic-core.tgz"), archive("@eyeauras/cli-factory-ipc", "synthetic-ipc.tgz")];
    const manifest = { version: "0.1.0", commit: env.RELEASE_REVISION, packages: archives.map(item => item.entry) };
    env.STUB_MANIFEST = join(fixture, "output", "release", "release-manifest.json");
    await writeFile(env.STUB_MANIFEST, JSON.stringify(manifest));
    for (const item of archives) await writeFile(join(fixture, "output", "release", item.entry.file), item.bytes);
    const stub = join(bins, "stub.mjs");
    await writeFile(stub, `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const [tool, ...invocation] = process.argv.slice(2);
const args = tool === 'npm' && invocation[0] === '--registry' ? invocation.slice(2) : invocation;
assert.equal(process.env.SSH_CONNECTION_STRING, undefined);
if (tool === 'npm') assert.deepEqual(invocation.slice(0, 2), ['--registry', 'https://registry.npmjs.org/']);
const manifestPath = ${JSON.stringify(env.STUB_MANIFEST)};
const m = JSON.parse(fs.readFileSync(manifestPath));
const byFile = file => m.packages.find(item => item.file === path.basename(file));
const byName = name => m.packages.find(item => item.name === name);
const stageId = name => name.endsWith('-ipc') ? '66666666-7777-4888-8999-aaaaaaaaaaaa' : '11111111-2222-4333-8444-555555555555';
assert.equal(process.env.SSH_CONNECTION_STRING, undefined);
assert.equal(process.env.NODE_AUTH_TOKEN, undefined);
assert.equal(process.env.GITHUB_TOKEN, undefined);
const stage = tool === 'npm' && args[0] === 'stage';
assert.equal(process.env.NPM_TOKEN, stage ? 'synthetic-stage-credential' : undefined);
if (tool === 'npm') {
  const config = fs.readFileSync(process.env.NPM_CONFIG_USERCONFIG, 'utf8');
  assert.equal(fs.readFileSync(process.env.NPM_CONFIG_GLOBALCONFIG,'utf8'),'');
  assert.equal(config, stage ? '//registry.npmjs.org/:_authToken=\${NPM_TOKEN}\\n' : '');
  assert.ok(!process.env.NPM_CONFIG_USERCONFIG.startsWith(path.dirname(manifestPath)));
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({tool, args, userconfig: process.env.NPM_CONFIG_USERCONFIG}) + '\\n');
if (tool === 'npm' && args[0] === 'publish') { assert.ok(args.includes('--dry-run')); assert.ok(byFile(args[1])); console.log('{}'); }
else if (tool === 'npm' && args[0] === 'stage' && args[1] === 'list') {
  // A package absent from the registry cannot have a stage; the driver must not ask.
  assert.equal(args[2], '@eyeauras/cli-factory');
  console.log(JSON.stringify(fs.existsSync(path.join(path.dirname(manifestPath), 'existing-stage')) ? [{version:m.version}] : []));
}
else if (tool === 'npm' && args[0] === 'stage' && args[1] === 'publish') { const p = byFile(args[2]); console.log(JSON.stringify({[p.name]: {...p, version: m.version, stageId: stageId(p.name)}})); }
else if (tool === 'npm' && args[0] === 'stage' && args[1] === 'download') {
  const receipt = JSON.parse(fs.readFileSync(path.join(path.dirname(manifestPath), 'release.json')));
  assert.equal(receipt.status, 'staged-unverified');
  const staged = receipt.packages.find(item => item.stageId === args[2]);
  assert.ok(staged, 'the receipt names the stage before its bytes are downloaded');
  if (fs.existsSync(path.join(path.dirname(manifestPath), 'corrupt-download'))) fs.writeFileSync('downloaded.tgz','synthetic wrong bytes');
  else fs.copyFileSync(path.join(path.dirname(manifestPath), byName(staged.name).file), 'downloaded.tgz');
}
else if (tool === 'npm' && ['ci','test'].includes(args[0])) {}
else if (tool === 'npm' && args[0] === 'run' && args[1] === 'browser:install') {}
else if (tool === 'npm' && args[0] === 'run' && args[1] === 'test:packages') {}
else if (tool === 'npm' && args[0] === 'view') console.log(JSON.stringify(args[1].endsWith('@0.1.0') ? {version: m.version, 'dist.integrity': byName(args[1].slice(0, -'@0.1.0'.length)).integrity} : m.version));
else if (tool === 'npm' && args[0] === 'run' && args[1] === 'test:registry') assert.deepEqual(args, ['run', 'test:registry', '--', m.version]);
else if (tool === 'curl' && args.at(-1).startsWith('https://registry.npmjs.org/')) {
  // Unauthenticated existence lookup: Core exists, IPC is a first publication.
  assert.ok(!args.includes('--header'));
  process.stdout.write(args.at(-1).endsWith('%2fcli-factory') ? '200' : '404');
}
else if (tool === 'curl') {
  const output = args[args.indexOf('--output') + 1];
  const headers = fs.readFileSync(args[args.indexOf('--header') + 1].slice(1), 'utf8');
  assert.ok(headers.startsWith('Authorization: Bearer synthetic-release-credential\\n'));
  if (args.at(-1).includes('/releases/tags/')) { fs.writeFileSync(output, '{}'); process.stdout.write('404'); }
  else { fs.writeFileSync(output, JSON.stringify({id: 123, assets: []})); process.stdout.write('201'); }
} else throw new Error('Unexpected release operation: ' + tool + ' ' + args.join(' '));
`);
    for (const tool of ["npm", "curl"]) {
      const path = join(bins, tool + (process.platform === "win32" ? ".cmd" : ""));
      await writeFile(path, process.platform === "win32" ? `@"${process.execPath}" "${stub}" ${tool} %*\r\n` : `#!/bin/sh\nexec '${process.execPath}' '${stub}' ${tool} "$@"\n`);
      await chmod(path, 0o755);
    }
    // Restore only from the already-cached Cake packages, without network sources.
    run("dotnet", ["build", "build", "--source", join(temp, "nuget"), "--nologo"]);
    const driver = [join(fixture, "build", "bin", "Debug", "net10.0", "Build.dll")];
    const home = join(temp, "ambient-home");
    await mkdir(home);
    await writeFile(join(home, ".npmrc"), "registry=https://ambient-marker.invalid/\n");
    env.HOME = home;
    await mkdir(join(fixture,"scripts"));
    await writeFile(join(fixture,"scripts/test-release.mjs"), "import assert from 'node:assert/strict';assert.equal(process.env.SSH_CONNECTION_STRING,undefined);\n");
    run("git",["add","scripts"]);
    run("git",["-c","user.name=Synthetic Builder","-c","user.email=builder@example.invalid","commit","-m","Verification fixture"]);
    env.RELEASE_REVISION = run("git",["rev-parse","HEAD"]);
    manifest.commit = env.RELEASE_REVISION;
    await writeFile(env.STUB_MANIFEST,JSON.stringify(manifest));

    // WHAT: Regression: Stage --dry-run skipped cleanliness checks but still created a stage.
    // HOW: Run that exact Cake entrypoint and require rejection before npm is invoked.
    // Retain the template's focused regression for the live staging boundary.
    const dryStage = spawnSync("dotnet", [...driver, "--target", "Stage", "--exclusive", "--release-version", "0.1.0", "--dry-run"],
      { cwd: fixture, env, encoding: "utf8", timeout: 30_000, windowsHide: true });
    assert.notEqual(dryStage.status, 0, "Stage --dry-run must not create a live stage.");
    await assert.rejects(readFile(log));
    for (const [target, status] of [["DryRun", "dry-run-verified"], ["Release", "dry-run-verified"], ["Stage", "awaiting-2fa-approval"], ["VerifyRegistry", "published-verified"]]) {
      run("dotnet", [...driver, "--target", target, "--exclusive", "--release-version", "0.1.0", ...(["DryRun", "Release"].includes(target) ? ["--dry-run"] : [])]);
      const receipt = JSON.parse(await readFile(join(fixture, "output", "release", "release.json"), "utf8"));
      assert.equal(receipt.status, status);
      assert.equal(receipt.revision, manifest.commit);
      assert.deepEqual(receipt.packages.map(item => [item.name, item.integrity]), manifest.packages.map(item => [item.name, item.integrity]));
      if (target === "Stage") assert.deepEqual(receipt.packages.map(item => item.stageId), ["11111111-2222-4333-8444-555555555555", "66666666-7777-4888-8999-aaaaaaaaaaaa"]);
    }
    const receiptPath = join(fixture, "output", "release", "release.json");
    const rejectTarget = (target, extra = []) => {
      const result = spawnSync("dotnet", [...driver, "--target", target, "--exclusive", "--release-version", "0.1.0", ...extra],
        { cwd: fixture, env, encoding: "utf8", timeout: 30000, windowsHide: true });
      assert.notEqual(result.status, 0, target + " must reject invalid release evidence.");
    };
    // Guard failures cannot reach npm, even through Cake --exclusive recovery.
    const previousCalls = await readFile(log, "utf8");
    const originalRevision = env.RELEASE_REVISION;
    env.RELEASE_REVISION = originalRevision.slice(0, 7);
    rejectTarget("DryRun", ["--dry-run"]);
    env.RELEASE_REVISION = originalRevision;
    await writeFile(join(fixture, "untracked-marker"), "synthetic dirty source");
    rejectTarget("Stage");
    await rm(join(fixture, "untracked-marker"));
    // IPC must pin the exact Core version released beside it.
    await writeFile(join(fixture, "packages/ipc/package.json"), JSON.stringify({ ...ipcPackage, dependencies: { "@eyeauras/cli-factory": "0.0.9" } }));
    rejectTarget("DryRun", ["--dry-run"]);
    await writeFile(join(fixture, "packages/ipc/package.json"), JSON.stringify(ipcPackage));
    // Evidence must cover exactly the release set, Core first.
    await writeFile(env.STUB_MANIFEST, JSON.stringify({ ...manifest, packages: [...manifest.packages].reverse() }));
    rejectTarget("DryRun", ["--dry-run"]);
    await writeFile(env.STUB_MANIFEST, JSON.stringify({ ...manifest, packages: manifest.packages.slice(0, 1) }));
    rejectTarget("DryRun", ["--dry-run"]);
    await writeFile(env.STUB_MANIFEST, JSON.stringify(manifest));
    assert.equal(await readFile(log, "utf8"), previousCalls);
    const existingMarker = join(fixture, "output", "release", "existing-stage");
    await writeFile(existingMarker, "synthetic existing stage");
    rejectTarget("Stage");
    await rm(existingMarker);
    const corruptMarker = join(fixture, "output", "release", "corrupt-download");
    await writeFile(corruptMarker, "synthetic corruption");
    rejectTarget("Stage");
    await rm(corruptMarker);
    const failedReceipt = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.equal(failedReceipt.status, "staged-unverified");
    // The corrupt Core download stops before IPC is staged; Core keeps its stage ID.
    assert.deepEqual(failedReceipt.packages.map(item => item.stageId), ["11111111-2222-4333-8444-555555555555", null]);
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(calls.some(call => call.args.slice(0, 2).join(" ") === "stage download"));
    // Stage: Core and IPC; the corrupt run: Core only; the existing-stage run: none.
    assert.equal(calls.filter(call => call.args.slice(0, 2).join(" ") === "stage publish").length, 3);
    assert.equal(calls.filter(call => call.tool === "npm" && call.args[0] === "publish").length, 4, "DryRun and Release dry-run both archives");
    for (const call of calls) {
      if (call.tool === "npm" && call.args[0] === "publish") assert.ok(call.args.includes("--dry-run"));
      if (call.userconfig) await assert.rejects(readFile(call.userconfig));
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("TeamCity bootstrap excludes unrelated credentials and ambient npm settings", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const temp = await mkdtemp(join(tmpdir(), "factory-bootstrap-test-"));
  try {
    const bins = join(temp,"bin"); await mkdir(bins); await mkdir(join(temp,"build"));
    await copyFile(join(root,"build/teamcity.sh"),join(temp,"build/teamcity.sh"));
    await mkdir(join(temp,"packages/core"), {recursive:true});
    await writeFile(join(temp,"packages/core/package.json"),JSON.stringify({version:"0.1.0"}));
    await writeFile(join(temp,"package.json"),JSON.stringify({version:"0.1.0",packageManager:"npm@11.21.1"}));
    await writeFile(join(temp,".npmrc"),"");
    const log = join(temp,"bootstrap.jsonl");
    const stub = join(bins,"stub.mjs");
    await writeFile(stub,`import assert from 'node:assert/strict';import fs from 'node:fs';
const [tool,...args]=process.argv.slice(2);
assert.equal(process.env.SSH_CONNECTION_STRING,undefined);
assert.equal(process.env.NPM_TOKEN,undefined);assert.equal(process.env.GITHUB_TOKEN,undefined);
assert.equal(fs.readFileSync(process.env.NPM_CONFIG_USERCONFIG,'utf8'),'');
assert.equal(fs.readFileSync(process.env.NPM_CONFIG_GLOBALCONFIG,'utf8'),'');
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({tool,args})+'\\n');
if(tool==='curl')fs.writeFileSync(args[args.indexOf('-o')+1],'#!/bin/sh\\nexit 0\\n');
`);
    for(const tool of ["curl","npm","dotnet","apt-get"]) {
      const file = join(bins,tool);await writeFile(file,`#!/bin/sh\nexec '${process.execPath}' '${stub}' '${tool}' "$@"\n`);await chmod(file,0o755);
    }
    const result = spawnSync("bash",["build/teamcity.sh"],{cwd:temp,encoding:"utf8",timeout:30000,
      env:{...process.env,PATH:bins+delimiter+process.env.PATH,RELEASE_MODE:"--verify-only",SSH_CONNECTION_STRING:"synthetic-unrelated",NPM_TOKEN:"synthetic-stage",GITHUB_TOKEN:"synthetic-release"}});
    assert.equal(result.status,0,result.stderr);
    const calls=(await readFile(log,"utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(calls.map(x=>x.tool),["curl","apt-get","apt-get","npm","dotnet"]);
  } finally {await rm(temp,{recursive:true,force:true});}
});
