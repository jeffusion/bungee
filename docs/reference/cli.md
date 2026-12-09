# CLI Reference

Command options are defined in the [CLI entry point](../../packages/cli/src/index.ts); default paths come from [CLI configuration paths](../../packages/cli/src/config/paths.ts).

The npm package is `@jeffusion/bungee`; its executable is named `bungee`. Use `npx @jeffusion/bungee@latest <command>` without a global installation, or install it with `npm install -g @jeffusion/bungee@latest` to use the `bungee` commands below directly.

---

## 1) Command Matrix

| Command | Description |
|---|---|
| `bungee init` | Initialize SQLite storage and persist the plugin secrets encryption key |
| `bungee oauth-callback` | Capture one local browser callback for a ChatGPT OAuth SIWC login |
| `bungee recover` | Manage identity accounts or release management protection locally; recover plugin state offline |
| `bungee start` | Start proxy server as daemon |
| `bungee stop` | Stop daemon |
| `bungee restart` | Restart daemon |
| `bungee status` | Show daemon status and health |
| `bungee logs` | Show daemon logs |
| `bungee ui` | Open dashboard in browser |
| `bungee export` | Export configuration to a JSON file |
| `bungee import` | Save configuration from a JSON file |
| `bungee upgrade` | Install the latest stable release and restart a running instance |

---

## 2) Options by Command

### `bungee init`

Creates the SQLite configuration database and its sibling `plugin-state.db` idempotently, and initializes `plugin-secrets.key` beside the configuration database. It does not create an administrator or proxy API Keys. The core launch parameter is `--initialize-config <absolute-db-path>`. The instance must be stopped; initialization holds master and ingress locks.

- `--plugin-secrets-key <base64>`: supply the encryption key during initialization. It takes precedence over `BUNGEE_PLUGIN_SECRETS_KEY`; when neither is supplied, `init` generates 32 random bytes encoded as canonical Base64.
- The final key is always persisted. The file is owner-only (`0600` on Linux/macOS, restricted ACL on Windows); command output shows its path, never the key.
- Repeated `init` reuses the existing key. A different supplied key, a malformed key or an unsafe key file is rejected without replacement. If either the configuration database or `plugin-state.db` exists without a key file, `init` requires the original key; no replacement key is generated for either database.
- `start`, `restart` and `recover` read only the persisted key. Their environment cannot override it, and they never generate a missing key. Back up this file with the databases and restore the matching key before use.

### `bungee oauth-callback`

