# Bungee Docker Deployment

## Start

Set a stable, privately stored `BUNGEE_PLUGIN_SECRETS_KEY`, then initialize storage and start. The supplied Compose file uses the published image by default. Run `docker compose build` first only if you want to build the image locally.

```bash
docker compose run --rm --no-deps bungee ./docker-entrypoint.sh --initialize-config /usr/app/data/bungee.db
docker compose up -d
docker compose ps
docker compose logs -f bungee
```

Compose publishes the proxy on host `0.0.0.0:8088`. Test it locally at `http://127.0.0.1:8088` after creating a route. This listener never serves management routes.

The management UI is available at `http://127.0.0.1:8089/`. The API is under
`/api`, health under `/health`, and static assets for enabled iframe plugins under `/plugins`.
The design page is `http://127.0.0.1:8089/#/design`.

Compose binds the container's management listener to `0.0.0.0` but publishes
it on host loopback by default. Set `BUNGEE_MANAGEMENT_PUBLISH_PORT` when host
port `8089` is busy, or explicitly set `BUNGEE_MANAGEMENT_PUBLISH_HOST=0.0.0.0`
for LAN access. Keep the default loopback binding until you have enabled management authentication.

The image health check queries both `/health/management` and `/health/data` on the internal management listener. Run the same check without publishing a management port:

```bash
docker compose exec bungee /usr/app/healthcheck.sh
```

Management is anonymous until protection is selected. The user-auth plugin supplies management Cookie/Bearer sessions independently of proxy API Keys. Enable it online from the Plugins page and create or verify the administrator in the activation dialog. For offline recovery, stop the original container and use a temporary container with the same data volumes and encryption key; see [offline recovery](./docs/guides/offline-recovery.md). Releasing protection requires the offline `release-auth` action. Online disabling, configuration replacement or import cannot release it, and a failed selected provider does not restore anonymous access.

## Persistence

The supplied compose file persists exactly two volumes:

| Volume | Container path | Contents |
|---|---|---|
| `data` | `/usr/app/data` | `bungee.db` configuration and `plugin-state.db` plugin state/secrets |
| `logs` | `/usr/app/logs` | `access.db` telemetry and request log artifacts |

No JSON/YAML configuration file is mounted or read. Configuration, plugin state and telemetry are separate databases; runtime lock files are separate from them and must not be deleted while Bungee is running. Stop the entire instance before backing up data/logs and their SQLite side files; preserve the stable encryption key as well.

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8088` | Public proxy/Ingress listener; proxy-only |
| `BUNGEE_MANAGEMENT_HOST` | `0.0.0.0` in Compose | Container management listener; host exposure is controlled by port mapping |
| `BUNGEE_MANAGEMENT_PORT` | `8089` | Management listener |
| `BUNGEE_MANAGEMENT_PUBLISH_HOST` | `127.0.0.1` | Docker host address that publishes management |
| `BUNGEE_MANAGEMENT_PUBLISH_PORT` | `8089` | Docker host port that publishes management |
| `BUNGEE_MASTER_CONTROL_PORT` | `3011` | Private master control listener; host is fixed to `127.0.0.1`, never publish |
| `WORKER_COUNT` | `2` | Worker count |
| `BUNGEE_PLUGIN_SECRETS_KEY` | — | Required for standalone Docker; encryption key for plugin credentials |
| `BUNGEE_CONFIG_DB_PATH` | `/usr/app/data/bungee.db` | Absolute configuration DB path |
| `BUNGEE_ACCESS_DB_PATH` | `/usr/app/logs/access.db` | Absolute telemetry DB path |
| `LOG_LEVEL` | `info` in Compose | Runtime log level |
| `BUNGEE_INSTALL_ROOT` | `/usr/app/runtime` | Installed binary and plugin releases, selected by `version.txt` |
| `BUNGEE_PUBLIC_ORIGIN` | Unset | Explicit public HTTP(S) origin for management callbacks and Cookie/CSRF |
| `BUNGEE_TRUSTED_MANAGEMENT_PROXIES` | Unset | Comma-separated exact proxy IPs allowed to provide a client IP |

Compose reads `.env` for interpolation; it does not pass arbitrary host variables to the service. Use a service environment override to inject the optional origin and trusted proxies or override fixed settings such as `LOG_LEVEL`. Configure authentication before exposing management beyond a trusted local network.

Set the maximum client WebSocket connections in System Settings (default 512), or select no additional limit. Publish the configuration to apply it; container recreation is not required. Existing worker drain behavior may cause clients to reconnect. See [WebSocket resource limits](./docs/architecture/websocket.md#资源与关闭).

Standalone Docker deployments must inject `BUNGEE_PLUGIN_SECRETS_KEY` and keep it stable. This key is separate from administrator authentication and proxy API Keys. Never publish the private master control listener.

## Operations

```bash
docker compose logs -f bungee
docker compose restart bungee
docker compose down
```

Configuration is managed through the Dashboard or versioned API snapshots. See [Configuration](./docs/reference/configuration.md) and [Deployment](./docs/guides/deployment.md).

The Alpine-based image runs the selected native musl release binary. Dashboard binary updates only persist in the current container’s writable layer; recreation selects the image version and keeps both volumes. Check compatibility with the persisted databases before recreating a container. If pending publication prevents a catalog cutover, follow the stopped-instance [`--prepare-runtime-upgrade` procedure](./docs/guides/deployment.md#docker-compose).
