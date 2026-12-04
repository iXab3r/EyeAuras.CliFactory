import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, writeFile, readFile, rm, rename } from 'node:fs/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePackageBuildManifest, readPackageBuildManifest } from '../src/package-build.js';

async function fixture(t: {after: (f: () => Promise<void>) => void}) {
  const root = await mkdtemp(join(tmpdir(), 'external-package-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'package.json'), JSON.stringify({name:'synthetic-cli',version:'1.0.0',files:['dist','SKILL.md','.cli-package-build.json']}));
  await writeFile(join(root, 'dist/bin.js'), 'export const answer=42;');
  await writeFile(join(root, 'SKILL.md'), 'Synthetic immutable resource');
  return root;
}
async function withDependency(root: string, extra: Record<string, unknown> = {}) {
  const path = join(root, 'node_modules/dependency'); await mkdir(join(path, 'lib'), {recursive:true});
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')); pkg.dependencies = {dependency:'1.0.0'};
  await writeFile(join(root, 'package.json'), JSON.stringify(pkg));
  await writeFile(join(path, 'package.json'), JSON.stringify({name:'dependency',version:'1.0.0',main:'lib/index.js',...extra}));
  await writeFile(join(path, 'lib/index.js'), 'module.exports = 1;');
  return path;
}
/** Records every path the synchronous and promise fs APIs open or list while `action` runs. */
async function recordReads<T>(action: () => Promise<T>): Promise<{result: T; paths: string[]}> {
  const paths: string[] = [];
  const names = ['readFileSync', 'readdirSync', 'openSync'] as const;
  const originals = names.map(name => fs[name]);
  const promised = [fs.promises.readFile, fs.promises.readdir, fs.promises.open];
  names.forEach((name, i) => { (fs as any)[name] = (path: unknown, ...rest: unknown[]) => { paths.push(String(path)); return (originals[i] as any)(path, ...rest); }; });
  for (const [i, name] of (['readFile', 'readdir', 'open'] as const).entries())
    (fs.promises as any)[name] = (path: unknown, ...rest: unknown[]) => { paths.push(String(path)); return (promised[i] as any)(path, ...rest); };
  syncBuiltinESMExports();
  try { return {result: await action(), paths}; }
  finally {
    names.forEach((name, i) => { (fs as any)[name] = originals[i]; });
    (['readFile', 'readdir', 'open'] as const).forEach((name, i) => { (fs.promises as any)[name] = promised[i]; });
    syncBuiltinESMExports();
  }
}
/** Recreates an installed folder with the same bytes, as an npm reinstall does. */
async function reinstall(path: string, code: string) {
  const pkg = await readFile(join(path, 'package.json'));
  await rm(path, {recursive:true});
  await mkdir(join(path, 'lib'), {recursive:true});
  await writeFile(join(path, 'package.json'), pkg);
  await writeFile(join(path, 'lib/index.js'), code);
}
/** Global-style install: <prefix>/node_modules/@scope/cli with its own node_modules and no hidden lockfile. */
async function globalInstall(t: {after: (f: () => Promise<void>) => void}) {
  const prefix = await mkdtemp(join(tmpdir(), 'external-package-global-'));
  t.after(() => rm(prefix, {recursive:true, force:true}));
  const root = join(prefix, 'node_modules/@synthetic/cli');
  await mkdir(join(root, 'dist'), {recursive:true});
  await writeFile(join(root, 'package.json'), JSON.stringify({name:'@synthetic/cli',version:'1.0.0',files:['dist','.cli-package-build.json'],dependencies:{dependency:'1.0.0'}}));
  await writeFile(join(root, 'dist/bin.js'), 'export const answer=42;');
  const path = join(root, 'node_modules/dependency');
  await mkdir(join(path, 'lib'), {recursive:true});
  await writeFile(join(path, 'package.json'), JSON.stringify({name:'dependency',version:'1.0.0',main:'lib/index.js'}));
  await writeFile(join(path, 'lib/index.js'), 'module.exports = 1;');
  await writePackageBuildManifest(root);
  return {root, path, entry: join(root, 'dist/bin.js')};
}
const onlyManifests = (paths: string[]) => {
  const read = paths.map(path => path.replaceAll('\\', '/'));
  for (const path of read) assert.match(path, /\/(?:package\.json|\.cli-package-build\.json)$/, path);
  assert.ok(!read.some(path => /\/(?:dist|lib)\/|SKILL/.test(path)), read.join('\n'));
};

test('an invocation reads only manifests, never artifact or dependency files', async t => {
  const root = await fixture(t);
  await withDependency(root);
  await writePackageBuildManifest(root);
  const expected = await readPackageBuildManifest(join(root, 'dist/bin.js'), {verify: true});
  const {result, paths} = await recordReads(() => readPackageBuildManifest(join(root, 'dist/bin.js')));
  assert.equal(result, expected);
  const verified = await recordReads(() => readPackageBuildManifest(join(root, 'dist/bin.js'), {verify: true}));
  assert.ok(verified.paths.some(path => /bin.js$/.test(path)), 'the recorder observes artifact reads during verification');
  onlyManifests(paths);
});
test('a global-style install without a hidden lockfile reads no dependency content and detects a reinstall', async t => {
  const {path, entry} = await globalInstall(t);
  const {result: before, paths} = await recordReads(() => readPackageBuildManifest(entry));
  onlyManifests(paths);
  assert.ok(paths.some(item => item.replaceAll('\\', '/').endsWith('node_modules/dependency/package.json')));
  assert.equal(await readPackageBuildManifest(entry, {verify: true}), before);
  // A new prepared tarball of the same version: identical package.json, recreated folder.
  await reinstall(path, 'module.exports = 2;');
  const after = await readPackageBuildManifest(entry);
  assert.notEqual(after, before);
  assert.equal(await readPackageBuildManifest(entry, {verify: true}), after, 'client and host agree');
});
test('a reinstalled dependency with an identical package.json changes identity in a project install', async t => {
  const root = await fixture(t);
  const path = await withDependency(root);
  await writePackageBuildManifest(root);
  const before = await readPackageBuildManifest(join(root, 'dist/bin.js'));
  await reinstall(path, 'module.exports = 1;');
  assert.notEqual(await readPackageBuildManifest(join(root, 'dist/bin.js')), before);
});
test('dependency files patched in place after install keep the identity (documented contract)', async t => {
  const root = await fixture(t);
  const path = await withDependency(root);
  await writePackageBuildManifest(root);
  const before = await readPackageBuildManifest(join(root, 'dist/bin.js'));
  await writeFile(join(path, 'lib/index.js'), 'module.exports = "patched";');
  await writeFile(join(path, 'lib/added.js'), 'module.exports = "added";');
  assert.equal(await readPackageBuildManifest(join(root, 'dist/bin.js')), before);
  assert.equal(await readPackageBuildManifest(join(root, 'dist/bin.js'), {verify: true}), before);
});
test('a rename within a volume keeps identity; a separate copy is a distinct install', async t => {
  const {root, entry} = await globalInstall(t);
  const before = await readPackageBuildManifest(entry);
  const moved = root + '-moved Ω';
  await rename(root, moved);
  assert.equal(await readPackageBuildManifest(join(moved, 'dist/bin.js')), before);
  const copy = root + '-copy';
  await cp(moved, copy, {recursive:true});
  assert.notEqual(await readPackageBuildManifest(join(copy, 'dist/bin.js')), before);
});
test('the starting host detects changed artifact bytes; clients keep the manifest identity', async t => {
  const root = await fixture(t);
  await writePackageBuildManifest(root);
  const before = await readPackageBuildManifest(join(root,'dist/bin.js'), {verify: true});
  const moved = root+' spaces-Ω';
  await rename(root,moved); t.after(() => rm(moved,{recursive:true,force:true}));
  assert.equal(await readPackageBuildManifest(join(moved,'dist/bin.js'), {verify: true}),before);
  await writeFile(join(moved,'SKILL.md'),'Different skill');
  await assert.rejects(readPackageBuildManifest(join(moved,'dist/bin.js'), {verify: true}),/stale/);
  assert.equal(await readPackageBuildManifest(join(moved,'dist/bin.js')),before);
});
test('a rebuilt artifact changes identity; malformed manifests fail without verification', async t => {
  const root = await fixture(t);
  const before = (await writePackageBuildManifest(root), await readPackageBuildManifest(join(root,'dist/bin.js')));
  await writeFile(join(root,'dist/bin.js'),'export const answer=43;');
  await writePackageBuildManifest(root);
  assert.notEqual(await readPackageBuildManifest(join(root,'dist/bin.js')),before);
  await writeFile(join(root,'.cli-package-build.json'),JSON.stringify({version:1,artifact:'not-a-digest'}));
  await assert.rejects(readPackageBuildManifest(join(root,'dist/bin.js')),/stale/);
  await writeFile(join(root,'.cli-package-build.json'),'{interrupted');
  await assert.rejects(readPackageBuildManifest(join(root,'dist/bin.js')));
});
test('missing resources, escaped paths and undeclared marker fail preparation', async t => {
  const root = await fixture(t);
  await rm(join(root,'SKILL.md'));
  await assert.rejects(writePackageBuildManifest(root));
  await writeFile(join(root,'package.json'),JSON.stringify({files:['../elsewhere','.cli-package-build.json']}));
  await assert.rejects(writePackageBuildManifest(root),/outside/);
  await writeFile(join(root,'package.json'),JSON.stringify({files:['dist']}));
  await assert.rejects(writePackageBuildManifest(root),/Include/);
});
test('an installed dependency manifest participates in compatibility', async t => {
  const root = await fixture(t);
  const path = await withDependency(root);
  await writePackageBuildManifest(root);
  const before=await readPackageBuildManifest(join(root,'dist/bin.js'));
  await writeFile(join(path,'package.json'),JSON.stringify({name:'dependency',version:'1.0.1',main:'lib/index.js'}));
  assert.notEqual(await readPackageBuildManifest(join(root,'dist/bin.js')),before);
  await rm(path,{recursive:true});
  await assert.rejects(readPackageBuildManifest(join(root,'dist/bin.js')),/missing/);
});
test('artifact paths reject a symlinked ancestor', async t => {
  const root=await fixture(t);const outside=await mkdtemp(join(tmpdir(),'outside-artifact-'));t.after(()=>rm(outside,{recursive:true,force:true}));
  await writeFile(join(outside,'payload.js'),'outside');
  const {symlink}=await import('node:fs/promises');await symlink(outside,join(root,'linked'),'dir');
  await writeFile(join(root,'package.json'),JSON.stringify({files:['linked/payload.js','.cli-package-build.json']}));
  await assert.rejects(writePackageBuildManifest(root),/symlink/);
});
test('required and installed optional peer manifests participate in compatibility',async t=>{
  const root=await fixture(t);const path=join(root,'node_modules/peer');await mkdir(path,{recursive:true});
  const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));pkg.peerDependencies={peer:'1.0.0',absent:'1.0.0'};pkg.peerDependenciesMeta={absent:{optional:true}};
  await writeFile(join(root,'package.json'),JSON.stringify(pkg));await writeFile(join(path,'package.json'),JSON.stringify({name:'peer',version:'1.0.0'}));
  await writePackageBuildManifest(root);const before=await readPackageBuildManifest(join(root,'dist/bin.js'));
  await writeFile(join(path,'package.json'),JSON.stringify({name:'peer',version:'1.0.1'}));assert.notEqual(await readPackageBuildManifest(join(root,'dist/bin.js')),before);
  const absent=join(root,'node_modules/absent');await mkdir(absent);await writeFile(join(absent,'package.json'),JSON.stringify({name:'absent',version:'1.0.0'}));
  const withOptional=await readPackageBuildManifest(join(root,'dist/bin.js'));await rm(absent,{recursive:true});assert.notEqual(await readPackageBuildManifest(join(root,'dist/bin.js')),withOptional);
});
test('swapped dependency resolution contexts change identity',async t=>{
  const root=await fixture(t);const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));pkg.dependencies={a:'1.0.0',b:'1.0.0'};await writeFile(join(root,'package.json'),JSON.stringify(pkg));
  for(const [name,v] of [['a','1'],['b','2']] as const){const path=join(root,'node_modules',name);await mkdir(join(path,'node_modules/c'),{recursive:true});await writeFile(join(path,'package.json'),JSON.stringify({name,version:'1.0.0',dependencies:{c:'*'}}));await writeFile(join(path,'node_modules/c/package.json'),JSON.stringify({name:'c',version:v}));await writeFile(join(path,'node_modules/c/index.js'),v);}
  await writePackageBuildManifest(root);const before=await readPackageBuildManifest(join(root,'dist/bin.js'));const a=join(root,'node_modules/a/node_modules/c'),b=join(root,'node_modules/b/node_modules/c');await rename(a,a+'-tmp');await rename(b,a);await rename(a+'-tmp',b);assert.notEqual(await readPackageBuildManifest(join(root,'dist/bin.js')),before);
});
test('identity algorithm: artifact digest, runtime, dependency manifest plus installed-folder identity and edges',async t=>{
 const {createHash}=await import('node:crypto');const {realpath,lstat}=await import('node:fs/promises');const root=await fixture(t);
 const path=await withDependency(root);
 await writePackageBuildManifest(root);const manifest=JSON.parse(await readFile(join(root,'.cli-package-build.json'),'utf8'));
 const folder=await lstat(await realpath(path),{bigint:true});
 const dependency=createHash('sha256').update(await readFile(join(path,'package.json'))).update(JSON.stringify([String(folder.dev),String(folder.ino),String(folder.birthtimeNs)])).digest('hex');
 const graph=[{path:'',digest:createHash('sha256').update(manifest.artifact).digest('hex'),dependencies:[['dependency','node_modules/dependency']]},{path:'node_modules/dependency',digest:dependency,dependencies:[]}];
 const expected=createHash('sha256').update(JSON.stringify([manifest.artifact,process.version,process.platform,process.arch,graph])).digest('hex');
 assert.equal(await readPackageBuildManifest(join(root,'dist/bin.js')),expected);
 assert.equal(await readPackageBuildManifest(join(root,'dist/bin.js'),{verify:true}),expected);
});
test('a volume that rejects native realpath falls back to the JS resolver with the same identity',async t=>{
 const root=await fixture(t);await withDependency(root);
 await writePackageBuildManifest(root);const expected=await readPackageBuildManifest(join(root,'dist/bin.js'));
 const native=fs.realpathSync.native;let rejected=0;
 fs.realpathSync.native=((path:fs.PathLike)=>{rejected++;throw Object.assign(new Error('synthetic unsupported volume'),{code:'EISDIR',path});}) as typeof native;
 try{assert.equal(await readPackageBuildManifest(join(root,'dist/bin.js')),expected);}
 finally{fs.realpathSync.native=native;}
 assert.ok(rejected>0,'native realpath was attempted');
});
test('without a creation time the folder change time joins the identity, so a reused file id cannot match',async t=>{
 const root=await fixture(t);const path=await withDependency(root);await writePackageBuildManifest(root);
 const real=fs.lstatSync;const target=fs.realpathSync.native(path);
 const stub=(birthtimeNs:bigint,ctimeNs:bigint)=>{
   (fs as any).lstatSync=(p:fs.PathLike,o?:any)=>{const s=(real as any)(p,o);
     return o?.bigint&&String(p)===target?Object.assign(Object.create(Object.getPrototypeOf(s)),s,{birthtimeNs,ctimeNs}):s;};
   syncBuiltinESMExports();
 };
 const identity=async(birthtimeNs:bigint,ctimeNs:bigint)=>{stub(birthtimeNs,ctimeNs);try{return await readPackageBuildManifest(join(root,'dist/bin.js'));}finally{(fs as any).lstatSync=real;syncBuiltinESMExports();}};
 // No btime (NFS, some FUSE mounts): same file id and folder recreated later differ by change time.
 assert.equal(await identity(0n,1n),await identity(0n,1n));
 assert.notEqual(await identity(0n,1n),await identity(0n,2n));
 // With a creation time the change time is ignored, so writes into the folder keep identity.
 assert.equal(await identity(5n,1n),await identity(5n,2n));
 assert.notEqual(await identity(5n,1n),await identity(6n,1n));
});
