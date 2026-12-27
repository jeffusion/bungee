# 请求统计口径

仪表盘通过 `GET /api/stats/dashboard` 读取请求与连接统计。一次响应中的趋势和上游统计来自同一时间窗口、同一个 SQLite 只读事务；时间范围为 `[startTime, endTime)`。

## 统计接口

以下 GET 接口由管理面提供，需要 `logs.read`。历史查询不依赖当前采集是否启用；没有采集数据时，接口不能据此证明没有流量。

| 路径 | 查询参数与结果 |
| --- | --- |
| `/api/stats` | 保留数据中的请求汇总；`requestsPerSecond` 使用上一个完整分钟的请求数除以 60。 |
| `/api/stats/history` | 截止最近已完成时间桶的一小时累计序列；`interval` 为 `10s`（默认）、`1m` 或 `5m`。`requests`、`errors` 和平均耗时从窗口起点累计。 |
| `/api/stats/history/v2` | 按 `range` 返回逐桶、非累计的请求数、六态与原生计数、完成率、失败率和平均耗时。 |
| `/api/stats/dashboard` | 按 `range` 返回同窗的请求与连接汇总、请求趋势、分 scope 上游尝试和按路由聚合的 `routeUpstreams`。 |
| `/api/stats/upstream-stats` | 按 `range` 和 `type` 返回请求 scope 的上游尝试统计；`type` 可取 `all`（默认）、`success` 或 `failure`，按选中类型的尝试数排序。 |
| `/api/stats/upstream-distribution` | 按 `range` 返回请求 scope 的上游尝试数与占比；`total` 是返回项的 `count` 之和，不一定是计算占比的全量分母。 |
| `/api/stats/upstream-failures` | 按 `range` 返回请求 scope 的上游尝试诊断，按失败率降序。 |
| `/api/stats/upstream-status-codes` | 按 `range` 返回请求 scope 的上游尝试诊断，包括真实 HTTP 状态码分组。 |

接受 `range` 的接口默认为 `1h`，另可取 `12h` 或 `24h`。Dashboard 与 `/api/stats/history/v2` 的对应时间粒度为 `1h` → 1 分钟、`12h` → 30 分钟、`24h` → 1 小时。支持的枚举参数重复、为空或取值无效时返回 `400`。独立上游接口最多返回 10 个上游，不接受自定义数量参数。Dashboard 的 `upstreams` 和 `connectionUpstreams` 不截断；`routeUpstreams` 默认最多返回 500 个路由与上游组合。

## 请求结果与原生事实

列表、详情、筛选、导出和客户端统计读取同一主记录的 `result`，不分别按状态码计算结果。

| `result.state` | 含义 |
| --- | --- |
| `running` | 必要观察仍在进行，尚未结算 |
| `succeeded` | 已完成：最终 HTTP 或应用协议结果满足完成条件，且通过公共交付屏障 |
| `failed` | 有明确的传输、HTTP、协议或网关失败证据 |
| `cancelled` | 有明确取消依据，且没有已确定的独立失败 |
| `incomplete` | 协议明确报告部分完成，不等同于缺少终态 |
| `unconfirmed` | 宿主已停止等待确认，但证据不足以确认结果；附带 `reason` |

确认的结果保留 `basis` 与可用的原因码。“已完成”只表示代理在可观察的公共交付边界完整结束，并满足适用的协议条件，不保证客户端应用已读取，更不保证现实业务目标成功。

状态码、协议终态、传输诊断与正文捕获是独立事实：

- 主记录的状态码表示公共入口提交给 Bun 的最终 HTTP 响应码，不保证客户端收到；尝试的状态码表示实际收到的上游 HTTP 响应码。提交前已知取消时，主记录响应码为 `null`；提交后正文取消则保留原响应码，不改写为 499。连接尝试如实保存上游握手响应码，例如 101 或 403，但不将其当作 WebSocket 操作响应码。没有可靠响应证据时为 `null`，不使用 `0` 或内部错误映射占位。已提交的网关 503 仍是公共响应码；仅在内部生成的 499/503 不证明客户端收到或上游返回了该响应。
- HTTP 200 可以包含协议失败；真实最终 HTTP 503 可以与正文取消并存。已丢弃的重试响应不决定主结果。
- 超时按超时处理，不因实现使用 AbortSignal 就标成客户端取消。次生清理异常不替换原始原因，也不追溯改变已完整结束的请求。
- 上游报告成功、但必要输出尚未完成公共交付就明确取消时，请求为已取消，同时保留上游完成事实。已确认操作完成后的传输取消不追溯改判。只有 EOF、连接正常关闭或观察丢失，却缺少必需协议终态时，为无法确认。WebSocket 操作在必要输出完成公共交付前由客户端主动关闭连接时归约为已取消，连接记录仍按实际关闭码结算；服务端或上游关闭不等于操作取消，此类关闭若缺少必需协议终态仍为无法确认。
- 正文捕获不可用、规范投影不完整与协议明确部分完成不是同一件事。

