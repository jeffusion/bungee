# Web Dashboard

The dashboard is served by the management listener. The public data listener
is proxy-only and does not serve management routes.

Default URL:

```text
http://localhost:8089/
```

---

## 1) Routing Model

Management surface:

- `/` serves the dashboard shell; hash routes such as `/#/design` and
  `/#/plugins` are handled by the SPA.
- `/api/*` is forwarded to the management API router.
- `/plugins/*` serves assets only for active plugins that declare `sandbox-iframe`
  mode and the `sandboxUiExtension` capability. Native plugin pages are part of
  the dashboard, not served from this path.
- `/health` separates live, management, data and degraded; use `/health/management` or `/health/data` for readiness.
- The data listener at `0.0.0.0:8088` is proxy-only; it has no management
  paths.
- The removed `/__ui` paths return 404. There is no redirect or compatibility
  route.

---

## 2) Dashboard Functional Areas

- Route and upstream inspection
- Runtime statistics and history views
- Config fetch/update/validation
- Optional management account authentication and plugin-owned Key/route access control
- Plugin management and plugin API integration
- Log query/stream/export and cleanup operations

### Copy a route

Use **Duplicate** in **Gateway → Routes** to create a route with a `-copy`
suffix (or `-copy-2`, `-copy-3`, and so on when needed). The copy gets new
route, endpoint and binding IDs. It still references the same Services, if
any. Bungee refuses to duplicate a protected route rather than creating a
public copy. Check the serving revision before using the new route.

### Route and Service targets

Open **Gateway → Routes** and edit **Target configuration**. Use **Add target** to
choose an endpoint (EP) or an existing Service (SVC). Both kinds can coexist in
the same list; choosing a kind for the next addition does not replace existing
targets. Confirm the dialog to add the target to the draft, or cancel without
adding it. Save the Route to publish the draft.

Targets share priority groups, ordering and the current layer's selection
policy. A selected Service then uses its own pool and policies; its endpoints
are not flattened into the Route's list. Service editors use the same target
list and support the same combinations.

**Save as Service** explicitly creates a named Service from the complete target
pool, including both target kinds and its load-balancing and failover policies.
If the Route identity and its target pool are unchanged when creation finishes,
the draft targets are replaced with a reference to that Service; save the Route
to persist that reference. If either changed during creation, the current
targets are preserved and the created Service remains available to add
explicitly. Adding a direct endpoint does not create a Service.

---

## Management And Access Plugins

- Plugin switches are disabled when dependencies or guards prevent the change. The plugin center shows the reason.
- 用户认证 (`user-auth`) is initialized in its activation dialog with a username, password and password confirmation, then establishes a Cookie session. Existing accounts use password verification. The independent `/#/setup` page accepts the account and confirmed password when the selected provider is uninitialized, then returns to login. Cookie-only verification gates the existing Dashboard, navigation and plugin APIs. All logins have full management access. User administration is available, but there is no role-based authorization or local self-registration. Online disabling cannot release protection; use the offline `release-auth` action. See [authentication](authentication.md).
- With `key-access` active, open **Access → Access Control** (`/#/extensions/key-access/settings`) for the API Key and route-protection tabs. Creating, editing, or applying a Key saves its allowed routes without changing public access. The route switch controls public access independently, including routes with Key grants; revoking the final Key keeps routes protected.
- Route and Service editors contain proxy configuration only. Public requests remain anonymous even when carrying a Key, and do not consume Key rate or token budgets.
- Key rate limits depend on access control; token budgets depend on access control, metering and statistics pricing; statistics depend on metering and models-dev. Metering is a global service and cannot bind to routes or services.
- Plugin resource extensions show retained policies read-only when disabled. Publication-pending messages distinguish persisted state from confirmed enforcement.

---

## 3) Customizable Layout

### Navigation menus

Open **System → Menu management** (`/#/menus`) in the default layout to arrange navigation for
the entire instance. Built-in pages, plugin pages and administration pages can
be reordered, hidden, or moved into one-level groups. All default groups
are editable. Each compact row provides a drag handle, a clickable icon and a
visibility switch. Rows reorder immediately while dragging, with no added gaps. Move over a row
edge to insert before or after it, or over a group center to move inside.
Release inside the list to keep the draft; Escape or release outside cancels
the drag. Groups remain one level deep. **Menu actions** contains move/up/down and move-to-group
controls, plus icon reset and group rename/dissolve. Dissolving a group preserves its pages.

The default order groups pages by task:

