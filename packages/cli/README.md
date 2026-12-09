# Bungee CLI

`@jeffusion/bungee` installs Bungee runtime releases and manages a local reverse proxy and AI gateway daemon. It runs on Node.js without runtime npm dependencies. Docker remains a separate deployment option.

Local runtime targets are Linux x64 and arm64 (glibc or musl) and macOS x64 and arm64. Linux x64 uses Bun's baseline build; the host still needs a compatible CPU, kernel and libc. `upgrade` requires `tar`, and `logs --follow` requires `tail`. `config export`, `config import` and `oauth-callback` can run on other Node.js platforms without installing a Bungee runtime.

## Install and start

Install the CLI globally, or replace each `bungee` invocation with `npx @jeffusion/bungee@latest`:

```sh
npm install -g @jeffusion/bungee@latest
bungee upgrade
bungee init
bungee start
bungee status
```

`upgrade` installs or selects the native runtime. `init` creates storage and persists the plugin encryption key. `start` launches the selected runtime in the background without downloading a release.

| Command | Purpose |
|---|---|
| `upgrade`, `init` | Install the native runtime and initialize storage, respectively |
| `start`, `stop`, `restart`, `status` | Manage the daemon; `status` reports identity, version and readiness separately |
| `logs`, `logs --error` | Read stdout or stderr; add `--follow` to stream |
| `ui` | Open the dashboard or print a URL to open manually |
| `config export --file <path>`, `config import --file <path>` | Export or save configuration through the management API |
| `recover` | Recover a stopped instance |
| `oauth-callback` | Capture one browser callback on loopback |

An optional `~/.bungee/.env` (or `.env` under `BUNGEE_INSTALL_ROOT`) persists local settings such as `PORT`, `WORKER_COUNT` and `BUNGEE_MANAGEMENT_PORT`. Flags override process environment values, then file values, then defaults. The file is not a shell script and cannot supply the plugin encryption key or internal control values.

See the [CLI reference](https://github.com/jeffusion/bungee/blob/main/docs/reference/cli.md) for the full command and environment contracts, and the [deployment guide](https://github.com/jeffusion/bungee/blob/main/docs/guides/deployment.md) for data paths, backups and Docker.
