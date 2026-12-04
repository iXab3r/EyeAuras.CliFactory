import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const CORE = "@eyeauras/cli-factory", IPC = "@eyeauras/cli-factory-ipc";
const CORE_STAGE = "11111111-2222-4333-8444-555555555555", IPC_STAGE = "66666666-7777-4888-8999-aaaaaaaaaaaa";

// WHAT: Exercise the supported Cake release targets with a local repository and stubbed npm/curl.
// HOW: Supply the Core and IPC archives; marker files in output/release steer the stub through
// first publication, the normal path, partial stages and registry mismatches. No network is used.
test("Cake release targets preserve archive evidence and require owner approval", { timeout: 600_000 }, async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const temp = await mkdtemp(join(tmpdir(), "factory-release-test-"));
  const fixture = join(temp, "repository");
  const release = join(fixture, "output", "release");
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
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const marker = name => writeFile(join(release, name), "synthetic marker");
  const unmark = name => rm(join(release, name), { force: true });
  const receipt = async () => JSON.parse(await readFile(join(release, "release.json"), "utf8"));
  const packages = {
    "packages/core": { name: CORE, version: "0.1.0" },
    "packages/ipc": { name: IPC, version: "0.1.0", scripts: { build: "generate && compile" },
      repository: { type: "git", url: "git+https://example.invalid/synthetic.git" }, dependencies: { [CORE]: "0.1.0" } },
    "integrations/example": { name: "synthetic-example", version: "0.1.0", dependencies: { [CORE]: "0.1.0" },
      devDependencies: { [IPC]: "0.1.0" }, peerDependencies: { [CORE]: "0.1.0" }, optionalDependencies: { [IPC]: "0.1.0" } },
  };
  const kinds = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  const lockOf = all => ({ version: "0.1.0", packages: Object.fromEntries(Object.entries(all).map(([path, pkg]) =>
    [path, { version: pkg.version, ...Object.fromEntries(kinds.filter(kind => pkg[kind]).map(kind => [kind, pkg[kind]])) }])) });
  const writePackages = async (all = packages, lock = lockOf(all)) => {
    for (const [path, pkg] of Object.entries(all)) await writeFile(join(fixture, path, "package.json"), JSON.stringify(pkg));
    await writeFile(join(fixture, "package-lock.json"), JSON.stringify(lock));
  };
  try {
    for (const path of [bins, join(temp, "nuget"), join(fixture, "build"), ...Object.keys(packages).map(path => join(fixture, path)), release]) await mkdir(path, { recursive: true });
    for (const file of await readdir(join(root, "build"))) if (/\.(cs|csproj)$/.test(file)) await copyFile(join(root, "build", file), join(fixture, "build", file));
    await writeFile(join(fixture, ".gitignore"), "build/bin/\nbuild/obj/\noutput/\n");
    await writePackages();
    run("git", ["init", "--initial-branch=main"]);
    run("git", ["add", "."]);
    run("git", ["-c", "user.name=Synthetic Builder", "-c", "user.email=builder@example.invalid", "commit", "-m", "Synthetic release fixture"]);
    run("git", ["remote", "add", "origin", "."]);
    env.RELEASE_REVISION = run("git", ["rev-parse", "HEAD"]);
    const archive = (name, file) => { const bytes = Buffer.from(`synthetic tested archive of ${name}\n`);
      return { bytes, entry: { name, file, shasum: createHash("sha1").update(bytes).digest("hex"), integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") } }; };
    const archives = [archive(CORE, "synthetic-core.tgz"), archive(IPC, "synthetic-ipc.tgz")];
    const manifest = { version: "0.1.0", commit: env.RELEASE_REVISION, packages: archives.map(item => item.entry) };
    env.STUB_MANIFEST = join(release, "release-manifest.json");
    await writeFile(env.STUB_MANIFEST, JSON.stringify(manifest));
    for (const item of archives) await writeFile(join(release, item.entry.file), item.bytes);
    const stub = join(bins, "stub.mjs");
    await writeFile(stub, `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const [tool, ...invocation] = process.argv.slice(2);
const args = tool === 'npm' && invocation[0] === '--registry' ? invocation.slice(2) : invocation;
if (tool === 'npm') assert.deepEqual(invocation.slice(0, 2), ['--registry', 'https://registry.npmjs.org/']);
const manifestPath = ${JSON.stringify(env.STUB_MANIFEST)};
const dir = path.dirname(manifestPath);
const has = name => fs.existsSync(path.join(dir, name));
const m = JSON.parse(fs.readFileSync(manifestPath));
const short = name => name.endsWith('-ipc') ? 'ipc' : 'core';
const byFile = file => m.packages.find(item => item.file === path.basename(file));
const byName = name => m.packages.find(item => item.name === name);
const stageId = name => short(name) === 'ipc' ? '${IPC_STAGE}' : '${CORE_STAGE}';
const fail = (code, message) => { process.stderr.write('npm error code ' + code + '\\nnpm error ' + message + '\\n'); process.exit(1); };
assert.equal(process.env.SSH_CONNECTION_STRING, undefined);
assert.equal(process.env.NODE_AUTH_TOKEN, undefined);
assert.equal(process.env.GITHUB_TOKEN, undefined);
const stage = tool === 'npm' && args[0] === 'stage';
assert.equal(process.env.NPM_TOKEN, stage ? 'synthetic-stage-credential' : undefined);
if (tool === 'npm') {
  const config = fs.readFileSync(process.env.NPM_CONFIG_USERCONFIG, 'utf8');
  assert.equal(fs.readFileSync(process.env.NPM_CONFIG_GLOBALCONFIG,'utf8'),'');
  assert.equal(config, stage ? '//registry.npmjs.org/:_authToken=\${NPM_TOKEN}\\n' : '');
  assert.ok(!process.env.NPM_CONFIG_USERCONFIG.startsWith(dir));
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({tool, args, userconfig: process.env.NPM_CONFIG_USERCONFIG}) + '\\n');
if (tool === 'npm' && args[0] === 'publish') { assert.ok(args.includes('--dry-run')); assert.ok(byFile(args[1])); console.log('{}'); }
else if (tool === 'npm' && args[0] === 'stage' && args[1] === 'list') {
  const s = short(args[2]);
  if (has('list-fails-' + s)) fail('E500', 'synthetic registry failure');
  if (has('existing-stage-' + s)) console.log(JSON.stringify([{ version: m.version, stageId: 'existing-' + s }]));
  else if (s === 'ipc' && !has('ipc-published')) fail('E404', '404 Not Found - synthetic first publication');
  else console.log('[]');
}
else if (tool === 'npm' && args[0] === 'stage' && args[1] === 'publish') {
  const p = byFile(args[2]);
  if (has('fail-publish-' + short(p.name))) fail('E403', 'synthetic permission failure');
  const integrity = has('bad-metadata-' + short(p.name)) ? 'sha512-synthetic-other' : p.integrity;
  console.log(JSON.stringify({[p.name]: {...p, integrity, version: m.version, stageId: stageId(p.name)}}));
}
else if (tool === 'npm' && args[0] === 'stage' && args[1] === 'download') {
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'release.json')));
  assert.equal(receipt.status, 'staged-unverified');
  const staged = receipt.packages.find(item => item.stageId === args[2]);
  assert.ok(staged, 'the receipt names the stage before its bytes are downloaded');
  assert.equal(staged.state, 'staged-unverified');
  if (has('corrupt-download-' + short(staged.name))) fs.writeFileSync('downloaded.tgz','synthetic wrong bytes');
  else fs.copyFileSync(path.join(dir, byName(staged.name).file), 'downloaded.tgz');
}
else if (tool === 'npm' && args[0] === 'install' && args[1] === '--package-lock-only') {
  // Refresh the lockfile from the workspace manifests, as npm does.
  const kinds = ['dependencies','devDependencies','peerDependencies','optionalDependencies'];
  const packages = {};
  for (const folder of ['packages','integrations']) for (const name of fs.readdirSync(folder)) {
    const pkg = JSON.parse(fs.readFileSync(path.join(folder, name, 'package.json')));
    packages[folder + '/' + name] = { version: pkg.version, ...Object.fromEntries(kinds.filter(kind => pkg[kind]).map(kind => [kind, pkg[kind]])) };
  }
  fs.writeFileSync('package-lock.json', JSON.stringify({ version: '0.1.0', packages }));
}
else if (tool === 'npm' && ['ci','test'].includes(args[0])) {}
else if (tool === 'npm' && args[0] === 'run' && args[1] === 'browser:install') {}
else if (tool === 'npm' && args[0] === 'run' && args[1] === 'test:packages') {}
else if (tool === 'npm' && args[0] === 'view') {
  const name = args[1].replace(/@0\\.1\\.0$/, '');
  const s = short(name);
  if (args[1].endsWith('@0.1.0')) console.log(JSON.stringify({ version: has('registry-' + s + '-version') ? '0.0.9' : m.version,
    'dist.integrity': has('registry-' + s + '-integrity') ? 'sha512-synthetic-other' : byName(name).integrity }));
  else console.log(JSON.stringify(has('registry-' + s + '-latest') ? '0.0.9' : m.version));
}
else if (tool === 'npm' && args[0] === 'run' && args[1] === 'test:registry') assert.deepEqual(args, ['run', 'test:registry', '--', m.version]);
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
    const target = (name, extra = []) => spawnSync("dotnet", [...driver, "--target", name, "--exclusive", "--release-version", "0.1.0", ...extra],
      { cwd: fixture, env, encoding: "utf8", timeout: 60_000, windowsHide: true });
    const accept = (name, extra) => { const result = target(name, extra); assert.equal(result.status, 0, `${name}: ${result.stdout}\n${result.stderr}`); return result.stdout + result.stderr; };
    const reject = (name, extra) => { const result = target(name, extra); assert.notEqual(result.status, 0, name + " must reject."); return result.stdout + result.stderr; };
    const callsDuring = async action => { const before = (await calls()).length; const output = await action(); return { output, calls: (await calls()).slice(before) }; };
    const stagePublishes = list => list.filter(call => call.args.slice(0, 2).join(" ") === "stage publish").map(call => call.args[2].endsWith("synthetic-ipc.tgz") ? "ipc" : "core");
    const stageLists = list => list.filter(call => call.args.slice(0, 2).join(" ") === "stage list").map(call => call.args[2]);

    // WHAT: Regression: Stage --dry-run skipped cleanliness checks but still created a stage.
    // HOW: Run that exact Cake entrypoint and require rejection before npm is invoked.
    reject("Stage", ["--dry-run"]);
    assert.deepEqual(await calls(), []);

    // Happy path. Stage is a first IPC publication: npm reports E404 for its stage list.
    for (const [name, status] of [["DryRun", "dry-run-verified"], ["Release", "dry-run-verified"], ["Stage", "awaiting-2fa-approval"], ["VerifyRegistry", "published-verified"]]) {
      const { calls: made } = await callsDuring(() => accept(name, ["DryRun", "Release"].includes(name) ? ["--dry-run"] : []));
      const saved = await receipt();
      assert.equal(saved.status, status);
      assert.equal(saved.revision, manifest.commit);
      assert.deepEqual(saved.approvalOrder, [CORE, IPC]);
      assert.deepEqual(saved.packages.map(item => [item.name, item.integrity]), manifest.packages.map(item => [item.name, item.integrity]));
      if (name === "Stage") {
        assert.deepEqual(saved.packages.map(item => [item.stageId, item.state]), [[CORE_STAGE, "verified"], [IPC_STAGE, "verified"]]);
        assert.deepEqual(stageLists(made), [CORE, IPC], "stage list is requested even for a package npm does not know");
        assert.deepEqual(stagePublishes(made), ["ipc", "core"], "IPC, the riskier first publication, is staged before Core");
      }
      if (["DryRun", "Release"].includes(name)) assert.equal(made.filter(call => call.args[0] === "publish").length, 2);
    }

    // Normal path after the first release: IPC exists on the registry with no stage.
    await marker("ipc-published");
    {
      const { calls: made } = await callsDuring(() => accept("Stage"));
      assert.deepEqual(stageLists(made), [CORE, IPC]);
      assert.deepEqual(stagePublishes(made), ["ipc", "core"]);
      assert.equal((await receipt()).status, "awaiting-2fa-approval");
    }

    // Guard failures reach no npm or curl operation.
    const quiet = async (action, label) => { const { calls: made } = await callsDuring(action); assert.deepEqual(made, [], label); };
    const originalRevision = env.RELEASE_REVISION;
    env.RELEASE_REVISION = originalRevision.slice(0, 7);
    await quiet(() => reject("DryRun", ["--dry-run"]), "short revision");
    env.RELEASE_REVISION = originalRevision;
    await writeFile(join(fixture, "untracked-marker"), "synthetic dirty source");
    await quiet(() => reject("Stage"), "dirty tree");
    await rm(join(fixture, "untracked-marker"));
    // IPC must pin the exact Core version released beside it.
    await writePackages({ ...packages, "packages/ipc": { ...packages["packages/ipc"], dependencies: { [CORE]: "0.0.9" } } });
    await quiet(() => reject("DryRun", ["--dry-run"]), "IPC Core pin");
    // Every pin kind of either package in any workspace must match, e.g. a stale example pin.
    for (const kind of kinds) {
      const example = packages["integrations/example"];
      const pins = example[kind] ?? {};
      await writePackages({ ...packages, "integrations/example": { ...example, [kind]: Object.fromEntries(Object.keys(pins).map(name => [name, "0.0.9"])) } });
      await quiet(() => reject("DryRun", ["--dry-run"]), "stale example " + kind);
    }
    await writePackages();
    // Evidence must cover exactly the release set, Core first.
    await writeFile(env.STUB_MANIFEST, JSON.stringify({ ...manifest, packages: [...manifest.packages].reverse() }));
    await quiet(() => reject("DryRun", ["--dry-run"]), "reversed manifest");
    await writeFile(env.STUB_MANIFEST, JSON.stringify({ ...manifest, packages: manifest.packages.slice(0, 1) }));
    await quiet(() => reject("DryRun", ["--dry-run"]), "incomplete manifest");
    await writeFile(env.STUB_MANIFEST, JSON.stringify(manifest));

    // Existing stages (e.g. a rerun after a partial stage) are refused before any publish, with instructions.
    for (const s of ["core", "ipc"]) {
      await marker("existing-stage-" + s);
      const { output, calls: made } = await callsDuring(() => reject("Stage"));
      assert.deepEqual(stagePublishes(made), []);
      assert.match(output, new RegExp("existing-" + s));
      assert.match(output, /Reject each on npmjs\.com/);
      await unmark("existing-stage-" + s);
    }
    // Only a definite E404 means "no stages": any other list failure stops before publishing.
    for (const s of ["core", "ipc"]) {
      await marker("list-fails-" + s);
      const { calls: made } = await callsDuring(() => reject("Stage"));
      assert.deepEqual(stagePublishes(made), []);
      await unmark("list-fails-" + s);
    }

    // IPC fails first: nothing else is staged.
    await rm(join(release, "release.json"));
    await marker("fail-publish-ipc");
    assert.deepEqual(stagePublishes((await callsDuring(() => reject("Stage"))).calls), ["ipc"]);
    await assert.rejects(readFile(join(release, "release.json")), "nothing was staged, so no receipt is written");
    await unmark("fail-publish-ipc");
    for (const failure of ["bad-metadata-ipc", "corrupt-download-ipc"]) {
      await marker(failure);
      assert.deepEqual(stagePublishes((await callsDuring(() => reject("Stage"))).calls), ["ipc"], failure);
      const saved = await receipt();
      assert.equal(saved.status, "staged-unverified");
      assert.deepEqual(saved.packages.map(item => [item.stageId, item.state]), [[null, "not-staged"], [IPC_STAGE, "staged-unverified"]], failure);
      await unmark(failure);
    }
    // Core fails after IPC was staged and verified: the receipt lists what must be rejected.
    await marker("fail-publish-core");
    assert.deepEqual(stagePublishes((await callsDuring(() => reject("Stage"))).calls), ["ipc", "core"]);
    {
      const saved = await receipt();
      assert.equal(saved.status, "staged-unverified");
      assert.deepEqual(saved.packages.map(item => [item.stageId, item.state]), [[null, "not-staged"], [IPC_STAGE, "verified"]]);
    }
    await unmark("fail-publish-core");
    for (const failure of ["bad-metadata-core", "corrupt-download-core"]) {
      await marker(failure);
      await callsDuring(() => reject("Stage"));
      const saved = await receipt();
      assert.equal(saved.status, "staged-unverified");
      assert.deepEqual(saved.packages.map(item => item.stageId), [CORE_STAGE, IPC_STAGE], "both stage IDs are kept for rejection");
      assert.deepEqual(saved.packages.map(item => item.state), ["staged-unverified", "verified"], failure);
      await unmark(failure);
    }

    // VerifyRegistry refuses any IPC (or Core) version, latest or integrity mismatch before the GitHub Release.
    for (const s of ["ipc", "core"]) for (const field of ["version", "latest", "integrity"]) {
      await marker(`registry-${s}-${field}`);
      const { calls: made } = await callsDuring(() => reject("VerifyRegistry"));
      assert.equal(made.filter(call => call.tool === "curl").length, 0, `${s} ${field}`);
      assert.equal(made.filter(call => call.args[1] === "test:registry").length, 0, `${s} ${field}`);
      await unmark(`registry-${s}-${field}`);
    }

    for (const call of await calls()) {
      if (call.tool === "npm" && call.args[0] === "publish") assert.ok(call.args.includes("--dry-run"));
      if (call.userconfig) await assert.rejects(readFile(call.userconfig));
    }

    // SetVersion rewrites both versions, every pin kind of either package, keeps "&&" and "+"
    // literal, and refreshes the lockfile, which CheckVersions then accepts.
    const { calls: made } = await callsDuring(() => {
      const result = spawnSync("dotnet", [...driver, "--target", "SetVersion", "--release-version", "0.2.0"], { cwd: fixture, env, encoding: "utf8", timeout: 60_000, windowsHide: true });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    });
    assert.ok(made.some(call => call.args.slice(0, 2).join(" ") === "install --package-lock-only"));
    const read = async path => JSON.parse(await readFile(join(fixture, path, "package.json"), "utf8"));
    assert.equal((await read("packages/core")).version, "0.2.0");
    const ipc = await read("packages/ipc");
    assert.equal(ipc.version, "0.2.0");
    assert.equal(ipc.dependencies[CORE], "0.2.0");
    const rawIpc = await readFile(join(fixture, "packages/ipc/package.json"), "utf8");
    assert.match(rawIpc, /generate && compile/);
    assert.match(rawIpc, /git\+https:/);
    const example = await read("integrations/example");
    assert.equal(example.version, "0.1.0", "unreleased workspaces keep their own version");
    assert.deepEqual(kinds.map(kind => Object.values(example[kind])), kinds.map(() => ["0.2.0"]));
    const lock = JSON.parse(await readFile(join(fixture, "package-lock.json"), "utf8"));
    assert.equal(lock.packages["packages/ipc"].version, "0.2.0");
    assert.equal(lock.packages["integrations/example"].devDependencies[IPC], "0.2.0");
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
