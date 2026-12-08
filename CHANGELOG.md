# Changelog

## 0.7.4

### Fixed

- A POSIX IPC owner reuses its private runtime directory without requiring permission to change its mode.
- Usage errors suggest the full command path and required inputs for a uniquely identifiable command.
  Human, JSON and RPC clients receive the same suggestion, including the selected profile.

## 0.7.3

### Fixed

- `group typo --help` fails with `unknown command` and the suggestion, as `group typo` does, instead of
  printing the group's help as if the mistyped command existed (agents took it for the command's help).

### Changed

- `profile show` returns `{name, default, values}`: `default` says whether commands without `--profile`
  use this profile.

## 0.7.2

### Added

- `@eyeauras/cli-factory-ipc` is published to npm for the first time, released together with Core
  at the same version and pinning that exact Core
  ([#111](https://github.com/iXab3r/EyeAuras.CliFactory/issues/111), owner decision). External
  consumers depend on both published packages instead of prepared tarballs. The release driver
  packs, stages, download-verifies and registry-verifies both archives; the owner approves both
  npm stages with 2FA, Core first.

### Fixed

- Optional IPC no longer rehashes the package and its installed dependencies on every hosted
  invocation ([#109](https://github.com/iXab3r/EyeAuras.CliFactory/issues/109)). Clients read
  only build manifests and dependency package.json files and stat dependency folders; a starting
  host verifies the package bytes once and refuses to start on a stale build. A running owner keeps
  serving the build it verified; in-place edits without a new manifest are refused when the next
  owner starts. Dependencies are identified by package.json plus their installed folder's identity,
  so any reinstall changes identity in project and global installs. Patching installed dependency
  files in place is not detected, and separate installed copies no longer share an identity.
- `SetVersion` writes `&&` and `+` in package.json literally instead of as JSON Unicode escapes.

## 0.7.1

- Core 0.7.1 preserves quiet exit 141 at observed stdout EPIPE boundaries across CLI and RPC,
  while retaining command/cleanup failures and disposing resources.
- Factory releases Core through verified npm stages and owner approval. TeamCity and YouTrack
  products have independent source and release ownership.

## 0.7.0

### Breaking changes

- YouTrack offset lists use `--page-size`/`--start` instead of `--top`/`--skip`.
  Library options likewise use `pageSize`/`start`. Lists now return
  `{ count, items, hasMore, nextStart }`; read rows from `items` rather than the result itself.
  `hasMore: null` means completeness is unknown. Native activity cursor commands retain their
  existing flags and result objects. See the [migration guide](https://github.com/iXab3r/youtrack-cli/blob/71d67275a9c4cf6ed91de01ac751d6553e997ee3/README.md).

### Fixed

- Complete YouTrack issue selections validate every generated page window before dispatch,
  advance by actual returned rows and reject incomplete or over-budget selections.
- TeamCity pagination preserves sparse continuation and partial-failure causes, rejects malformed
  page responses and checks offset arithmetic. Both integrations honor cancellation between pages.

### Added

- Core exports `advanceOffset` for checked pagination arithmetic without imposing content ceilings.

## 0.6.1

### Fixed

- Diagnostics redact known values across mixed-case percent escapes and later copies, and visibly
  escape terminal controls while retaining useful native codes, causes and stack locations.
- TeamCity improves help, build summaries and artifact browsing, including safer artifact follow-ups.
- Installed-package verification reduces filesystem scheduling overhead; external IPC fixtures honor
  the configured temporary directory.

### Breaking changes

- YouTrack `issues batch apply` now fails with `batch.incomplete` when any row is `failed`,
  `uncertain` or `unattempted` ([#33](https://github.com/iXab3r/EyeAuras.CliFactory/issues/33)).
  CLI callers must handle exit code 1 instead of relying on exit 0 plus `status: incomplete`.
  The full summary remains on stdout in human/JSON mode, with the reason on stderr (`--json`
  uses one machine-error line). JSON-RPC returns `error.data.code` and `error.data.result`;
  programmatic `execute` rejects with a `CliError` carrying `.result`. Counts, every row and
  `failedRows` save metadata remain in that summary. Fully completed batches still succeed.
  Check uncertain rows in YouTrack before resubmitting; they remain excluded from `--failed-rows`.
