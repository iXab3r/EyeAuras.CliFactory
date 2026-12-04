# Core and IPC build and staged npm releases

Factory releases **@eyeauras/cli-factory** (Core) and **@eyeauras/cli-factory-ipc** (IPC)
together at one version, by owner decision ([#111](https://github.com/iXab3r/EyeAuras.CliFactory/issues/111)).
IPC pins that exact Core version; Core is staged first. Product package names, bins, profiles and
credentials are owned by the independent [teamcity-cli](https://github.com/iXab3r/teamcity-cli)
and [youtrack-cli](https://github.com/iXab3r/youtrack-cli) repositories. Each product pins a
published Core version exactly and releases independently. Factory never publishes their archives.
Core 0.7.1 includes the merged closed-pipe output fix required by this extraction.

Playwright and the RANDOM examples remain private Factory-owned runtime/testing consumers.
They neither depend on nor build either extracted product. See [package boundaries](DESIGN.md#package-boundaries).

## Local driver

Requirements: .NET 10, Node 22+ and the exact root `packageManager` npm version.
TeamCity uses `node:24-bookworm` on Linux. Cake Frosting owns all release actions;
[build/NOTICE](../build/NOTICE) records the adapted staged-driver provenance.

```sh
dotnet run --project build -- --target Verify
dotnet run --project build -- --target SetVersion --release-version 0.7.2
RELEASE_REVISION=$(git rev-parse HEAD) dotnet run --project build -- --target DryRun --release-version 0.7.2 --dry-run
```

| Target | Behavior |
|---|---|
| Verify | Bootstrap submodules and `npm ci`; install Chromium; `npm test` (Xvfb on display-less Linux); Core and IPC installed-package check; offline release-safety tests. |
| SetVersion | Set Core and IPC to the release version and every local exact pin of either package (including IPC's Core pin), refresh the lockfile. Product versions live in their own repositories. |
| Pack | Verify, check full release revision/version and IPC's exact Core pin, pack Core and IPC, save both hashes in one source manifest and test those exact archives installed together. |
| DryRun | Pack and `npm publish --dry-run` for each archive; no publishing credentials. |
| Stage / Release | Pack; refuse if any package already has a stage for the version; then for Core, then IPC: `npm stage publish`, save the stage ID, download the stage and compare SHA-512. Release with `--dry-run` follows DryRun. No owner approval is performed. |
| VerifyRegistry | Pack the selected source again, verify each package's registry version/latest/integrity, install/test both registry packages, then create the correctly pinned GitHub Release with both archives and compare any existing assets. |

Every release target requires `RELEASE_REVISION` to equal all 40 checkout SHA characters.
Live modes require a clean tree; Stage also requires the current remote main tip.
`Stage --dry-run` is rejected. Cake's `--dryrun` prints a plan only; `--exclusive` is for a
reviewed recovery and does not establish Verify/Pack evidence by itself.

The only direct `npm publish` invocation includes `--dry-run`. The live path only stages.
The driver isolates npm user/global configs and child environments; NPM_TOKEN is supplied only
to npm stage operations, and GITHUB_TOKEN only via a private temporary header file for the
GitHub Release. It never reads or changes token rights, approves stages or bypasses 2FA.

## TeamCity configuration

| Object | ID / setting |
|---|---|
| Project | `EyeAuras_CliFactory` |
| Existing public Git root | `EyeAuras_CliFactory_Repo` |
| Main Verify | `EyeAuras_CliFactory_Verify`, `--verify-only` |
| Manual Core and IPC staging | `EyeAuras_CliFactory_Release`, `--dry-run` by default |
| Exclusive release resource | `cli-factory-release writeLock` |

Both jobs are active and run `bash build/teamcity.sh` in Linux Docker. Verify follows main;
Core and IPC staging is manual and defaults to dry-run. The plain `env.RELEASE_REVISION` default is
empty, requiring the caller to select the exact checkout SHA. Protected `npm.token`,
`env.NPM_TOKEN=%npm.token%` and inherited protected `env.GITHUB_TOKEN` remain server-side;
do not resolve them. Product jobs use their own repository roots, exclusive resources and
entry points. Factory releases only Core and IPC.

The old `EyeAuras_CliFactory_NpmRelease` configuration is retained only for migration build
history. It is paused and has no triggers; use `EyeAuras_CliFactory_Release` for releases.
TeamCity is CI; there are no GitHub Actions workflows. The obsolete create-only PowerShell
setup that described coupled direct publication is removed; use the installed teamcity-cli
for scoped native configuration. Bootstrap never changes CI configuration.

```text
teamcity-cli jobs run EyeAuras_CliFactory_Verify --wait --timeout 30m
teamcity-cli jobs run EyeAuras_CliFactory_Release --param env.RELEASE_MODE=--dry-run --param env.RELEASE_REVISION=<sha>
teamcity-cli jobs run EyeAuras_CliFactory_Release --param env.RELEASE_MODE=--stage --param env.RELEASE_REVISION=<sha>
# Only after owner npm approval:
teamcity-cli jobs run EyeAuras_CliFactory_Release --param env.RELEASE_MODE=--verify-registry --param env.RELEASE_REVISION=<sha>
```

`RELEASE_REVISION` guards a checkout; it does not select it. If main advances, choose the
original revision in TeamCity custom build settings for registry verification.

## Stage approval and recovery

`output/release/release-manifest.json` binds the version and source revision to each archive's
name, file, SHA-1 and SHA-512. `release.json` records `dry-run-verified`, `staged-unverified`,
`awaiting-2fa-approval` or `published-verified` and, per package, its integrity and stage ID.
Stage saves each stage ID **before** that package's metadata and download verification; a later
failure keeps a reviewable receipt (for example, Core staged and IPC not yet staged). TeamCity retains
`output/release/* => npm-release.zip`, including on failure. Keep this artifact.

Only the owner approves the exact stages listed in a receipt with status `awaiting-2fa-approval`
in npm Staged Packages using 2FA: approve Core first, then IPC, because IPC pins that exact Core.
Never approve a `staged-unverified` receipt, the `0.0.0-stage` placeholder or a different ID.
VerifyRegistry checks each package's version, latest, SHA-512 and installed behavior before
creating GitHub Release `v<version>` at the packed revision with both archives and the manifest.
It rejects existing tags or assets with different content. No npm OIDC provenance is claimed.

After a lost stage response, inspect `npm stage list @eyeauras/cli-factory --json` and
`npm stage list @eyeauras/cli-factory-ipc --json` before retrying. Existing stages are refused. On E403/E404 stop for owner access diagnosis; do not
widen token permissions, disable 2FA or switch to direct publication.

### First IPC publication

`@eyeauras/cli-factory-ipc` has no registry version yet. npm staged publishing supports a new
package: staging it creates the public placeholder `0.0.0-stage`, and the real version stays
private until approved. Stage therefore skips the existing-stage lookup for a package the public
registry does not know. Before the first live Stage, the owner confirms that the account owning
`npm.token` can publish new packages in the `@eyeauras` scope (a granular token limited to
selected packages must also cover `@eyeauras/cli-factory-ipc`, or the scope). The driver never
reads or changes token rights. An E403/E404 from staging IPC means that permission is missing.

## Installed package checks

`npm run test:packages` packs Core and IPC, checks both archive allowlists/licenses/exports and
installs the exact tarballs together outside the checkout. `-- --tarball /absolute/core.tgz
--ipc-tarball /absolute/ipc.tgz` checks supplied bytes. `npm run test:registry -- <version>`
tests both registry archives instead. Tests use synthetic
AppData, memory secrets and a small service-neutral command tree. Human help, NDJSON, profiles,
persistent RPC and closed pipes use real subprocesses against the installed Core; Windows also
exercises the installed DPAPI binding. The IPC check requires IPC's exact Core pin and a single
installed Core, imports its public exports, prepares a synthetic external package with the
installed `writePackageBuildManifest` and runs one hosted owner through status/stop.
No service, real profile or product source is used.

Release safety tests use stubbed npm/curl and a synthetic Git repository. They verify no direct
publish path, full revision guards, environment isolation, receipt-before-download ordering,
stage download integrity and owner approval separation.

Official reference: [npm staged publishing](https://docs.npmjs.com/staged-publishing/).