| Entry | Pages in order |
| --- | --- |
| Dashboard | Direct link |
| Gateway | Routes, Services |
| Usage & Budget | Token Statistics, Token Budget, ChatGPT accounts |
| Access | Access Control, Users |
| Request Logs | Direct link |
| System | Global Settings, Plugins, Menu Management, User profile |

Plugin pages appear only when their plugin is active. Empty groups are omitted;
other plugin pages append after System in catalog order. This preset applies
when no layout is saved and when resetting a draft. Saved layouts keep their
order, names, icons and visibility; newly available pages append without
regrouping existing entries. For example, **Request Logs** adds a
standalone native page at `/#/extensions/request-logs/logs` when its plugin
is active. Default group titles follow the selected language until renamed.

Open [Antigravity Router](../../plugins/agy-router/README.md) from Plugin
Management at `/#/plugins/agy-router/settings`. Configure outbound
[Request Redaction](../../plugins/request-body-redaction/README.md) in the
Route or Service editor. You can choose a rule or create and bind one in the
same draft. Manage shared match conditions and inspect their references at
`/#/redaction`. Set replacements separately on each binding. In Request Logs
settings, select the rules that mask stored copies without changing traffic.
[Codex Router](../../plugins/codex-router/README.md) has no separate settings
page; configure its binding in the Responses entry route's plugin section.

Click a group name to collapse or expand its children. Rename through its action
menu; Enter or blur finishes a valid name, Escape cancels, and invalid names are
marked next to the field. **Draft preview** opens a read-only tree. **Page
actions** contains reload, reset and the read-only page catalog.

Edits and icon choices remain a draft until **Save changes**. Reset restores the
default draft; leaving with unsaved changes asks whether to discard it. Another
editor's newer revision requires reload instead of overwriting their changes.
Other browser windows refresh when brought to the foreground.

Desktop navigation fits entries in the configured order and collects overflow
in **More**, preserving group headings and page order. Below 768px, a navigation
drawer preserves the same order with collapsible groups. The direct Menu management route remains
`/#/menus` if its entry is hidden.
Hiding an entry does not revoke page access or disable its plugin. Disabled
plugin pages are absent from the editor, page catalog and navigation. Their
saved arrangement, visibility and icons are retained for re-enabling.

Pages and groups support default or user-selected icons from the complete local
Lucide, Tabler and Carbon sets. The chooser filters by collection and pages
search results; English names are fully searchable, with maintained common
Chinese keywords. Icon data is served by Bungee and works without Internet
access. Uploading images or SVG is unsupported. Navigation settings are saved
in the instance database, independently of browser-local dashboard card layouts
and proxy configuration publication.

### Dashboard cards

With no saved layout, the dashboard starts with the **LLM gateway** template.
With [LLM TPS](../../plugins/llm-tps/README.md),
[Token Statistics](../../plugins/token-stats/README.md), and
[ChatGPT OAuth](../../plugins/chatgpt-oauth/README.md) cards available, the
complete template contains 16 cards on a 30-column grid:

| Row | Cards, left to right | Column widths |
| --- | --- | --- |
| 1 | RPM, success rate, LLM generation speed, Token overview | 6 / 6 / 6 / 12 |
| 2 | ChatGPT quota, Token trend | 10 / 20 |
| 3 | Traffic topology | 30 |
| 4 | Endpoint generation speed, request trend, latency trend | 10 / 10 / 10 |
| 5 | Model generation speed, success rate trend, failure rate trend | 10 / 10 / 10 |
| 6 | Service health, upstream distribution, HTTP status codes | 10 / 10 / 10 |

If the LLM generation speed card is unavailable, average latency takes its
place. Without Token overview, the three top metrics share the row equally.
A lone quota or Token trend card spans row 2; if neither is available, the
topology moves up. Below the topology, the left column lists the available
generation breakdowns and service health. If either breakdown is unavailable,
route health is added after service health, and the cards share the column evenly.
The template does not activate plugins. Plugin cards that load asynchronously
update the default only while there is no saved layout and the user is not
editing. Saved layouts, including intentionally empty ones, are preserved.

**API gateway** remains available with five core metrics on top, full-width
traffic topology on row 2, followed by request and latency trends, service and
route health, and upstream failures.
Other plugin cards are not added automatically; available cards remain in the
card library.