插件独立提供的本地结果依据网关事实结算，不借协议错误 JSON 冒充上游失败。托管 WebSocket 的本地完成也必须有实际完成终态，不能从“没有执行错误”推断成功；为保留业务输出而补发的完成帧，不补足缺失的上游终态证据。

公共 HTTP 流由 ingress 观察，语义由实际承接请求的 worker 观察；内部观察结束不能代替公共交付。普通 HTTP 由公共消费者完整消费正文，HEAD、无正文及零长度响应不要求正文结束事件。对无需解压的最终 SSE 响应，如果最终 HTTP 响应为 2xx/3xx、已明确识别同一操作的成功终态，并且 ingress 已将该完整帧及此前输出交给 Bun，则后续取消仍保留“已完成”请求结果及“已取消”传输事实，不要求等到 EOF。压缩流或缺少可靠帧边界的响应不使用这条规则。公共交付不证明 socket 已排空或客户端已收到响应。

WebSocket worker 的下游是 ingress 私有连接，操作通过同连接的输出消息序号关联到 ingress 公共发送水位；worker 发送成功或连接关闭码 1000 都不能替代操作的公共交付证据。该水位也不表示客户端确认。

## 计数单位

- **客户端总览与趋势**：按客户端逻辑请求计数，HTTP/SSE 一次入站一条主记录，WebSocket 每个可靠识别的业务操作一条。重试不增加主请求数，按主记录起始时间归桶；结果更新不会增加计数。
- **连接统计**：普通和已识别协议的 WebSocket 都保留连接生命周期记录，`scope='connection'`；其上的应用操作为 `scope='request'`。连接不进入请求总数、请求结果比例或请求趋势。
- **上游统计**：每次真实上游尝试单独计数，并按所属对象的 scope 分组。首次执行就是尝试 #1，后续重试才是 #2、#3；没有上游执行则为零次。WebSocket 不按帧数计数，也不将共享连接的握手重复计入每个操作。上游分布包含全部尝试，流量占比的分母是相应 scope 的全部尝试。
- **没有上游的请求**：例如鉴权失败或直接响应，只进入客户端统计。

连接记录的“已完成”表示连接生命周期正常结束，不表示其上每个应用操作完成，也不保证每条消息均已交付。

例如一次普通 HTTP 请求先访问上游 A 完整返回 503，重试上游 B 完整返回 200 并满足结算条件：客户端总览增加一个成功请求；上游统计增加两个尝试，一个 HTTP 5xx、一个 HTTP 2xx，两个传输完成。最终请求成功不会把上游 A 的失败尝试改成成功。API 使用单位字段区分请求与尝试。

主请求耗时覆盖实际请求生命周期，不以日志写入时刻或 SQLite 排队时间代替结束时刻。主记录与尝试通过身份关联，不从“最后一条尝试”重新拼接主结果。

## API 计数与筛选

流式响应可能先返回 HTTP 200，然后发生协议错误、超时或取消。HTTP 状态码保留真实值，不能在流结束后改成 500。

客户端总览与趋势的 `requestCounts` 保留全部六态：`running`、`succeeded`、`failed`、`cancelled`、`incomplete`、`unconfirmed`。成功率（`successRate`）和失败率（`failureRate`）分别以 `succeeded` 和 `failed` 为分子，共用分母 `succeeded + failed + incomplete + unconfirmed`。`running` 和 `cancelled` 不参与比例计算；取消仍计入总请求数和 `requestCounts.cancelled`。部分完成和无法确认不是失败，因此两个比例不一定合计 100%。分母为零时（包括只有进行中或已取消请求的窗口或时间桶），API 返回 `null`，界面显示 `—`，趋势保留断点。

Dashboard 的 `totalRequests`、`requestCounts` 和 `upstreams` 只包含请求及其尝试；`totalConnections`、`connectionCounts` 和 `connectionUpstreams` 单独提供连接及其尝试，不相加后再称为请求数。`avgResponseTime` 是所选窗口内主请求耗时的平均值（毫秒），不是 `history.responseTime` 各时间桶均值的平均。

`routeUpstreams` 只聚合 `scope='request'` 内有上游的真实尝试，按 `routePath` 和 `upstream` 分组。返回 `{ rows, truncated, limit, unattributedAttempts }`：`rows` 按尝试数降序排列，超过 `limit` 时 `truncated` 为 `true`。有上游但没有路由归属的尝试计入 `unattributedAttempts`，不进入 `rows`；连接握手尝试不计入此字段。每行成功率和失败率的分母排除取消和进行中的尝试。

原生诊断保留独立计数组：

