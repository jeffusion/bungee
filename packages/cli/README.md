# Bungee CLI

`@jeffusion/bungee` installs Bungee runtime releases and manages a local reverse proxy and AI gateway daemon. It runs on Node.js without runtime npm dependencies. Docker remains a separate deployment option.

Local runtime targets are Linux x64 and arm64 (glibc or musl) and macOS x64 and arm64. Linux x64 uses Bun's baseline build; the host still needs a compatible CPU, kernel and libc. First-time runtime installation with `init` and explicit updates with `upgrade` require `tar`, and `logs --follow` requires `tail`. `config export`, `config import` and `oauth-callback` can run on other Node.js platforms without installing a Bungee runtime.

## Install and start

Use Node.js 18 or newer. The npm package installs the `bungee` command, not the proxy server. On first use, `bungee init` downloads the latest stable runtime and bundled plugins for your platform from GitHub Releases, then initializes local storage. If a working runtime is already installed, `init` reuses it offline without upgrading.

For a new instance, run these steps in order. Resolve any error before moving to the next step.

```sh
# 1. Install the bungee command.
npm install -g @jeffusion/bungee@latest

# 2. Install the runtime if needed, initialize both databases, and save the key.
bungee init

# 3. Start the installed runtime in the background without downloading it again.
bungee start

# 4. Check the running version; management and data should both be ready.
bungee status

# 5. Once ready, open the dashboard.
bungee ui
```

To skip the global install, omit step 1 and replace `bungee` at the start of each remaining command with `npx @jeffusion/bungee@latest`.

`bungee ui` tries `http://localhost:8089/` by default and prints a URL if the system opener is unavailable. The default management listener binds to `127.0.0.1:8089`. For a custom listener, check `Management URL` in `bungee status`, then open it manually or pass `--host` and `--port`.

For day-to-day operation, choose the command you need:

```sh
# Follow the daemon log; Ctrl+C stops following, not the daemon.
bungee logs -f

# Show stderr if the service is not ready or startup failed.
bungee logs -e

# Stop the daemon when you no longer need it.
bungee stop
```

| Command | Purpose |
|---|---|
| `init` | Install the runtime if needed, then initialize storage and the plugin encryption key |
| `upgrade` | Update to the latest stable runtime; add `--force` to reinstall when already on that release |
| `start`, `stop`, `restart`, `status` | Manage the daemon; `status` reports identity, version and readiness separately |
| `logs`, `logs --error` | Read stdout or stderr; add `--follow` to stream |
| `ui` | Open the dashboard or print a URL to open manually |
| `config export --file <path>`, `config import --file <path>` | Export or save configuration through the management API |
| `recover` | Recover a stopped instance |
| `oauth-callback` | Capture one browser callback on loopback |

An optional `~/.bungee/.env` (or `.env` under `BUNGEE_INSTALL_ROOT`) persists local settings such as `PORT`, `WORKER_COUNT` and `BUNGEE_MANAGEMENT_PORT`. Flags override process environment values, then file values, then defaults. The file is not a shell script and cannot supply the plugin encryption key or internal control values.

See the [CLI reference](https://github.com/jeffusion/bungee/blob/main/docs/reference/cli.md) for the full command and environment contracts, and the [deployment guide](https://github.com/jeffusion/bungee/blob/main/docs/guides/deployment.md) for data paths, backups and Docker.