Run this command on the machine where you open the SIWC authorization URL from the optional [ChatGPT OAuth plugin](../../plugins/chatgpt-oauth/README.md#登录与绑定). It listens only on `127.0.0.1:1455` and exits after one valid `GET /auth/callback`, cancellation, or the five-minute timeout. It takes no command options for the address or timeout and does not exchange or store tokens.

The command prints the full callback URL to stdout and operational messages to stderr. The URL contains a sensitive one-time code: paste it only into your Bungee login window, with all query parameters intact. Do not redirect it into logs or share it. If the port is occupied or the command times out, resolve the local issue and start a new login.

### `bungee recover`

Requires the whole instance stopped and the original database, environment and encryption key. The configuration database defaults to `~/.bungee/data/bungee.db`; override with `BUNGEE_CONFIG_DB_PATH`. There is no configuration-path positional argument or `--config` option on the CLI command.

For management authentication, `--plugin user-auth --action <action>` requires both stdin and stdout to be a TTY and cannot be combined with `--file`:

| Action | Behavior |
|---|---|
| `add-user` | Prompt for Username, New password and Confirm password; reject duplicate names; an empty namespace can create the first ready account |
| `reset-password` | Use the same three prompts to reset an existing username; preserve ID, bindings and disabled status; revoke that user's sessions and invalidate old login throttling; retain other users' sessions |
| `reset` | Prompt for Recovery username, New password, Confirm password, Recovery reason and Disable Turnstile?; restore the stable recovery-anchor user with its original ID and revoke all sessions; retain Turnstile unless explicitly answered `yes` |
| `release-auth` | Explicitly release mandatory protection offline while retaining identity data |

```sh
bungee recover --plugin user-auth --action reset-password
```

`add-user` and `reset-password` do not require a reason. A missing username makes `reset-password` fail. `reset` can repair a missing or damaged recovery-anchor user or local credential; unrelated damaged state is rejected. Account actions do not enable the plugin, select a provider or release mandatory protection. First-time online activation is described in the [authentication guide](../guides/authentication.md#管理认证).

Structured `kind: plugin-state` recovery reads bounded JSON through stdin or `--file <path>` (owner-only `0600` regular file). The host rejects all structured `kind: identity` requests; identity recovery requires a terminal action. Interactive recovery disables input history and hides passwords. Secrets are not passed through command arguments or environment variables. See [recovery examples](../guides/offline-recovery.md), including the native core entry point used in Docker.

### `bungee start`

- `-p, --port <port>`: set the public proxy/Ingress port
- `-w, --workers <count>`: worker process count (default `2`)
- `-d, --detach`: run as daemon (default enabled)

### `bungee restart`

- `-p, --port <port>`: set the public proxy/Ingress port
- `-w, --workers <count>`: worker process count (default `2`)

### `bungee logs`

- `-f, --follow`: stream logs
- `-n, --lines <number>`: number of lines (default `50`)

### `bungee ui`

- `-p, --port <port>`: management port (default `8089`)
- `-H, --host <host>`: management host (default `localhost`)

### `bungee upgrade`

Fetches the latest stable release from GitHub, installs its executable and bundled plugins, and waits for the result. When the instance is running on a supported Linux/macOS binary deployment, it installs and restarts that instance. When stopped, it installs and selects the release for the next start. An incomplete release asset set cannot be installed.

- `-f, --force`: explicitly reinstall even when the latest release is already selected

`init`, `start`, `restart` and `recover` use the selected local release without downloading. If no release is installed, run `bungee upgrade` first. Updating the npm CLI alone does not change the selected runtime release. Windows and source deployments show update information but do not support an online runtime restart.

Updating interrupts service. Back up the databases and matching encryption key before updating. A failed update never automatically selects an older binary: the newer runtime may already have migrated the databases. If the restart result is unknown, inspect instance status and health before issuing another update.

### `bungee export`

- `-o, --file <path>`: output file (required)
- `-p, --port <port>`: management port (default `8089`)
- `-H, --host <host>`: management host (default `localhost`)
- `-t, --token <token>`: optional Bearer administrator session

### `bungee import`

Reports `Config saved from <file>` once the configuration has been saved. Use the management UI to check whether the changes are active. If the import result cannot be confirmed, check the saved configuration before trying again; do not repeatedly import the same file without checking the result.

- `-f, --file <path>`: configuration file (required)
- `-p, --port <port>`: management port (default `8089`)
- `-H, --host <host>`: management host (default `localhost`)
- `-t, --token <token>`: optional Bearer administrator session

---

## 3) Data Directory Layout

CLI-managed default directory:

`BUNGEE_INSTALL_ROOT` overrides `~/.bungee` for the selected release, data, logs and daemon control metadata together.

```text
~/.bungee/
├── version.txt
├── bungee.pid
├── bungee.log
├── bungee.error.log
├── run/
│   └── daemon.json
├── bin/
│   └── <version>/
│       ├── bungee-<platform>
│       └── plugins/
├── data/
│   ├── bungee.db
│   ├── plugin-state.db
│   └── plugin-secrets.key
└── logs/access.db
```

`bungee.db` stores configuration, `plugin-state.db` stores plugin state and secrets, and `access.db` stores telemetry. The CLI uses `run/daemon.json` for daemon ownership and control; `bungee.pid` alone is not proof of ownership. Runtime lock files are separate from the databases; do not delete them while Bungee is running.

---

## 4) Common Operational Workflows

### Bootstrap and start

```bash
npx @jeffusion/bungee@latest upgrade
npx @jeffusion/bungee@latest init
npx @jeffusion/bungee@latest start
npx @jeffusion/bungee@latest status
```

### Tail logs

```bash
npx @jeffusion/bungee@latest logs --follow
```

### Restart with explicit worker count

```bash
npx @jeffusion/bungee@latest restart --workers 4
```

### Open dashboard

```bash
npx @jeffusion/bungee@latest ui --host localhost --port 8089
```

---

## 5) Native Runtime Commands

These arguments are interpreted by the [native runtime entry point](../../packages/core/src/main.ts), not the npm CLI. `<runtime>` denotes the release executable or `bun packages/core/dist/main.js` for a source build.

| Invocation | Behavior |
|---|---|
| `<runtime> --version` | Print the runtime version without starting the service. The npm CLI's `bungee --version` prints the CLI package version instead. |
| `<runtime> --initialize-config <absolute-db-path>` | Initialize SQLite storage for a stopped instance. The native entry point reads `BUNGEE_PLUGIN_SECRETS_KEY` when supplied but does not generate or persist a key file. For Docker, follow the [deployment guide](../guides/deployment.md#docker-compose). |
| `<runtime> --recover <absolute-db-path>` | Read a structured plugin-state request from stdin for a stopped instance. |
| `<runtime> --recover <absolute-db-path> --plugin <name> --action <action>` | Run an interactive offline recovery action in a local terminal. |
| `<runtime> --prepare-runtime-upgrade <absolute-db-path>` | Prepare the stopped instance's persisted runtime evidence for a version cutover. Use the target version and matching data and key; this is not a command for downloading or selecting releases. |
| `<runtime> oauth-callback` | Run the same browser-local SIWC callback helper without the npm CLI. |

See the [offline recovery guide](../guides/offline-recovery.md) for prerequisites, the [runtime evidence upgrade procedure](../guides/offline-recovery.md#准备运行时证明格式升级), and the [Docker Compose procedure](../guides/deployment.md#docker-compose) for the `--stopped-docker-container` variant.

## 6) Runtime Notes

Management is anonymous by default. After initializing 用户认证 (`user-auth`) in the plugin-center activation dialog, obtain a Bearer session using `POST /api/auth/login` with `{username,password,transport:"bearer"}`, then pass it through `--token` for export/import. The CLI does not save sessions. Only offline `release-auth` restores anonymous management; online disabling and imports cannot release protection.

- `start` and `restart` use absolute SQLite paths. The default configuration path is `~/.bungee/data/bungee.db`; the default telemetry path is `~/.bungee/logs/access.db`.
- Release downloads are `.tar.gz` archives containing the executable and strict built-in plugin artifacts.
- `status` reports daemon process state and identity, not listener readiness. If the state is unknown, do not start another daemon. Use management `/health/management` for management readiness and `/health/data` for confirmed data readiness; data-plane `/health` is an ordinary proxy path subject to its route protection. The CLI `--port` option does not change the management listener.
