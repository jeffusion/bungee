# Development Guide

This guide covers the current monorepo workflow for Bungee.

---

## 1) Prerequisites

- Bun `1.4.2` (the version fixed by the project, Docker and CI)
- Node.js `>=18` (for ecosystem/tooling compatibility)

---

## 2) Monorepo Structure

```text
.
├── packages/
│   ├── core/    # runtime engine
│   ├── cli/     # CLI binary
│   ├── llms/    # protocol conversion facade
│   ├── types/   # shared TS types
│   └── ui/      # dashboard frontend
├── plugins/    # bundled, independently activated plugins
├── docs/
├── scripts/
└── docker-compose.yml
```

Package roles:

- `core`: master-worker runtime, request handling, plugin runtime, API/UI handlers
- `cli`: installation, initialization, offline recovery, daemon and configuration commands; see the [CLI reference](../reference/cli.md)
- `llms`: reusable protocol conversion and public plugin facade
- `types`: shared contract types used by core and tooling
- `ui`: Svelte dashboard build artifacts bundled into core
- `plugins/`: separately declared plugin manifests and server/control/ingress or UI entries; build output ships alongside the runtime

---

## 3) Key Scripts

Root scripts from `package.json`:

| Script | Purpose |
|---|---|
| `bun run start` | run core from source without watch mode |
| `bun run dev` | run core from source in watch mode |
| `bun run test` | build current artifacts, then run unit and integration regressions |
| `bun run test:plan --base <ref>` | print the cumulative changed-file scope as JSON; no build or tests |
| `bun run test:affected --base <ref>` | build if required, then run all unit tests and selected integration files |
| `bun run test:fast` | run unit tests without databases, services, child processes or browsers |
| `bun run test:integration` | run tests with isolated local resources |
| `bun run benchmark` | measure synthetic body resource usage |
| `bun run build` | build types + llms + widgets + UI + bundled UI + core + CLI |
| `bun run build:full` | build + binary packaging |
| `bun run build:clean` | remove workspace `dist` directories, local `bin/bungee-*` outputs and bundled UI source |
| `bun run build:types` | build shared types package |
| `bun run build:llms` | build protocol conversion package and plugin facade |
| `bun run generate:widgets` | generate the native widget registry from plugin manifests |
| `bun run build:ui` | build UI package |
| `bun run bundle:ui` | embed built dashboard assets in core |
| `bun run build:core` | build core package |
| `bun run build:cli` | build CLI package |
| `bun run build:binaries` | build standalone binaries |
| `bun run check:architecture` | run architecture and test-hygiene checks and their unit tests |

---

## 4) Local Development Workflow