- `httpStatusCounts`：`status2xx`、`status3xx`、`status4xx`、`status5xx`、`statusOther`。
- `transportCounts`：`pending`、`completed`、`failed`、`cancelled`、`unknown`。

空窗口计数为零。上游统计的单位为 `attempt`，只按该次尝试自身的事实计算诊断，不提供主请求六态计数，也不套用最终主请求结果：

- HTTP 请求尝试：状态为 2xx/3xx 时，没有协议诊断则要求传输完成才计为成功；有明确的协议完成终态时，传输为完成或取消均可计为成功。这只说明该次尝试的协议结果，不代表主请求已完成公共交付。传输失败、状态为 4xx/5xx 或协议失败时计为失败。
- WebSocket 操作尝试：协议明确报告成功终态，且传输未标记为失败、取消或进行中时计为成功；协议失败或传输失败时计为失败。不将发送入队、取消、部分完成或缺少终态推断为成功。
- WebSocket 连接尝试：真实上游握手返回 101 且传输完成时计为成功；传输失败或实际握手响应为 4xx/5xx 时计为失败。这里只表示握手完成，不要求应用操作终态，也不表示连接生命周期正常结束。

上游 `httpStatusCounts` 只统计 HTTP 尝试，WebSocket 不计入 `statusOther`；`transportCounts` 保留全部尝试的原始传输事实，不因协议成功而改写。每次尝试按失败、成功、取消、进行中、其他的顺序归入第一个匹配的类别。成功率和失败率的分母排除归类为取消或进行中的尝试；分母为零时返回 `null`。`cancelledRequests` 记录归类为取消的尝试数；`totalRequests` 和流量占比仍按全部尝试计算。

### 日志筛选

`GET /api/logs` 和 `GET /api/logs/export`（JSON/CSV）使用相同的筛选。时间窗口为 `[startTime, endTime)`，时间戳使用 Unix 毫秒。

| 参数 | 取值或含义 |
| --- | --- |
| `resultState` | 按主记录六态筛选。旧参数 `success` 无论取何值均返回 `400`。 |
| `scope` | `request` 或 `connection`；省略时同时读取两类主记录。 |
| `status` | HTTP 状态码 `100`–`599`，可重复传参来匹配多个状态码。 |
| `transportType` | `http` 或 `websocket`。 |
| `transportOutcome` | 按 HTTP 传输事实筛选：`pending`、`completed`、`failed`、`cancelled` 或 `unknown`。WebSocket 主记录保存交付状态而非此字段。 |
| `recordKind` | `access`、`operation` 或 `attempt`。列表和导出仍只查询主记录；`attempt` 不会展开尝试。 |
| `hasRetry` | `true` 或 `false`；检查是否存在尝试编号大于 1 的同 scope 关联尝试。 |
| `sortBy` | `timestamp`（默认）、`duration` 或 `status`。 |
| `sortOrder` | `desc`（默认）或 `asc`。 |

表中除 `status` 外均接受单值；非法值返回 `400`。分页总数是匹配的主记录数，不是请求数。尝试从同 scope 的关联详情读取，连接详情不卷入其上各个操作的尝试。透传 WebSocket 发起上游握手后，连接主记录包含匹配路由和上游地址；这不表示握手已成功。

实时更新使用持久单调的 `changeId` 游标；同一 `requestId` 从进行中变为终态时更新原行，不追加第二个请求。

JSONL 只异步输出同一归约器已提交的终态投影，不在生产者重新计算结果。若可信事实修订了结果，会追加相同 `requestId`、更高 `changeId` 的更正投影；消费者按标识与游标取最新结果，不能按文件行数计算请求数。重复事实和单纯迟到的正文更新不重复输出相同结果；实时详情以 SQLite 当前内容状态为准。

JSONL 为尽力写入；SQLite 提交与文件落盘不是原子事务，进程在两者之间退出可能缺失文件投影，不能将其作为完整请求账本。

统计只解释已有观测，不修改路由、重试或超时策略。Token 用量及费用和流式生成速度不属于本页的请求指标，分别见可选的 [Token 统计插件](../../plugins/token-stats/README.md)和 [LLM TPS 插件](../../plugins/llm-tps/README.md)。

## 协议依据

- [OpenTelemetry HTTP spans](https://opentelemetry.io/docs/specs/semconv/http/http-spans/#status)：HTTP 状态码须有实际发送或接收依据；可检测的调用方有意取消不等同于失败，不能泛化为所有断连。
- [RFC 6455 §7.4](https://www.rfc-editor.org/rfc/rfc6455#section-7.4)：关闭码描述连接关闭，不定义应用操作的业务结果。
- [Responses WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)：同连接可承载多个操作，操作通过应用事件结束，不以连接关闭代替终态。
- [Gemini Live](https://ai.google.dev/api/live)：生成完成、轮次完成和中断是不同事件，不能相互替代。