KPIs extend the existing industrial cards with
sparklines and the change between the latest two completed time buckets, using
the snapshot's time bounds (success-rate changes use percentage points). A zero
request baseline followed by traffic shows an upward "New" indicator; success
and latency trends are unavailable if either bucket has no requests. Hovering
a trend shows the compared time windows. Trend charts retain their grid and visible data
points, with an added gradient fill. Distribution and health bars reuse the
industrial MetricBar, including striped warning/fault states. The minimum KPI
height fits its content and normal padding; narrower cards reserve space for
wrapped text. Mobile compact/standard KPIs use their natural content height.

Use **Customize layout** to add cards from the searchable library, drag their
headers, resize them from the lower-right corner, or choose a size preset. Undo,
cancel, and **Layout templates** work on a draft. Choosing a template replaces
the draft's desktop geometry and mobile order, and remains undoable until
**Save layout** persists the result
in this browser. Layouts are not synchronized between browsers or accounts.
The desktop board uses 30 columns: half width is 15 columns, one-third width is
10. Its base row unit is 37px; minimum KPI content fitting can increase it when
needed. Version 5 doubles the saved vertical coordinates and row spans from
versions 2–4, preserving physical card sizes, positions, and mobile preferences
while allowing finer movement and resizing steps.
Desktop geometry and mobile ordering/heights are independent; removing a card
removes it from both views. Disabled or unavailable plugins retain saved slots.
Desktop cards fill gaps above them while keeping their horizontal positions;
empty space to the left does not trigger automatic rearrangement.

Token overview uses the existing KPI footer for input, output, and cost trends.
It shares the time-series request with Token trend and compares the latest two
completed server buckets (5 minutes, 1 hour, or 2 hours for the selected range).
Unknown usage or prices show a dash; activity after a zero baseline shows New.

Request success and failure rates share the denominator `succeeded + failed + incomplete + unconfirmed`.
Running and cancelled requests do not affect the rates; cancelled requests still
count toward the total and appear in `requestCounts.cancelled`. Upstream attempts
have their own counts and rates. See [request statistics](../reference/statistics.md).

Statistics refresh every 30 seconds and pause during layout editing. Runtime
health and configuration recovery continue to use the shared runtime stores.
Failed data reads display an alert and can be retried from the refresh control.

Keyboard: arrow keys on a card handle move it; Shift + arrows resize it. Ctrl/Cmd
+ Z undoes a change, and Ctrl/Cmd + S saves. Leaving with an unsaved draft asks
whether to discard it.

Review dashboard interactions with the [manual UI checklist](../../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md#8-manual-ui-review) using an isolated local service.

---

## Request Logs

With [Request Logs](../../plugins/request-logs/README.md) active, open its
standalone page at `/#/extensions/request-logs/logs`. The list distinguishes
requests from WebSocket connections. In a request detail, **Input** and
**Output** show canonical content where available. Load native evidence
separately when a distinct, safely captured representation is available. A
body that was not captured is not an empty body. The processing timeline
shows timings by request and upstream attempt; it is separate from the
protocol content and does not imply that a failed or unconfirmed request
completed.

## Binary updates

Open the version control in the top bar and select **Check for updates**.
When the installation supports updates and a release is available, confirm
**Download update**. Once the package is ready, separately confirm **Install and
restart**. Expect a brief interruption. After the dashboard reloads, verify
the running version and check management and data readiness. If the result
is unconfirmed, check the existing operation before retrying. See the
[deployment update notes](deployment.md#docker-compose) for container
persistence and the [binary update lifecycle](../architecture/runtime.md#binary-updates).

## 4) API Surface (served under `/api/*`)

Major endpoint groups:

- Auth: `/api/auth/*`
- Config: `/api/config`, `/api/config/export`, `/api/config/import`, `/api/config/operations/:id`
- Upstream state: `/api/upstreams/:uuid/enabled`
- Stats: `/api/stats*`
- Binary updates: `GET /api/system/updates` for status, `POST /api/system/updates`
  to request a download, `POST /api/system/updates/check` to check for a release,
  and `POST /api/system/updates/confirm` to install and restart.
- Plugins: `/api/plugins*`
- Logs: `/api/logs*`
- Navigation and offline icons: `/api/ui/menus`, `/api/ui/icons/*`

---

## 5) Security Notes

- Management is anonymous by default. 用户认证 (`user-auth`) protects management after activation. Use offline, local-terminal `release-auth` to explicitly restore anonymous access. An installed-provider failure preserves authentication; startup clears an absent provider's selection along with its obsolete plugin records. See [authentication](./authentication.md).
- Plugin asset serving performs path traversal checks and file-type allowlisting.
- CSP and additional browser security headers are applied for plugin HTML assets.
