import { createHash, randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { lstatSync as lstat, readFileSync as readFile, readdirSync as readdir, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Native realpath is one system call instead of an lstat per path component. Some virtual,
// subst or RAM-disk volumes reject it; the JS resolver remains the deterministic fallback.
const realpath = (path: string) => {
  try { return realpathSync.native(path); }
  catch { return realpathSync(path); }
};

type LockEntry = { version?: unknown; resolved?: unknown; integrity?: unknown; link?: unknown };
/** Every deployed file of an installed package, excluding nested node_modules and .git. */
function contentHash(directory: string): string {
  const hash = createHash("sha256");
  const scan = (folder: string): void => {
    for (const item of readdir(folder, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (["node_modules", ".git"].includes(item.name)) continue;
      const file = join(folder, item.name);
      if (item.isSymbolicLink()) throw new Error("Installed runtime inputs must not contain symlinks.");
      if (item.isDirectory()) scan(file);
      else if (item.isFile()) {
        const bytes = readFile(file);
        hash.update(JSON.stringify([relative(directory, file).replaceAll("\\", "/"), bytes.length])).update(bytes);
      }
    }
  };
  scan(directory);
  return hash.digest("hex");
}
const marker = ".cli-package-build.json";
const readJson = (path: string) => JSON.parse(readFile(path, "utf8"));

function packageRoot(entry: string | URL): string {
  let directory = dirname(entry instanceof URL || String(entry).startsWith("file:")
    ? fileURLToPath(entry) : resolve(entry));
  for (;;) {
    try { lstat(join(directory, "package.json")); return directory; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(directory);
    if (parent === directory) throw new Error("Package root not found.");
    directory = parent;
  }
}

function artifactHash(root: string): string {
  const pkg = readJson(join(root, "package.json"));
  if (!Array.isArray(pkg.files) || !pkg.files.length) throw new Error("Declare explicit package files before preparing a hosted artifact.");
  const files = new Set<string>(["package.json"]);
  const visit = (path: string): void => {
    const item = lstat(join(root, path));
    if (item.isSymbolicLink()) throw new Error("Package artifacts must not contain symlinks.");
    if (item.isDirectory()) for (const name of readdir(join(root, path))) visit(join(path, name));
    else if (item.isFile()) files.add(path);
    else throw new Error("Unsupported package artifact.");
  };
  for (const input of pkg.files) {
    if (input === marker) continue;
    if (typeof input !== "string" || !input || isAbsolute(input) || /[*!?\[\]{}]/.test(input))
      throw new Error("Package files must be explicit relative paths without globs.");
    const path = relative(root, resolve(root, input));
    if (!path || path.startsWith("..") || path.split(/[\\/]/).includes("node_modules"))
      throw new Error("Package artifact path is outside the supported files contract.");
    let component = root;
    for (const part of path.split(/[\\/]/)) {
      component = join(component, part);
      if ((lstat(component)).isSymbolicLink()) throw new Error("Package artifacts must not contain symlink ancestors.");
    }
    visit(path);
  }
  const hash = createHash("sha256");
  for (const path of [...files].sort()) {
    const bytes = readFile(join(root, path));
    hash.update(JSON.stringify([path.replaceAll("\\", "/"), bytes.length])).update(bytes);
  }
  return hash.digest("hex");
}

/** Build-only API. Run after compilation, before npm pack; include the returned marker in files. */
export async function writePackageBuildManifest(root: string): Promise<string> {
  root = resolve(root);
  const pkg = readJson(join(root, "package.json"));
  // The marker is listed for npm distribution, but never hashes itself.
  if (!pkg.files?.includes(marker)) throw new Error("Include .cli-package-build.json in package files.");
  const build = artifactHash(root);
  const temp = join(root, marker + "." + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify({ version: 1, artifact: build }) + "\n");
    await rename(temp, join(root, marker));
  } finally { await rm(temp, { force: true }); }
  return build;
}

export interface ReadBuildOptions {
  /** Rehash deployed artifact bytes against the manifest. Only a starting host verifies. */
  verify?: boolean;
}

/**
 * Package build identity: prepared artifact digest, Node runtime and the resolved installed
 * dependency graph. For npm installs a client reads only manifests and the hidden lockfile, so
 * an invocation does not grow with package size. A starting host also verifies the artifact bytes
 * and refuses to start when they are stale; clients only reach a host whose identity equals theirs.
 */
export async function readPackageBuildManifest(entry: string | URL, options: ReadBuildOptions = {}): Promise<string | undefined> {
  const root = realpath(packageRoot(entry));
  let manifest: { version: number; artifact: string };
  try { manifest = readJson(join(root, marker)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (manifest.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.artifact) || (options.verify && manifest.artifact !== artifactHash(root)))
    throw new Error("Hosted package artifact is missing or stale. Rebuild and reinstall the package; ipc-server status/stop remain available.");
  // A dependency installed by npm is identified by its manifest plus the version, resolved source
  // and tarball integrity that npm records in the install root's hidden lockfile
  // (node_modules/.package-lock.json, read once per root). Any other dependency (no hidden
  // lockfile, no integrity, a link/workspace, a git or directory source, or an entry whose version
  // disagrees with the installed manifest) is identified by all of its deployed bytes instead.
  // Identity is independent of install paths or a parent workspace.
  const graph = new Map<string, { path: string; digest: string; dependencies: [string, string][] }>();
  const locks = new Map<string, Record<string, LockEntry> | undefined>();
  const lockEntry = (directory: string): LockEntry | undefined => {
    const at = /[\\/]node_modules[\\/]/.exec(directory)?.index;
    if (at === undefined) return undefined;
    const installRoot = directory.slice(0, at);
    if (!locks.has(installRoot)) {
      let packages: Record<string, LockEntry> | undefined;
      try {
        const lock = readJson(join(installRoot, "node_modules", ".package-lock.json"));
        if (lock && typeof lock.packages === "object" && lock.packages) packages = lock.packages;
      } catch { packages = undefined; } // Absent or unreadable: every package falls back to bytes.
      locks.set(installRoot, packages);
    }
    return locks.get(installRoot)?.[directory.slice(at + 1).replaceAll("\\", "/")];
  };
  const dependencyDigest = (directory: string, bytes: Buffer, version: unknown): string => {
    const entry = lockEntry(directory);
    const hash = createHash("sha256").update(bytes);
    if (entry && entry.link !== true && typeof entry.integrity === "string" && entry.integrity && entry.version === version)
      return hash.update(JSON.stringify(["npm", entry.version, entry.resolved ?? null, entry.integrity])).digest("hex");
    return hash.update(JSON.stringify(["content", contentHash(directory)])).digest("hex");
  };
  // Hoisted packages share lookups: stat each node_modules folder and candidate only once.
  const folders = new Map<string, boolean>();
  const candidates = new Map<string, string | undefined>();
  const installed = (parent: string, name: string): string | undefined => {
    const folder = join(parent, "node_modules");
    if (!folders.has(folder)) folders.set(folder, !!lstat(folder, { throwIfNoEntry: false }));
    if (!folders.get(folder)) return undefined;
    const candidate = join(folder, ...name.split("/"));
    if (!candidates.has(candidate))
      candidates.set(candidate, lstat(join(candidate, "package.json"), { throwIfNoEntry: false }) ? realpath(candidate) : undefined);
    return candidates.get(candidate);
  };
  const visit = (directory: string): void => {
    if (graph.has(directory)) return;
    const bytes = readFile(join(directory, "package.json"));
    const pkg = JSON.parse(bytes.toString("utf8"));
    const digest = directory === root
      ? createHash("sha256").update(manifest.artifact).digest("hex")
      : dependencyDigest(directory, bytes, pkg.version);
    const node = {path: relative(root, directory).replaceAll("\\", "/"), digest, dependencies: [] as [string,string][]};
    graph.set(directory,node); // Break cycles while retaining every resolution edge.
    const dependencyRoot = (name: string): string => {
      // Standard npm ancestry, including ESM-only packages. Custom global search paths
      // and loaders are intentionally outside the supported artifact contract.
      let parent = directory;
      for (;;) {
        const found = installed(parent, name);
        if (found !== undefined) return found;
        const next = dirname(parent); if (next === parent) break; parent = next;
      }
      throw Object.assign(new Error("Installed dependency is missing."), {code:"MODULE_NOT_FOUND"});
    };
    const required = new Set([...Object.keys(pkg.dependencies ?? {}).filter(name => !pkg.optionalDependencies?.[name]),
      ...Object.keys(pkg.peerDependencies ?? {}).filter(name => !pkg.peerDependenciesMeta?.[name]?.optional)]);
    const optional = new Set([...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}).filter(name => pkg.peerDependenciesMeta?.[name]?.optional)]);
    for (const name of [...new Set([...required,...optional])].sort()) {
      let dependency: string;
      try { dependency = dependencyRoot(name); }
      catch (error) { if (!required.has(name) && (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") continue; throw error; }
      node.dependencies.push([name,relative(root,dependency).replaceAll("\\", "/")]);
      visit(dependency);
    }
  };
  visit(root);
  return createHash("sha256").update(JSON.stringify([manifest.artifact, process.version, process.platform, process.arch, [...graph.values()].sort((a,b) => a.path < b.path ? -1 : 1)])).digest("hex");
}