Follow [Run from source](../../README.md#from-source) to install dependencies,
run the initial full `bun run build`, and initialize isolated SQLite storage
with a stable plugin secrets key. Keep the same paths and key when starting
Bungee. Use `bun run dev` for watch mode or `bun run start` without watching
files. Rebuild when generated UI, shared packages or compiled plugin entries
change.

To run the complete regression, use `bun run test` from the repository root.

Dashboard default endpoint:

```text
http://localhost:8089/
```

The public listener at `0.0.0.0:8088` is proxy-only. The management API is
under `/api`, active sandbox iframe plugin assets under `/plugins`, and health under
`/health`. The design page is `http://localhost:8089/#/design`.

---

## 5) Build Pipeline Notes

Production build chain (root `build`) includes:

1. Build shared types and llms
2. Generate widget registry
3. Build UI and bundle its assets into core
4. Build core, storage Worker entries and external plugins
5. Build CLI

This ensures UI and runtime artifacts are synchronized.

The core build runs `packages/core/scripts/generate-icon-resources.ts` before
bundling. It reads the locked Iconify JSON dependencies, builds the name indexes
and embeds compressed offline geometry in generated `src/ui/icon-resources.ts`.
Do not edit that output. To add a collection, declare its data dependency and
register it in `packages/core/src/ui/icon-collections.ts`; discovery, validation
and search use that registry without frontend changes. Keep collection licenses
in the generated metadata. Validate representative icons and default mappings,
not every icon in a complete collection.

---

## 6) Testing Strategy

Tests belong to the module whose responsibility they primarily verify: `packages/<package>/tests/`, `plugins/<plugin>/tests/`, or `scripts/tests/`. Cross-module workflows belong to root `tests/`. Each owner uses only the directories it needs:

- `unit/`: pure behavior with injected fakes; no real database, listener, subprocess or browser.
- `integration/`: real local databases, services and process contracts.
- `helpers/`: explicit setup, waiting and cleanup; importing a helper must not allocate resources.
- `fixtures/`: data and components loaded by the tested system.

Review UI interactions and presentation manually using the design system. Automated regressions cover business rules, service contracts and process behavior.

Use a descriptive kebab-case `<behavior>.test.ts`; the directory identifies its layer. Tests never import other test entries, and production code never imports tests. Keep snapshots beside their tests; keep databases, screenshots, logs and measurement results outside the checkout.

`bun run test` builds before the two test categories. Run an initial build before using category commands directly, and rebuild whenever the tested SDK or artifact changes. Bun discovers categories by path substring, with helper, fixture, manual and generated directories excluded in `bunfig.toml`; there is no separate test list.

The build command only builds. Unit tests include assertions for the check
tools; `bun run check:architecture` explicitly runs the [gateway architecture](../../scripts/checks/check-gateway-architecture.ts)
and [test hygiene](../../scripts/checks/check-test-hygiene.ts) checks and their
unit tests.

### Changed-file validation

From the repository root, choose an explicit baseline:

```bash
bun run test:plan --base origin/main
bun run test:affected --base origin/main
```

Local selection includes cumulative commits, staged and unstaged edits, and unignored new files. Renames and deletions consider both paths and the dependencies in both trees. Plans record the baseline commit, tested commit and content identity; a local working-tree identity is a SHA256 fingerprint, while committed CI plans use the Git tree SHA. A missing baseline or unreadable Git/configuration fails instead of producing an empty scope.

The optional `--head SHA` records the PR source identity as a full 40-character lowercase hexadecimal SHA. It does not select the checkout or require that source commit to exist locally. Branch names, shortened SHAs and malformed values are rejected. Local plans may omit this metadata; generating a CI proof requires it.

All non-documentation changes run the complete unit category. Integration selection takes the union of these rules:

| Change | Additional scope |
| --- | --- |
| Explicit documentation, license, Agent-rule or skill paths | No product build or application tests when the entire change is documentation |
| UI or plugin UI | Build and unit tests |
| Plugin server | Plugin and reverse-dependent plugin integration and core/root integration |
| Plugin manifest | Plugin-server scope |
| CLI | CLI/core/root integration |
| LLMS | LLMS/core/root integration, SDK-consuming plugins and their reverse dependencies |
| Core, shared types, tools, dependencies, build configuration or CI | Full regression |
| Test entry | Changed surviving entry, with the full unit category |
| Module helpers/fixtures | All owner tests plus confirmed cross-module consumers |
| Root helpers/fixtures, unknown paths or an executable module without tests | Full regression with an explanation |

The rules and dependency discovery live in [test-selection.ts](../../scripts/checks/test-selection.ts); the entry point is [select-tests.ts](../../scripts/checks/select-tests.ts). Documentation exemptions are path based; fixture Markdown is input data. Additions are discovered from directories, not a test-file whitelist. When adding modules or cross-module dependencies, maintain the rules and their tests. Do not silently broaden documentation exemptions or report an affected run as full validation.

`test:affected` handles its own build. Category commands still require an initial/current build and always run the whole category. Plan-only mode never builds. CI consumes one committed plan per run; execution records and native Bun timings remain outside versioned source. Execution rejects stale commit/tree identities.

### CI and releases

Development branches submit PRs directly to `main`. The [CI workflow](../../.github/workflows/ci.yml) runs on pull
requests targeting `main`, including subsequent updates, and as the reusable full-validation workflow invoked by [Release](../../.github/workflows/release.yml).
The Linux and macOS test jobs must pass before a PR can merge into `main`,
and its branch must be up to date with `main`. Windows CI is disabled; the active matrix covers Linux and macOS.

PR planning compares the PR base SHA with the actual checked-out test commit, covering the entire PR rather than the latest push. Each Linux/macOS workspace builds once and completes all fast tests. Integration runs serially with `--isolate` in a separate job. Jobs own independent workspaces and ports; artifacts are bound to their platform and code tree, including the generated UI assets, offline icon resources and widget registry sources. The final checks verify native executed-file records: missing, failed, cancelled or unexpectedly skipped work cannot pass. For a plan that is not documentation-only, the Linux Docker job builds the production image without pushing it and verifies its selected version, executable and adjacent plugin directory. The final proof also requires this job to succeed when it is planned.

`testCommit` and `tree` identify the tested checkout; `head` and `pr` identify the source PR; `runId` and `runAttempt` identify the execution producing the proof. Proof generation takes the source SHA from the test plan. Release checks it against the PR head independently obtained from GitHub. These identities need not share a commit SHA: PR CI can test a merge commit, and a rebase merge can produce different commits with the same tree.

A push to `main` starts Release.
Before publishing, Release verifies that the pushed commit is the final commit
of a merged PR targeting `main`, that its latest PR CI run and both Linux/macOS
test jobs succeeded, and that the release Git tree matches the tree recorded by
that CI run. The proof records scope (`none`, `affected`, or `full`), run/attempt identity and both platform results. Comparing trees supports rebase merges even when commit SHAs
change. Only a successful two-platform full proof for the same tree can be reused. Otherwise Release calls the shared full CI workflow on the release commit before entering the release environment, obtaining publishing credentials, changing versions or uploading artifacts. Missing, expired or old-format `tested-pr` artifacts block publication; rerun
the PR CI before retrying Release. Artifacts are retained for 14 days.

For full release validation, the checkout and comparison baseline both use the release commit, while the source SHA remains the original PR head. Explicit full mode selects all tests even when the comparison is empty. The resulting full proof records the Release run and attempt that executed it; the preceding PR proof remains bound to its own PR CI run and attempt.

Keep the required checks `test (ubuntu-latest)` and `test (macos-latest)` bound
to GitHub Actions, with strict status checks enabled. Do not require
`test (windows-latest)` while the Windows job is disabled. Release uses a
repository-scoped GitHub App installation token for semantic-release to commit
package versions and `CHANGELOG.md` and create the GitHub release. The release
verification also applies when an administrator bypasses merge rules. npm
publishing uses Trusted Publishing via GitHub Actions OIDC (`id-token: write`),
not the GitHub App token or a stored npm publishing token. Release metadata
commits include `[skip ci]`. Release serializes publishing and checks that remote
`main` still points to the selected commit before invoking semantic-release.

When semantic-release publishes a new version, separate jobs check out the
published release commit and verify its version. They push version and `latest`
tags to GHCR and build and upload standalone binary archives to the GitHub
release. They do not publish these artifacts when no new version is released.

Recommended local pre-PR checks:

```bash
bun run test
```

---

## 7) Contribution Conventions

- Use Conventional Commits
- Keep PRs focused and incremental
- Add/adjust tests for behavior changes
- Update docs when configuration or operational behavior changes
- UI and plugin UI changes must follow [component ownership and style isolation](../../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md#347-mandatory-component-ownership-and-style-isolation): extract repeated DOM into shared components and keep component CSS scoped. Ad hoc global styles are forbidden; any genuine exception needs a documented reason, narrow scope, explicit review and browser verification.

### Investigating intermittent shutdown failures

The runtime emits `Shutdown step failed` at the failing operation before errors
are aggregated. Its `shutdown` object includes the cleanup `stage`, elapsed time,
and a bounded, redacted error chain with the original error codes and stack.
Worker shutdown failures report expected/confirmed counts and up to 16
unconfirmed PIDs. Exit probes distinguish `exact`, `unknown`, `threw`, and
`not_run`, retain whether an identity was captured, and report the probe count.
Ingress evidence also includes the shutdown command outcome, probe timeout, and
whether that deadline was reached. A `process_identity_probe` record retains
underlying OS/query errors before they become an `unknown` result.

When the canonical lifecycle test fails, its CI output includes
`shutdownDiagnostics`, the child's PID/exit code/signal, and `windowStatus`.
Diagnostics are read from that child's frozen app and daemon log windows and
filtered by `reporterPid` to exclude a competing process sharing an app log; the
last 16 recognized records are included, with `shutdownDiagnosticsTruncated`
when older records were omitted. `truncated` or `unavailable` means the
captured evidence is incomplete. Do not infer a runtime or test-framework root
cause from an empty diagnostic list or from one successful retry.

Fault-injection tests verify evidence extraction and redaction even when the
intermittent failure cannot be reproduced. Diagnostic logging does not change
shutdown deadlines, retries, cleanup order, or the required exit proof.

### Cross-process publication deadlines

Drain-start (C) and worker-exit (E) deadlines use a shared kernel clock, not Bun's
process-relative `process.hrtime.bigint()`. Linux uses `CLOCK_BOOTTIME`, macOS uses
`CLOCK_MONOTONIC_RAW`, and Windows uses `QueryPerformanceCounter`; suspend time
consumes these windows. The system-library bindings initialize before controller
or worker admission and fail closed if unavailable.

The `kernel-monotonic-v1:` deadline identity binds the clock domain. Processes
must agree on this domain and boot identity before interpreting deadlines.
A failed domain/boot match retains worker ownership instead of inventing an exit
proof or restarting the deadline.

## Tool locations and execution

Run commands from the repository root unless a tool specifies otherwise. Permanent tools live under `scripts/`; package-only tooling stays in its package.

| Location | Entry | Inputs, outputs and side effects |
| --- | --- | --- |
| `scripts/build/` | Root build commands | Sources/manifests → dist, generated widgets, bundled UI and binary archives; overwrites generated artifacts |
| `scripts/checks/` | `bun run check:architecture`, `test:plan`, `test:affected` | Source AST and UI source scans, plus changed-file test selection; [CI proof](../../scripts/checks/test-proof.ts) verifies recorded execution |
| `scripts/runtime/` | Docker entrypoint and health check | Container environment → process launch or management-readiness exit status |
| `scripts/release/` | `version:sync`, `publish:dry`, `publish`, `release:binaries` | Version, registry/GitHub credentials and artifacts → version changes or external publication; publishing needs authorization |
| `tests/benchmarks/` | Body resource measurement | Synthetic payloads → resource/latency metrics; no production data |

`generate-favicons.ts` also requires `rsvg-convert` and regenerates `packages/ui/public` icon assets. `version:sync <version>` writes root and workspace package metadata. Binary upload requires an explicit release tag and credentials; consult its argument validation before use. Temporary diagnostics and evidence belong outside versioned source.

The release tool resolves the repository root from its own location. `--dry-run` still performs a full build, but packs into a temporary directory outside the project, removes that directory on exit, and restores package.json. It preserves existing repository tarballs. Binary upload failures during manual publishing return a nonzero exit code; packages already published to npm remain published. Follow the error message to retry the upload after fixing the failure.

### Built runtime and storage

The integration category checks the built JS runtime and storage over loopback HTTP.

```bash
bun test --isolate tests/integration/real-process-canonical.test.ts
```

It uses private temporary storage and local upstreams to verify that Cookie and Bearer sessions and the saved proxy route survive a clean restart, and that authenticated management stays available without serving workers. It checks owned process exit and port closure. Credential revocation and offline account recovery are covered by the authentication and recovery integration tests. Passing JS tests does not establish native or other-platform acceptance.

Manual native storage acceptance also exercises credential revocation and offline account recovery. Pass the path to a built binary:

```bash
bun tests/manual/storage-native-acceptance.ts /absolute/path/to/bungee-linux
```
