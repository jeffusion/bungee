# Architecture

## Process Model

Bungee runs one master, one stable ingress process, and one or more workers.

- The master coordinates configuration storage, plugin control, publication, admission control, worker supervision, and shutdown. Separate storage Workers execute configuration, plugin-state and observation database operations.
- The ingress process owns the stable public listener and forwards requests only to the active admission set.
- Workers are inert until they receive a validated start command. Each worker validates the configuration hash, plugin catalog hash, revision, attempt number, and activation set before listening on a private loopback port.
- Detached workers and ingress use authenticated loopback HTTP. Signed leases and fencing allow a higher-epoch master to adopt the existing data plane without interrupting active traffic.

## Request Flow

```text
client -> stable public listener -> admitted worker -> route -> service -> upstream
```

The listener selects one admitted worker per request and streams the request and response without retrying. Internal transport uses a master-generation secret and restores the original URL and host before routing.

HTTP bodies are opaque streams by default. Worker rules, explicit plugin requirements, and effective admission policies request content views only when needed; read-only views preserve original wire bytes. All HTTP response bodies share completion, cancellation, and drain handling. See [HTTP body architecture](./http-body.md) for directional rules, decoding and replay limits, SSE envelopes, and bounded observers.

## Upstream runtime observations

`GET /api/runtime/upstreams` returns a single JSON snapshot by default. With `Accept: text/event-stream`, each SSE message carries a complete snapshot, not a delta or a replay of missed events. The master samples the admitted workers once per second while there are subscribers. Subscribers share collection, but the master rechecks each subscriber's identity and `config.read` permission before delivery.

Mounted views in one management page share one stream. They discard live state on disconnection and request a fresh snapshot on reconnect. The last unsubscribe closes the stream. The topology displays observed transfer activity for 30 seconds from the last transfer; repeated snapshots do not extend the deadline.

## Revision Publication

1. An online configuration write enters the publication queue. The master starts replacement workers with the prospective revision, content hash, plugin catalog hash and activation set. Each worker compiles the snapshot and acknowledges its private port and validated hashes.
2. Ingress prepares the exact candidate cohort and its policy while the previous admission continues serving. The master rechecks the write authorization and signed ingress membership before saving.
3. The configuration storage Worker compares `expected_revision` and commits the aggregate, the exact candidate's publication ownership, and its retirement authority in one transaction. The master acknowledges the durable save.
4. The master instructs ingress to activate the prepared workers and policy together. Old workers drain within the publication policy. Exact exit evidence and retirement release free capacity for the next candidate.

If preparation fails or storage rejects the write, the master aborts the candidate admission and shuts down the candidate workers. An unknown storage result requires authoritative evidence for the original operation and candidate before the master can authorize cutover. Durable storage and verified ingress admission remain separate facts.

### In-place hot swap

A change that leaves the serving processes' contract untouched is published on the serving workers themselves instead of by replacement. The master only considers this path when the plugin catalog hash, data admission policy, global configuration, plugin activations, plugin bindings and scopes, route topology and cold route policies, and managed upstreams are all unchanged, the serving batch is the complete exact admission, and every activated plugin declares `configUpdate: 'dynamic'` in its validated manifest. Every other change, and any change whose safety cannot be proven, uses replacement.

1. Each serving worker compiles the candidate revision into a second version slot and reports the prepared slot. Nothing durable has happened yet, so a refusal here only discards the candidate.
2. The ingress prepares the candidate admission for the same physical worker batch while the previous admission keeps serving.
3. The configuration transaction commits the aggregate, the publication ownership, and an immutable in-place ledger in one step (see [storage and lifecycle](storage.md)).
4. A single ingress commit is the atomic cutover point: every new request is admitted on the candidate revision, while HTTP streams, SSE responses and WebSocket connections the previous revision already accepted keep their serving target. Worker processes are neither forked nor exited, so the serving revision advances while worker PIDs and instance IDs stay the same.
5. The workers switch their new-request routing, the master waits for the ingress handoff, then seals the previous version slot on every worker. A worker reclaims the slot only after the previous revision has no active request, WebSocket connection or auxiliary; until then the operation stays `draining` with the ledger `sealed`. The previous admission is released, the ledger becomes `released` and the operation converges.

A proven refusal from the ingress before the cutover discards the candidate slot and the prepared admission, marks the ledger `aborted` and ends the operation as a retryable `degraded` result; the publication queue then converges it by replacement. An unknown cutover result, a drain deadline that passes before every slot is reclaimed, or a master restart leaves the ledger pending (`cutover_pending`, `cutover_confirmed` or `sealed`), and recovery resumes from the ledger state together with the signed ingress status instead of cutting over again.

