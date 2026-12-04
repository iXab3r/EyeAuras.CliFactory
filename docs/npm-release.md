# Core and IPC build and staged npm releases

Factory releases **@eyeauras/cli-factory** (Core) and **@eyeauras/cli-factory-ipc** (IPC)
together at one version, by owner decision ([#111](https://github.com/iXab3r/EyeAuras.CliFactory/issues/111)).
IPC pins that exact Core version; IPC is staged first and Core is approved first. Product package names, bins, profiles and
credentials are owned by the independent [teamcity-cli](https://github.com/iXab3r/teamcity-cli)
and [youtrack-cli](https://github.com/iXab3r/youtrack-cli) repositories. Each product pins a
published Core version exactly and releases independently. Factory never publishes their archives.
Products pin Core and, when they host commands over IPC, the IPC package at the same exact version.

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
| SetVersion | Set Core and IPC to the release version and every local exact pin of either package in dependencies, devDependencies, peerDependencies and optionalDependencies (including IPC's Core pin), refresh the lockfile. Product versions live in their own repositories. |
| Pack | Verify, check full release revision/version and IPC's exact Core pin, pack Core and IPC, save both hashes in one source manifest and test those exact archives installed together. |
| DryRun | Pack and `npm publish --dry-run` for each archive; no publishing credentials. |
| Stage / Release | Pack; list stages of both packages and refuse if any has a stage for the version; then for IPC, then Core: `npm stage publish`, save the stage ID, download the stage and compare SHA-512. Release with `--dry-run` follows DryRun. No owner approval is performed. |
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
name, file, SHA-1 and SHA-512. `release.json` records the overall status (`dry-run-verified`,
`staged-unverified`, `awaiting-2fa-approval` or `published-verified`), the `approvalOrder` and,
per package, its integrity, stage ID and `state`: `not-staged`, `staged-unverified` (stage ID saved,
metadata or download check pending or failed) or `verified`. Stage saves each stage ID **before**
that package's checks, so a failure keeps a reviewable receipt. TeamCity retains
`output/release/* => npm-release.zip`, including on failure. Keep this artifact.

Stage first lists the stages of every package; only npm's definite E404 for a name that does not
exist yet counts as "no stages", and any other failure stops. It refuses to continue while any
package has a stage for the version. It then stages **IPC before Core**: a first-publication
permission failure (E403/E404 for the new name) happens before anything is staged.

### Approval order

Only the owner approves, with 2FA, the exact stage IDs of a receipt with status
`awaiting-2fa-approval`, in its `approvalOrder`: **Core first, then IPC**. Approval publishes
immediately and cannot be undone or reused for another build of that version. IPC pins this exact
Core, so approving IPC while that Core is not public publishes an IPC that cannot be installed.
Approve the Core stage, confirm `npm view @eyeauras/cli-factory@<version> version` answers, then
approve the IPC stage. Never approve a receipt that is `staged-unverified`, the `0.0.0-stage`
placeholder or a different ID. If Core was approved but IPC must not be (for example, its stage
failed verification), reject the IPC stage and release the next patch version for both packages;
a published version cannot be replaced.

VerifyRegistry checks each package's version, latest, SHA-512 and installed behavior before
creating GitHub Release `v<version>` at the packed revision with both archives and the manifest.
It rejects existing tags or assets with different content. No npm OIDC provenance is claimed.

### Recovery after a failed, partial or lost stage

A rerun never stages a second copy: Stage refuses while any stage of the version exists and prints
the package names and stage IDs it found. To recover:

1. Open the failed build's `npm-release.zip` and read `release.json`. Every package with a stage ID
   was staged, whatever its `state`.
2. Reject each of those stages on npmjs.com (package, Staged Packages, Reject) or with
   `npm stage reject <stage-id>` as the owner. If the response of a stage was lost, check
   `npm stage list @eyeauras/cli-factory --json` and `npm stage list @eyeauras/cli-factory-ipc --json`.
3. Fix the cause and run Stage again for the same revision.

On E403/E404 while staging, stop for owner access diagnosis; do not widen token permissions,
disable 2FA or switch to direct publication.

### First IPC publication

`@eyeauras/cli-factory-ipc` has no registry version yet. npm staged publishing supports a new
package: staging it creates the public placeholder `0.0.0-stage`, and the real version stays
private until approved. Before the first live Stage, the owner confirms that the account owning
`npm.token` can publish new packages in the `@eyeauras` scope (a granular token limited to
selected packages must also cover `@eyeauras/cli-factory-ipc`, or the scope). The driver never
reads or changes token rights. An E403/E404 from staging IPC means that permission is missing;
because IPC is staged first, nothing has been staged yet in that case.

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
