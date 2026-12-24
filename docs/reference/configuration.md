# 配置参考

Bungee 将配置存储在 SQLite 中。配置存储工作线程独占 `data/bungee.db`，主进程协调写入，数据面工作进程接收不可变的修订快照，不读取配置文件。

## 存储路径

| 数据 | 默认路径 | 修改方式 |
| --- | --- | --- |
| 配置 | `data/bungee.db` | `BUNGEE_CONFIG_DB_PATH` |
| 插件状态和密钥 | `data/plugin-state.db` | 始终与配置数据库位于同一目录 |
| 遥测数据 | `logs/access.db` | `BUNGEE_ACCESS_DB_PATH` |

覆盖配置和遥测数据库路径时，请使用绝对路径。[npm CLI](cli.md#持久化本地环境) 会在启动原生运行时之前，将通过 CLI 设置的相对路径按调用目录解析。不支持 `CONFIG_PATH`，也不支持 YAML 或 JSON 配置文件。

## 认证与路由保护

默认允许匿名访问管理面，代理路由默认公开。启用可选的用户认证插件（`user-auth`）时，可在控制台的启用对话框中输入用户名、密码和确认密码来创建首个账号；账号已存在时改为验证账号。强制管理保护独立于普通配置导入和导出；要显式恢复匿名管理，请离线执行 `release-auth`。启动时会清除已不在已安装插件目录中的插件记录，包括已移除的管理提供方选择，详见[存储契约](../architecture/storage.md#管理能力与健康)。可选的访问控制插件（`key-access`）管理 API Key 和受保护路由集合。启用后，可通过默认导航中的 **访问管理 → 访问控制**（`/#/extensions/key-access/settings`）进行设置。路由和服务编辑器没有认证字段。参见[认证与插件用法](../guides/authentication.md)。

Key 的授权范围与路由保护独立：为 Key 选择允许访问的路由不会保护这些路由；需要单独设置路由保护。撤销最后一个 Key 不会解除保护。公开路由上的请求即使携带 Key，也仍按匿名请求处理，不消耗该 Key 的速率或令牌用量额度。停用访问控制插件前，必须显式解除所有路由保护，并满足插件依赖约束。

Key、管理员会话和插件用量账本属于普通代理配置之外的持久运行状态。持久化保护机制保留路由保护；已安装的提供方失效时拒绝访问。认证由插件提供，写入配置时拒绝全局或路由层级的 `auth` 字段。

## 控制面 API

| 操作 | 端点 |
| --- | --- |
| 读取当前修订 | `GET /api/config` |
| 替换聚合配置 | `PUT /api/config` |
| 校验聚合配置或预览导入 | `POST /api/config/validate` |
| 复制路由 | `POST /api/routes/duplicate` |
| 查询发布操作 | `GET /api/config/operations/:id` |
| 重试降级发布或已停止的活动清理 | `POST /api/config/operations/:id/retry` |
| 导出快照 | `GET /api/config/export` |
| 导入快照 | `POST /api/config/import` |
| 查看运行中的工作进程和发布状态 | `GET /api/config/runtime` |
| 查看已提交配置的路由正文处理计划 | `GET /api/runtime/routes` |
| 查看活动工作进程观测到的上游状态 | `GET /api/runtime/upstreams` |
| 启用或停用上游端点 | `POST` 或 `PUT /api/upstreams/:id/enabled` |

读取配置需要 `config.read`。配置相关的 POST 和 PUT 请求需要 `config.write` 并通过管理写入检查。`PUT /api/config`、导入和复制路由都通过 `expected_revision` 实现乐观并发控制。修改配置时，主进程先等待候选工作进程和 Ingress 策略就绪，再在存储确认持久化后返回 `202` 和操作 ID。同一操作继续跟踪 Ingress 切流和旧工作进程排空。修订过期时返回 `409`；修改前先读取当前修订。

候选准备失败时，API 返回 `503 control_readiness_failed`，当前修订和正在服务的 Ingress 保持不变。如果发布队列受恢复流程或缺失的准入证据阻塞，API 会在保存前返回 `503 control_recovering`。可用时，响应附带机器可读的 `reason` 字段，例如 `retired_workers_draining`、`active_publication_in_progress`、`ingress_registry_stale`、`publication_blocked`、`runtime_not_ready`、`config_storage_unhealthy`、`plugin_storage_unhealthy` 或 `prepared_verification_failed`。两种情况下，编辑器都保留未保存的修改。

主进程每次只处理一个发布目标。上一批工作进程退役并释放工作进程容量后，才可以开始准备下一批在线候选。启动、离线操作或恢复流程中已经保存的目标仍可使用发布队列。

操作状态包括 `pending`（已保存、待领取）、`committed`（已领取为发布目标）、`publishing`（发布中）、`draining`（排空中）以及终态 `converged`（已收敛）、`degraded`（已降级）和 `superseded`（被取代）。`pending` 表示已经持久化，不是尚未提交的编辑器草稿。操作被取代不代表保存失败，不要直接重新提交。分别核对最新发布目标与实际提供服务的标识。

如果保存响应丢失，编辑器查询原操作 ID，而不是重复写入。结果无法确认时，该 ID 保存在浏览器会话中，用于控制台全局跟踪和手动查询，但不会阻塞继续编辑或后续提交。每次写入都必须携带其读取时的修订号，服务端在保存前对过期修订返回 `409 stale_revision`，因此再次提交不会静默覆盖其他修改。若原操作已经保存，使用同一 `mutation_id` 的重复提交会直接返回该操作结果，而不会重复写入。

重试时，请发送且仅发送 `{"request_id":"<lowercase UUID>","expected_revision":<positive safe integer>}`。响应是已持久化的恢复记录：恢复仍在进行时返回 `202`，已到终态时返回 `200`。对同一操作和修订使用同一个请求 ID 重试是幂等的。

如果当前操作仍为 `draining`，但其清理已停止，同一重试端点返回 `202`，并提供 `request_id`、`source_mutation_id`、`target_revision` 和 `status: "accepted"`。受理状态已持久化，且重复受理是幂等的；重试继续核验该次退役的既定证据，不会再启动一次工作进程发布尝试，也不会重置期限。请轮询运行状态查看后续的清理结果。

`GET /api/config/runtime` 的 `publication` 提供当前发布与恢复记录，以及 `retryable`、`serving_complete`、`serving_revision` 和 `target_revision`，以此为准。其 `blocking_reason` 字段报告当前阻塞发布的原因，未观测到阻塞时为 `null`。

响应还包括结构化的依赖观测时效、组件恢复预算和退役清理状态。当前服务健康与历史发布终态错误相互独立，过期观测不作为当前健康证据。每个成员分别报告进程实际退出与资源清理成功的状态。

- 校验请求须在 `{ "aggregate": ... }` 和 `{ "envelope": ... }` 中二选一。校验候选配置和管理保护变更，不保存或发布。聚合配置不符合结构约束时返回 `{ "valid": false, "errors": [...] }`。导入封装格式错误或哈希无效时返回 `400`；导入的配置无效时返回 `422`。导入预览成功时返回 `valid: true` 和解析后的 `aggregate`。
- 复制路由的请求为 `{ "path": "/v1", "mutation_id": "<lowercase UUID>", "expected_revision": <positive safe integer> }`，要求该修订号仍为当前修订。修订不一致时返回 `409 stale_revision` 及当前快照，不创建副本。副本基于当前已提交配置生成，获得新的实体和绑定 ID、类似 `/v1-copy` 的路径（冲突时如 `/v1-copy-2`），并保留原有服务引用目标。路径不存在时返回 `404`；复用已提交的 `mutation_id` 返回 `409`；受保护的路由不允许复制，返回 `422 route_copy_protected`。响应丢失时，轮询原操作。
- 路由正文处理计划描述已提交的配置，不代表实际流量正在使用这些规则。根据返回的发布证据确认该修订是否已提供服务。上游运行状态来自活动工作进程；如果缺少当前观测，可能返回不完整或未知状态。
- 切换上游端点状态时，为指定端点 ID 发送且仅发送 `{ "enabled": true }` 或 `{ "enabled": false }`。写入的 `is_disabled` 与 `enabled` 取值相反。端点不存在时返回 `404`；状态未变化时返回 `200`，但如果当前修订仍在发布，则返回 `202` 并跟踪该操作。

### 插件目录与启停

| 操作 | 端点 | 条件 |
| --- | --- | --- |
| 列出已安装插件及其启用和就绪状态 | `GET /api/plugins` | 包含已停用插件。 |
| 读取插件选项结构 | `GET /api/plugins/schemas` | `enabledOnly=true` 只返回已启用插件。可选的 `scope` 为 `global`、`route`、`service` 或 `upstream`；非全局范围排除只能全局绑定的插件。 |
| 读取已安装插件的翻译 | `GET /api/plugin-translations` | 按语言和插件分组，包含已停用插件的翻译。 |
| 读取插件界面的沙箱策略 | `GET /api/plugins/:name/sandbox` | 仅限已安装且已启用的插件，返回 `sandbox`、`allowedHostActions` 和 `controlAllowlist`；否则返回 `404`。 |
| 读取管理提供方的初始化状态 | `GET /api/plugins/:name/management-setup` | 仅限声明了管理能力的已安装插件，不要求启用。返回 `{ initialized }`，不缓存；插件不存在或未声明管理能力时返回 `404`，无法读取状态时返回 `503 management_setup_unavailable`。 |
| 启用或停用已安装插件 | `POST /api/plugins/:name/enable` 或 `POST /api/plugins/:name/disable` | 可以不传请求体，或传入对象，其中 `expected_revision`、`mutation_id` 和 `managementSetup` 均为可选字段。 |

读取需要 `plugins.read`；启停需要 `plugins.toggle` 并通过管理写入检查。启用插件时会一并启用其必需的依赖。仍有已启用插件依赖、受保护路由或强制管理保护依赖该插件时，不得停用。配置变更与全量写入使用同一发布机制；插件在已保存的配置中启用，不代表它在正在服务的修订上已就绪。

### 读取 API Key 资源

`GET /api/resources/api-key` 返回已安装插件的资源读取器提供的 `{ keys }`；宿主自身不创建或管理 Key。`GET /api/resources/api-key/:id/extensions` 返回 `{ extensions }`，包含对已有 Key 生效的扩展状态与可用性。两个端点都需要 `keys.read`。Key 不存在时，扩展端点返回 `404`；集合不可用时返回 `503`。这些读取不会启用插件，也不会授予写入权限。

### 系统更新

| 操作 | 端点 |
| --- | --- |
| 读取版本发布信息和更新操作状态 | `GET /api/system/updates` |
| 立即检查最新稳定版本 | `POST /api/system/updates/check` |
| 请求安装目标版本 | `POST /api/system/updates` |
| 确认已准备就绪的重启 | `POST /api/system/updates/confirm` |

这些端点需要更新控制器。读取需要 `config.read`；POST 请求需要 `config.write`，并须通过管理写入检查，且 Origin 必须与公开管理端的 Origin 一致。安装和确认请求均需提供 `operation_id`（小写 UUID）、`current_version` 和 `target_version`；`force` 为可选布尔值。`202` 表示已受理，不代表重启成功；状态变为 `awaiting_confirmation` 后，使用相同的操作 ID 和版本确认重启，再轮询状态和健康信息以确认结果。在线安装更新并重启仅支持符合条件的 Linux/macOS 已安装二进制实例。从源码启动的运行时，以及 Windows 等不受支持的平台，只能查看或检查更新信息，不支持在线安装更新。参见 [CLI 升级与安全说明](cli.md#bungee-upgrade)。

### 实例导航 API

导航设置独立于代理的聚合配置。`GET /api/ui/menus` 返回 `revision`、页面目录 `catalog`、有序布局 `layout` 和 `iconRevision`。`PUT /api/ui/menus` 只接受 `{ "expected_revision": 0, "layout": [] }` 这两个字段，请将示例中的布局替换为完整的页面和分组树。保存成功后立即返回新快照，无须发布配置。修订冲突时返回 `409`，包含 `error: "stale_revision"` 和 `active`；布局无效时返回 `422`；存储不可用时返回 `503`。

布局节点可以是页面（`kind`、`pageId`、`visible`、可选的 `icon`），也可以是单层分组（`kind`、`id`、`title`、`visible`、可选的 `icon`、`children`）。对 `group:gateway`、`group:usage`、`group:access` 和 `group:system`，`title` 为 `null` 时使用默认标题的译文；其他分组 ID 必须提供非空标题。

每个页面最多出现一次。图标 ID 采用 `collection:name` 格式；新增未知页面 ID 或指定不可用的覆盖图标会被拒绝。先前已保存但后来从目录移除的页面仍可编辑。插件新增的可用页面会自动追加到已保存的布局。同一个插件声明的多个导航项如果路径相同，则视为同一个页面，取首条声明的标签和默认图标。

离线图标读取使用 `GET /api/ui/icons/collections`、`GET /api/ui/icons/search?collection=lucide&q=server&offset=0&limit=48`（每页最多 96 条）和 `GET /api/ui/icons/data?ids=lucide:server,tabler:home`（最多 64 个 ID）。响应带有资源的 `revision`；图标数据响应含 `icons` 和 `missing`。缺失或已停用的图标集合不影响同批有效 ID 的解析。这些读取端点需要 `config.read`；菜单写入需要 `config.write` 并通过常规管理写入检查。图标响应使用私有缓存和 ETag 重验证。代理配置导入和导出不包含菜单设置。

### 聚合配置结构

每次配置写入都替换完整的 `ConfigurationAggregate`。实体 ID 是稳定的 UUID；`position` 决定固定的排序顺序。路由和服务通过 `service_references` 数组中的稳定 `service_id` 引用目标服务。

导出快照使用 `format_version: 1` 和 `schema_version: 1`。导入预览和提交均只接受这一封装格式及当前的聚合配置结构；不支持的版本或字段会被拒绝，不执行迁移。

```json
{
  "logical_configuration": {
    "publication": {
      "drain_start_timeout_ms": 5000,
      "drain_timeout_ms": 300000,
      "worker_exit_timeout_ms": 10000
    },
    "services": [{
      "id": "aaaaaaaa-0000-4000-8000-000000000001",
      "position": 1,
      "name": "primary",
      "plugins": [],
      "endpoints": [{
        "id": "bbbbbbbb-0000-4000-8000-000000000001",
        "position": 1,
        "target": "https://api.example.com",
        "weight": 100,
        "priority": 1,
        "is_disabled": false,
        "plugins": []
      }]
    }],
    "routes": [{
      "id": "cccccccc-0000-4000-8000-000000000001",
      "position": 1,
      "path": "/v1",
      "endpoints": [{
        "id": "bbbbbbbb-0000-4000-8000-000000000002",
        "position": 1,
        "target": "https://backup.example.com",
        "weight": 100,
        "priority": 2,
        "is_disabled": false,
        "plugins": []
      }],
      "service_references": [{
        "id": "eeeeeeee-0000-4000-8000-000000000001",
        "position": 0,
        "service_id": "aaaaaaaa-0000-4000-8000-000000000001",
        "weight": 100,
        "priority": 1,
        "is_disabled": false
      }],
      "plugins": []
    }],
    "plugins": []
  },
  "plugin_activations": [{ "plugin_name": "llm-protocol-adapter" }]
}
```

路由可以直接设置 `endpoints`、通过 `service_references` 引用服务，或同时使用两者。同一路由或服务下的端点和服务引用共享 `position` 排序空间。服务保留其 `endpoints`；服务的引用数组为空时，规范化结果会省略该数组。路由没有服务引用时必须省略 `service_references`，显式传入空数组会被拒绝。只有服务引用、没有直属端点的路由可以省略 `endpoints`。已移除的路由标量字段 `service` 和 `service_id` 不再接受。

每个引用都有稳定的小写 UUID `id`、非负整数 `position` 及目标 `service_id`。`weight`、`priority` 和 `is_disabled` 省略时分别默认为 `100`、`1` 和 `false`。权重和优先级必须为有限正数。同一路由或服务下不能重复引用同一目标。不接受未知目标、服务自引用或循环引用，包括原生引用与插件 `gateway_target` 转发混合形成的环。服务名称不是身份标识，重命名不影响已有引用。删除服务时必须一并移除对它的引用，否则整次写入会被拒绝。

管理写入、导入和工作进程的配置编译均依据已安装插件目录识别插件结构所声明的转发目标，并拒绝混合循环。不使用插件目录的存储内部审计只校验原生引用和已存身份，不把任意插件选项解释为转发目标，也不替代基于插件目录的校验。

路由的 `load_balancing` 支持与服务相同的策略和哈希输入字段。路由的 `failover` 仅接受 `enabled`、`retry_on` 和 `retry_on_response`；被动健康检查、恢复、慢启动和主动健康检查仍由服务策略设置。

每一层的端点和服务引用使用相同的优先级分组和选择策略。服务引用的权重适用于整个目标服务，不分别分配给可达端点。选中服务后进入该服务的目标池，按该服务的策略选择；不会将各层目标展平。

### 路由超时与请求、响应改写

- `timeouts.request_ms` 默认 `30000`，设置网关使用的请求预算，不保证同一个截止时间覆盖从 Ingress 到插件清理的所有阶段。恢复探测可以使用自己的超时。
- `timeouts.first_response_ms` 可选，限制等待上游初始响应的时间（对 HTTP 而言是等待响应头的时间）。两个超时均以整数毫秒表示，最小为 `100`。`first_response_ms` 不得大于实际生效的 `request_ms`，包括使用默认值时。它不是响应流空闲超时。
- 路由和端点分别用 `request` 和 `response` 设置改写规则，不接受未指定方向的 `headers`、`body` 或 `query`。两个方向都支持 `headers` 和 `body`，只有 `request` 支持 `query`。各组规则支持 `add`、`replace`、`default` 和 `remove`。
- `request.body.remove` 优先匹配顶层完整键名。如果包含点号的键未在顶层匹配，则将其解释为嵌套 JSON 对象中的路径；不支持数组路径。`response.body.remove` 只删除顶层键。同一规则中显式添加或替换的键不受删除影响。
- `response.body_formats` 选择要改写的响应正文格式：`json` 用于 JSON 响应，`sse-json` 用于 SSE 帧中的 JSON 数据。省略时启用两种，传入 `[]` 时两种都禁用。取值不可重复；其他媒体类型原样通过，不改写正文。选择 SSE 后，响应头表达式不能依赖 `response.body`；请改用 `request.body`，或将格式限制为 `json`。

下面是可用于路由或端点的字段示例：

```json
{
  "request": { "body": { "remove": ["metadata.debug"] } },
  "response": {
    "body_formats": ["json"],
    "body": { "remove": ["internal"] }
  }
}
```

### 写入聚合配置

向 `PUT /api/config` 提交完整配置和当前的 `expected_revision`（正安全整数）。`mutation_id` 和 `kind` 可选：省略 `mutation_id` 时由服务端生成；省略 `kind` 时默认为 `config`，也可显式指定 `admin_state`。建议调用方为每次新写入提供唯一的小写 UUID `mutation_id`，用于幂等识别，并在响应丢失时按该 ID 查询原操作、核对写入结果。不要为不同写入复用同一个 ID，否则返回 `409 idempotency_key_reused`。

```json
{
  "mutation_id": "dddddddd-0000-4000-8000-000000000001",
  "expected_revision": 1,
  "kind": "config",
  "aggregate": {}
}
```

将示例中 `aggregate` 的空对象替换为上面的完整聚合配置。导入端点 `POST /api/config/import` 则必须提供 `expected_revision`、小写 UUID 格式的 `mutation_id` 和快照 `envelope`，不接受 `kind`。

配置存储工作线程以原子方式写入管理保护和提供方启用状态。一旦启用管理保护，便拒绝在线停用或替换所选提供方，也拒绝导入不含该提供方的聚合配置。普通快照不包含强制管理保护记录，导入不能解除保护。

在线启用时，创建首个账号传入 `managementSetup: {operation: "initialize", username, password, passwordConfirmation}`，验证已有账号传入 `{operation: "verify", username, password}`。新账号先提交到插件状态存储，再提交配置中的保护和启用状态。如果后续配置提交失败，应保留账号，重新读取初始化状态后使用验证模式重试。离线账号操作不改变提供方的启用状态；如需显式解除保护，须在该提供方仍已安装时离线执行 `release-auth`。全量写入与导入也会执行插件依赖和路由保护检查。

### 发布期限（`publication`）

滚动发布的三个期限以 `logical_configuration.publication` 为准，随配置修订持久化并计入内容哈希。可以省略该对象：运行时使用内置默认值，不写入默认值，也不改写已有修订、快照或哈希。省略 `publication` 的历史快照在导入后保持原有哈希。

提供该对象时，必须同时设置以下三个字段，不接受未知字段。每个值均以毫秒表示，必须为正安全整数且是 `1000` 的整数倍。

| 字段 | 默认值（毫秒） | 作用 |
| --- | --- | --- |
| `drain_start_timeout_ms` | `5000` | 从下发排空命令到确认旧工作进程已开始排空。超时后只查询状态，不作为结束进程的依据。 |
| `drain_timeout_ms` | `300000` | Ingress 从切流开始允许旧批连接继续处理的时长。工作进程收到排空命令后，也用该值限制自身排空时长。 |
| `worker_exit_timeout_ms` | `10000` | 从排空结束或决定强制结束起，到资源清理完成并确认进程退出。缺少精确退出证据时，发布结果仍未定，不能标记为成功。 |

`publication.drain_timeout_ms` 独立于进程级环境变量 `BUNGEE_DRAIN_TIMEOUT_MS`（默认 `30000` 毫秒）。后者用于候选进程清理等生命周期操作，不会覆盖滚动发布退役阶段的期限。

- 计时器安全上限为 `2147483000` 毫秒（2147483 秒）：Bun 1.4.2 中超过该值的 `setTimeout` 会溢出为 1 毫秒。
- 三个字段分别约束不同阶段，校验不要求它们有固定比例或大小关系；不能将三者相加作为整轮发布总超时。
- 修改随使用该目标快照的那次发布生效；恢复不会重置同一排空任务的 `drain_timeout_ms`。
- `drain_timeout_ms` 越长，旧工作进程及其连接占用资源越久。在线保存时，须等待上一批旧进程确认退出并释放退役容量，再启动候选进程并验证新配置。
- 工作进程自然排空到达终态或决定强制结束时，只创建一次 `worker_exit_timeout_ms` 计时。后续状态查询、强制停止、资源清理、关闭和操作系统进程退出取证都共用剩余时间，不重新计时。清理的签名终态与精确退出须分别取证；即使进程已退出，清理失败也不能判为成功。
- 这些期限是发布策略，不是单次 API 或 LLM 请求超时、首包超时或空闲超时，也不覆盖前置插件处理阶段。没有按模式切换发布期限的开关。控制台按秒显示和编辑；查看页面不会把默认值写入配置。代理请求预算见[路由超时与请求、响应改写](#路由超时与请求响应改写)。

Ingress 切流时，按本次目标的 `drain_timeout_ms` 为旧批连接设定交接期限。新请求立即进入新批。旧请求取得响应头或失败后，Ingress 记录该请求已完成交接。交接期限届满时，Ingress 取消仍在等待响应头或握手的请求，并断开旧批尚未结束的 HTTP 响应流和 WebSocket。重连或重发切流命令沿用原期限。

主进程根据同一旧批次的签名状态确认交接完成，再开始工作进程排空和退出取证。如果期限届满后复查仍无法确认交接，发布结果保持未定，旧批继续占用容量。工作进程的排空和退出分别有独立期限。

API 场景的较短排空期限建议值（5 / 30 / 10 秒）：

```json
{ "publication": { "drain_start_timeout_ms": 5000, "drain_timeout_ms": 30000, "worker_exit_timeout_ms": 10000 } }
```

LLM 或长连接场景的排空期限建议值（5 / 300 / 10 秒）：

```json
{ "publication": { "drain_start_timeout_ms": 5000, "drain_timeout_ms": 300000, "worker_exit_timeout_ms": 10000 } }
```

这两组数值仅供初始配置参考，不保证特定下游请求在期限内结束。

两个数据面监听器均显式将 `idleTimeout` 设为 `0`，取消 Bun 默认的隐式 10 秒断开，避免它截断首包超过 10 秒的请求或长响应流。这不意味着支持无界的 `text/plain` 响应。

## 导入与导出

```bash
bungee config export --file bungee-snapshot.json
bungee config import --file bungee-snapshot.json
```

管理认证启用后，须附加 `--token "$SESSION"`，使用当前有效的 Bearer 管理员会话。导入会替换完整的聚合配置，但不会替换 Key、管理员账号、会话或用量额度账本。不支持合并导入或自动回滚。

## 表达式

配置值可通过 `{{ env.NAME }}` 引用环境变量。系统在发布边界解析表达式；缺少必需值时拒绝继续发布。

## 标量字段的取值限制

`websocket_max_connections` 限制公开 Ingress 的 WebSocket 并发连接数。默认 `512`，接受 `1` 至 `2147483647` 的整数；使用 `null` 可取消连接数上限。此字段不改变消息的字节上限。

`websocket_max_message_bytes` 是正整数字节数，省略时默认为 16 MiB。它适用于两个方向的完整 WebSocket 消息，与 HTTP 正文大小限制独立。最大可表示值为 `2147483647` 字节，缓冲预算随设置值增大。见 [WebSocket 资源限制](../architecture/websocket.md#资源与关闭)。

`logging.body` 设置请求日志是否采集正文，不控制请求日志插件是否启用。只有显式设置 `enabled: true` 才会启用正文采集，省略 `enabled` 不会启用采集。提供该对象时，必须设置 `max_size`（字节）和 `retention_days`（天），两者均须为正数。没有配置正文策略时，按 30 天保留期清理。采集可能不完整或不可用，但不会改变代理结果。参见[请求日志插件](../../plugins/request-logs/README.md)和[请求统计](statistics.md)。

`logging.redaction.rules` 定义共享匹配条件（`id`、`name`、`type`、`pattern`）。`logging.redaction.logRuleIds` 为所有采集的正文按顺序选择最多 32 个互异的规则 UUID；列表为空时，采集的正文不经正文脱敏即存储。各[请求脱敏](../../plugins/request-body-redaction/README.md)绑定拥有各自有序的 `options.actions` 数组，元素为 `{ruleId, replacement?}`，允许重复引用。仅定义规则不会改变流量，也不会启用正文采集。

`log_level` 接受 `trace`、`debug`、`info`、`warn`、`error` 或 `fatal`。`body_parser_limit` 采用正整数加小写单位的标准格式，单位可以是 `b`、`kb`、`mb` 或 `gb`；不接受前导零、小数、空白、大写后缀或零值。有序对象使用稳定的小写 UUID 和显式位置；运行时绑定引用插件目录中的名称，不引用安装路径。

初始化和后续数据库升级遵循[存储基线](../architecture/storage.md#数据库基线与升级)。常规读取使用经过校验的不可变内存投影，不会扫描 SQL 历史记录。