The master serializes ingress preparation, the durable write and cutover with admission-policy publication and settlement. Ingress reconciles live keyed state before acknowledging prepare. During preparation, old ingress requests continue to update their active state and mirror compatible updates into the prepared state. A request whose keyed update the candidate cannot represent receives a temporary admission failure before either state is debited. Cutover activates the already reconciled state. Rate-limit policy changes begin accruing credit when ingress switches.

The same publication queue handles revisions already saved by startup maintenance, offline tools and recovery. Unclaimed saved targets may be superseded without application. Once a claimed operation starts admission preparation, recovery follows its frozen identity and retirement authority.

Normal updates allow at most the serving batch plus one candidate or draining batch: `2N` workers for a configured count of `N`, excluding the master and ingress. There is no third prewarming batch during drain. Unconfirmed exits continue to occupy capacity, including after master recovery. An in-place hot swap starts no worker process and occupies no candidate capacity.

Before admission changes, the configuration database freezes the complete retired membership and replacement serving authority for the exact attempt. Drain-command deadlines are frozen after ingress handoff and before the first command; recovery reuses those deadlines. A recovering master validates and adopts active admission before starting another attempt. The subset it successfully adopts cannot substitute for the complete retirement set.

On Linux and macOS, process-lifetime locks bind authenticated descriptors to an inherited file identity. Confirmed exit is persisted before ingress releases retired admission. Cleanup success, failure or unknown is recorded separately from physical exit. Missing or uncertain evidence stops cleanup while committed active workers can continue serving. Explicit cleanup retry uses the same membership, attempt and deadlines; historical terminal failures remain audit facts.

For worker creation, a previously admitted worker with a durable exit record no longer occupies capacity once the master confirms it is absent from the fresh signed ingress registry, authenticates its stopped descriptor with failed cleanup for the same launch, and verifies its original lifetime lock is free. The master records that capacity decision before creating workers and reuses it after restarts, including after a host reboot. The master still requires a fresh signed ingress registry and counts every protected member. Failed cleanup remains recorded and does not satisfy publication attempt or retirement cleanup requirements.

Startup performs debt-only settlement after authenticated orphan cleanup and before the first publication claim, then re-reads the signed ingress registry and durable inventory. Publication claims and serialized creation permits continue to reject unproven launch debt.

For previously admitted startup launches without a publication allocation, recovery can establish missing exit and capacity facts directly from the original lifetime lock after signed cleanup proof is unavailable. The launch must be absent from the signed active, prepared and retired ingress sets. Recovery verifies the same host boot, file identity and free lock, retires the guard while holding it, then persists exit with unknown cleanup before reclaiming capacity. Missing, replaced, foreign-boot or held guards remain blocking. This proof preserves cleanup debt; it does not settle the launch or release publication cleanup requirements. An interruption between the two writes can resume from the durable exit fact and the retired original guard.

For a cancelled owner that has not begun admission preparation, the existing serial recovery scheduler rechecks late exit and cleanup evidence with capped backoff, including after master restart. These observations do not initialize workers or consume initialization-recovery attempts. Stopped safety-unknown barriers remain closed.

Publication advances through explicit execution stages: replacement readiness, ingress preparation, recording the drain boundary, cutover, ingress handoff, worker drain and exit proof, retirement release, and finalization. A run resumes at a later stage only with the corresponding evidence. The control gate evaluates storage health, durable publication and recovery records, signed ingress membership, and exit and cleanup evidence independently. A fatal publication or master shutdown cannot be reopened by a late nonfatal recovery callback.

Failure before the admission switch keeps the previous admitted set. If a restarted master authenticates the target cohort already serving, it completes ingress handoff and probes the frozen retired members. If exit is unconfirmed, management can become ready while further saves remain blocked; the serialized recovery queue resumes drain and proof after readiness. Unconfirmed exit or release never frees capacity. If an admitted worker later exits, supervision republishes using validated survivors and spawns only missing slots.

### Cold startup after an interrupted publication

The Linux image under tini can recover a replacement or in-place publication interrupted in `publishing` or `draining` after preparation started and the current revision committed. This check runs after the restart budget check and before starting ingress. A live ingress holding the instance lock keeps the normal adoption path. Daemon launches and same-process binary updates use their existing paths.

Configuration migration 14 records the authenticated ingress lock path, device and inode for each verified controller and freezes that identity when replacement drain begins. Migration 15 also freezes it when the complete replacement sets or in-place ledger are written. Each binding is immutable for its publication and recovery generation. Every startup mode checks an existing binding before claiming control or connecting to ingress. A mismatch stops startup with `ingress_lock_mismatch`. Upgrading cannot recreate missing historical evidence.

