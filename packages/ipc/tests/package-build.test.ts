import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename } from 'node:fs/promises';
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
/** npm's hidden lockfile for the install root; synthetic integrity values only. */
async function writeHiddenLock(root: string, packages: Record<string, Record<string, unknown>>) {
  await writeFile(join(root, 'node_modules/.package-lock.json'), JSON.stringify({name:'synthetic-cli',lockfileVersion:3,requires:true,packages}));
}
const npmEntry = (integrity: string, version = '1.0.0') =>
  ({'node_modules/dependency': {version, resolved:'https://registry.example.invalid/dependency/-/dependency-1.0.0.tgz', integrity}});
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

test('an npm-installed invocation reads only manifests and the hidden lockfile, never artifact or dependency files', async t => {
  const root = await fixture(t);
  await withDependency(root);
  await writeHiddenLock(root, npmEntry('sha512-synthetic-one'));
  await writePackageBuildManifest(root);
  const expected = await readPackageBuildManifest(join(root, 'dist/bin.js'), {verify: true});
  const {result, paths} = await recordReads(() => readPackageBuildManifest(join(root, 'dist/bin.js')));
  assert.equal(result, expected);
  const read = paths.map(path => path.replaceAll('\\', '/').slice(path.indexOf('external-package-')));
  const verified = await recordReads(() => readPackageBuildManifest(join(root, 'dist/bin.js'), {verify: true}));
  assert.ok(verified.paths.some(path => /bin.js$/.test(path)), 'the recorder observes artifact reads during verification');
  for (const path of read) assert.match(path, /(?:\/package\.json|\/\.cli-package-build\.json|\/node_modules\/\.package-lock\.json)$/, path);
  assert.ok(!read.some(path => /dist|SKILL|lib/.test(path)), read.join('\n'));
  assert.equal(read.filter(path => path.endsWith('.package-lock.json')).length, 1, 'one lockfile read per install root');
});
test('a reinstalled dependency with an unchanged package.json and new integrity changes identity', async t => {
  const root = await fixture(t);
  const path = await withDependency(root);
  await writeHiddenLock(root, npmEntry('sha512-synthetic-one'));
  await writePackageBuildManifest(root);
  const before = await readPackageBuildManifest(join(root, 'dist/bin.js'));
  // Same version and manifest bytes, different tarball: e.g. a new prepared or file: tarball.
  await writeFile(join(path, 'lib/index.js'), 'module.exports = 2;');
  await writeHiddenLock(root, npmEntry('sha512-synthetic-two'));
  const after = await readPackageBuildManifest(join(root, 'dist/bin.js'));
  assert.notEqual(after, before);
  assert.equal(await readPackageBuildManifest(join(root, 'dist/bin.js'), {verify: true}), after);
  await writeHiddenLock(root, {'node_modules/dependency': {...npmEntry('sha512-synthetic-two')['node_modules/dependency'], resolved:'file:../other.tgz'}});
  assert.notEqual(await readPackageBuildManifest(join(root, 'dist/bin.js')), after, 'resolved source participates');
});
test('dependencies without a usable lockfile integrity are identified by their deployed bytes', async t => {
  const root = await fixture(t);
  const path = await withDependency(root);
  await writePackageBuildManifest(root);
  const code = async (value: string) => { await writeFile(join(path, 'lib/index.js'), value); return readPackageBuildManifest(join(root, 'dist/bin.js')); };
  // No hidden lockfile (other package managers, manual copies).
  assert.notEqual(await code('module.exports = 2;'), await code('module.exports = 3;'));
  // Entries without integrity (git/directory sources), links, and stale version records.
  for (const entry of [{version:'1.0.0', resolved:'git+https://example.invalid/dependency.git#0000000'},
    {version:'1.0.0', resolved:'../dependency', link:true, integrity:'sha512-synthetic-one'},
    {version:'0.9.0', integrity:'sha512-synthetic-one'}]) {
    await writeHiddenLock(root, {'node_modules/dependency': entry});
    assert.notEqual(await code('module.exports = 4;'), await code('module.exports = 5;'), JSON.stringify(entry));
  }
  // A malformed lockfile is ignored rather than trusted.
  await writeFile(join(root, 'node_modules/.package-lock.json'), '{interrupted');
  assert.notEqual(await code('module.exports = 6;'), await code('module.exports = 7;'));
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
test('identity algorithm: artifact digest, runtime, dependency manifests with lock or byte digests and edges',async t=>{
 const {createHash}=await import('node:crypto');const root=await fixture(t);
 const path=await withDependency(root);
 await writePackageBuildManifest(root);const manifest=JSON.parse(await readFile(join(root,'.cli-package-build.json'),'utf8'));
 const pkgBytes=await readFile(join(path,'package.json'));
 const identity=(dependency:string)=>{
   const graph=[{path:'',digest:createHash('sha256').update(manifest.artifact).digest('hex'),dependencies:[['dependency','node_modules/dependency']]},{path:'node_modules/dependency',digest:dependency,dependencies:[]}];
   return createHash('sha256').update(JSON.stringify([manifest.artifact,process.version,process.platform,process.arch,graph])).digest('hex');
 };
 // Without a lockfile entry: every deployed file, depth-first in name order.
 const content=createHash('sha256');
 for(const file of ['lib/index.js','package.json']){const bytes=await readFile(join(path,file));content.update(JSON.stringify([file,bytes.length])).update(bytes);}
 const bytesExpected=identity(createHash('sha256').update(pkgBytes).update(JSON.stringify(['content',content.digest('hex')])).digest('hex'));
 assert.equal(await readPackageBuildManifest(join(root,'dist/bin.js')),bytesExpected);
 assert.equal(await readPackageBuildManifest(join(root,'dist/bin.js'),{verify:true}),bytesExpected);
 // With npm's integrity record: manifest bytes plus version, resolved source and integrity.
 const entry=npmEntry('sha512-synthetic-one')['node_modules/dependency'];await writeHiddenLock(root,{'node_modules/dependency':entry});
 const lockExpected=identity(createHash('sha256').update(pkgBytes).update(JSON.stringify(['npm',entry.version,entry.resolved,entry.integrity])).digest('hex'));
 assert.equal(await readPackageBuildManifest(join(root,'dist/bin.js')),lockExpected);
});
test('a volume that rejects native realpath falls back to the JS resolver with the same identity',async t=>{
 const root=await fixture(t);await withDependency(root);await writeHiddenLock(root,npmEntry('sha512-synthetic-one'));
 await writePackageBuildManifest(root);const expected=await readPackageBuildManifest(join(root,'dist/bin.js'));
 const native=fs.realpathSync.native;let rejected=0;
 fs.realpathSync.native=((path:fs.PathLike)=>{rejected++;throw Object.assign(new Error('synthetic unsupported volume'),{code:'EISDIR',path});}) as typeof native;
 try{assert.equal(await readPackageBuildManifest(join(root,'dist/bin.js')),expected);}
 finally{fs.realpathSync.native=native;}
 assert.ok(rejected>0,'native realpath was attempted');
});