Migration 17 separates refreshes of the live ingress binding from immutable publication evidence. The master authenticates the ingress lock on attachment, after recovery and before freezing a new publication. Replacing the live lock cannot change evidence for an existing generation. During prepared publication or drain, a temporary catalog gap cannot prune installed configuration or advance its revision. A missing protected management provider still prevents startup.

The master must hold the configuration, observation, plugin-state and original ingress locks. The storage transaction checks the frozen membership against the launch inventory. Retiring workers require durable admission while unsettled. Replacement candidates can be recovered before admission is recorded when the frozen serving set and launch attempt agree. An in-place update requires the same admitted processes in both versions and a signed descriptor matching either version.

Each unsettled process must have a matching signed descriptor and its original lifetime lock must be free. All process guards must belong to the original boot. Missing or conflicting evidence, known cleanup failure, unrelated launch debt or another pending recovery prevents automatic cutover.

By default, recovery requires the same Linux boot. Migration 16 also supports recovery after a host reboot when a host-specific key was present before the interruption. At ingress verification the controller authenticates the original boot ID, lock path, device, inode and runtime and controller epochs with HMAC-SHA256. The publication freezes that record. After a boot change the master must verify the MAC and prove through `/proc/locks` that it owns the original exclusive ingress lock. Storage rechecks the evidence before commit. A changed device number or a replaced lock file can therefore require offline recovery even on the original host.

To enable this option, provision 32 random **raw bytes** once on persistent local storage outside the data and log volumes. Use a regular file with a single link, owned by the effective container UID with mode `0400` or `0600`. Bind it read-only to `/run/secrets/bungee-recovery-host-key` as shown in the [Compose example](../../docker-compose.yml). Keep the key unique to this host. Copying it with a volume or cloning it to another host defeats the host identity check. A key added after the interruption cannot authenticate a previous publication. A missing or changed key blocks cross-boot recovery without disabling same-boot recovery.

Draining a request and cleaning up a worker are separate outcomes. A signed terminal drain failure can confirm that HTTP stopped and cleanup succeeded even when the remaining exit time has reached zero. Recovery still requires matching process and deadline evidence and a free original lifetime lock. A failed or unfinished cleanup in that terminal message prevents recovery.

With all fences held, the transaction starts a new runtime epoch. Startup builds workers from the committed configuration. Historical cleanup results, pending business commands and restart tickets remain intact. The recorded cutover does not establish data readiness. Check `/health/data` and a proxy request for the target revision.

The management endpoint `GET /api/config/runtime` separates the startup result in `publication.cold_start` from the current `blocking_reason`, `target_worker_count` and `serving_worker_count`. A null serving count means fresh ingress evidence is unavailable. The cold-start worker count counts physical processes once the frozen membership is loaded and stays zero on earlier refusals. If the original proof is unavailable, including `ingress_lock_unbound` on upgrade, follow the [stopped Docker cutover procedure](../guides/deployment.md#docker-compose) after verifying that the entire instance has stopped.

The [Docker interruption regression](../../tests/manual/docker-interrupted-publication.ts) runs in the Docker CI job and uses a disposable local container, a held proxy response and a replacement publication. Run `bun --no-env-file tests/manual/docker-interrupted-publication.ts --image <local-image> --binary <musl-bungee>` with a local production image and matching Linux executable. Omit `--binary` to test the executable already in the image. It checks the drain checkpoint, SIGKILL exit, epoch change, worker replacement and the new proxy response on the same kernel boot.

## Configuration Truth

`data/bungee.db` is the only configuration truth. Plugin global activation lives in revisioned `plugin_activations`; binding enabled is a separate revisioned field. The telemetry database never controls runtime activation.

## Shutdown

Shutdown stops background supervision, drains or kills owned workers with exact exit evidence, shuts down the ingress process after admission is safe, waits for storage Worker database-close acknowledgements, and only then releases instance locks.

The Compose example allows six minutes for shutdown to cover the default five-minute drain and subsequent cleanup. Adjust the supervisor's stop timeout when using a longer drain policy. External updaters can impose their own timeout.

## Control and data readiness

The master starts control components in local dependency order before its first publication claim or worker fork. Their desired set follows the committed configuration together with unreleased publication, owned serving, ingress admission and state-lease references. Dependency closure retains providers until their consumers release the last reference. A temporarily stale ingress registry retains the last authenticated admission references.

Configuration commits advance control lifecycle independently of data-plane publication. Control reconciliation shares the management mutation queue with authentication preflight and settles an uncertain commit before stopping instances. A failed control component remains degraded, while durable save acknowledgements and unrelated control capabilities remain available. Data publication requires the control services actually consumed by its worker or ingress components and the control producers for declared ingress policies. The selected authentication provider continues to fail closed when unavailable.

A worker repair failure closes the data-plane recovery gate and stops further publication. Healthy configuration, plugin-state and observation components continue serving management and control APIs. Fatal configuration storage errors in the repair evidence or cause chain retain whole-instance failure handling.

When management is ready and data has stayed unavailable for 30 seconds, the master logs `data_plane_unavailable`. It can rebuild the serving set through the serialized publication queue only with fresh authenticated evidence of an empty admission, no tracked workers, no active publication, no recovery barrier and no unresolved launch debt. Each outage permits at most two starts at least 30 seconds apart. Deterministic failures stop those attempts. Fatal failures go to runtime failure handling after the queue releases. Restoring data readiness resets the outage counter. This mechanism never forces a container restart merely because a probe failed.

Reference-release callbacks schedule reconciliation after returning, so a control invocation can finish before its own instance drains. Shutdown stops queued control reconciliation before disposing the host.

`/health` distinguishes process liveness, management readiness, data readiness and degradation. `/health/management` and `/health/data` check the corresponding capability. A live master without confirmed serving workers is not a ready data plane. See [storage and lifecycle](storage.md) for state ownership and failure handling.

## Component failure recovery

A failed storage component freezes publication and mutation admission. In the Linux Docker deployment, verified tini supervision permits a whole-instance restart only after a durable restart ticket is recorded. The budget allows two tickets with 5-second and 30-second startup backoff. A native kernel monotonic timer bounds master exit even if its event loop stalls; sending a termination request is never an exit proof.

When a restart ticket belongs to another Linux boot, the startup gate checks the original ticket and the host signatures for the ticket and current lock binding. The frozen publication may predate the controller that issued the ticket. Both proofs must identify the same local lock. After verification the full backoff runs from the current kernel boot origin. The ticket count and history stay intact. If continuity cannot be verified, startup stops with `clock_domain_unknown`.

Unknown or exhausted budget, or unavailable whole-instance supervision, leaves a live master in stopped state instead of an exit loop. Manual shutdown releases its keepalive resources. Tickets reset only after the same physical master reports continuously healthy management and data capabilities for 30 minutes, with no sample gap exceeding 60 seconds. Ordinary restarts and wall-clock changes do not reset the budget.

## Binary updates

The master checks GitHub release metadata every six hours and exposes update information beside the dashboard version. Background checks do not download release archives, install files or restart processes. Installation requires explicit confirmation in the dashboard or `bungee upgrade`; an incomplete release asset set is not installable. Windows and source deployments provide reminders only for online updates.

On supported Linux/macOS binary deployments, an update installs the executable and its adjacent plugins, stops the current instance and uses `execve` to replace the master in the same PID. The operation interrupts traffic. Dashboard downloads stop at `awaiting_confirmation` after verification while the current service continues running. `POST /api/system/updates/confirm` accepts the same operation ID, source version and target version under the existing write permission and same-origin checks, then authorizes installation and restart. Cancelling the second confirmation or closing the page leaves the operation waiting. The confirming page starts a fixed 10-second countdown and reloads once it expires, independently of service readiness or operation status; the confirmation warns users to save drafts first. This delay does not prove that the upgraded service is ready. Refresh and reauthentication query status without resubmitting either action. Other pages refresh manually. The CLI performs the complete upgrade without this second page confirmation and waits for the result; with a stopped instance it only installs and selects the release. See the [CLI reference](../reference/cli.md#bungee-upgrade).

The official Docker image starts a release executable under tini. `BUNGEE_INSTALL_ROOT=/usr/app/runtime` contains `version.txt` with a stable `x.y.z` version and `bin/<version>/<binary-name>` with adjacent `plugins/`. The entrypoint validates the selection and executes that binary; a missing or damaged selection stops startup. It never downloads files or falls back to the image version. Same-PID replacement preserves tini as PID 1 and the master's parent; manual updates do not alter the component-failure recovery budget.

Docker updates change only the executable and bundled plugins in the current container's writable layer. They do not pull an image or access the host. Restarting that container retains the selection; recreating it restores the image's release while the data and log volumes remain. Before recreating, ensure the image release supports the persisted databases. Failed updates do not automatically roll back because a newer release may already have migrated those databases. See [Docker deployment](../guides/deployment.md#docker-compose).
