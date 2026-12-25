# 插件扩展架构

Bungee 的基础层负责个人反代的 Route、Service、上游及通用插件运行机制。管理默认匿名、路由默认公开；管理账号认证、Key 生命周期与路由访问控制、Key 限速、token 计量、预算和统计由可选插件提供。插件通过声明依赖与公开服务复用能力，核心不包含这些业务插件的策略、账务或 UI 字段。

进程基础说明见 [运行时架构](./runtime.md)，具体行为见 [认证与访问控制设计](./access-control.md)，使用步骤见 [使用指南](../guides/authentication.md)。

## 基础层和业务插件的边界

| 基础层保留 | 通过插件实现 |
| --- | --- |
| 代理路由、服务、上游、协议传输与进程管理 | 账号密码、首次账号初始化与会话 |
| 匿名管理／代理主体、管理 provider 与准入接口 | 数据面 Key 生命周期、路由保护与最终模型范围 |
| 通用只读 resource collection／extension DTO | Key ID、生成、验证、过期、撤销、速率与预算 |
| catalog、依赖图、服务注册、生命周期和作用域 | token 协议解析、usage 规范化及统计展示 |
| 通用认证入口、最终准入入口和故障拒绝机制 | 管理员会话验证、Key 授权和业务拒绝原因 |
| 通用跨进程 RPC、状态发布、持久化、秘密存储 | 管理员与会话、策略记录、周期额度与账本的内容 |
| 通用菜单、设置、资源编辑扩展和 API 门禁 | 登录表单、访问控制设置、Key 高级设置与统计组件 |

无业务插件时，管理匿名、代理公开，不需要凭证。Route 与 Service 没有认证配置；Key 生命周期和路由保护统一归访问控制插件。用户认证提供管理账号密码，所有登录拥有相同管理能力，没有团队、成员或角色授权。

可选插件停用需要满足依赖及业务 guard。Key 限速与预算显式关闭后，新请求取消对应限制，已接纳请求使用原策略与服务租约完成；访问控制须先显式解除全部路由保护。已安装认证 provider 故障及受保护路由要求另有持久 guard。启动目录中已不存在插件的启用记录、绑定和管理 provider 选择按[存储契约](storage.md#管理能力与健康)自动清理，插件业务状态保留。

## 对计量插件的产品定位

`token-metering` 是全局服务插件，在插件中心显示，标记“提供 token 计量服务”，展示版本、健康、依赖者和启停状态。它不出现在 route、service 或 upstream 的绑定选择器中，API 也拒绝把它当 scoped 插件绑定。

| 使用方式 | 实际效果 |
| --- | --- |
| 仅启用 token-metering | 注册计量服务并等待消费者；没有消费者时不扫描请求，不建用量账本，不限流，也不生成统计页面 |
| 启用 token-stats | 自动启用 token-metering，订阅计量结果并生成统计；被预算插件依赖时不能单独停用 |
| 启用 token-budget 并配置预算 | 自动启用 token-metering 与提供定价服务的 token-stats（及其依赖），账本记录匹配用量，条件或插件绑定决定如何应用额度 |
| 同时启用统计和预算 | 同一个 worker 内同一 attempt 只解析一次，两个消费者独立接收结果，拥有不同的持久化和失败策略 |
| 只有消费者启用，但未设置实际预算 | 统计按自身配置消费；预算插件对无预算 Key 不施加额度限制 |

全局是实例与服务可用性的范围，不表示所有请求必须无条件计量。消费者在请求接纳前声明需求，计量插件按这些需求开始观察实际 attempt。普通 HTTP 请求无可识别 token 时，统计可记为未知；预算账本保留未知用量供尝试明细排查，但未知记录不计入额度、不改变规则或计账桶主状态，也不影响流量；额度与状态仅按已确认用量判定。

统计范围由消费者负责，不应在计量插件建立多套 route/service 实例。Key 预算覆盖受保护路由上以 Key 接纳的调用；公开路由即使携带 Key，也解析为匿名主体，不扣该 Key 的预算。预算不能因某条受保护路由没有绑定计量插件而被绕过。

## 插件职责

| 插件 | 类型与作用域 | 依赖 | 业务职责 |
| --- | --- | --- | --- |
| user-auth | 全局管理扩展，control 进程 | 无业务依赖 | 账号密码、初始化、会话与管理认证 |
| key-access | 全局策略插件，control/worker/ingress | 无业务依赖 | 数据面 Key 生命周期、保护路由集合及路由／最终模型授权 |
| key-rate-limit | 全局策略插件，control/ingress | key-access | 每个 Key 的全实例速率策略 |
| token-metering | 全局服务插件，worker | 无业务依赖 | 一次解析、规范化 usage、计量来源和不完整结果 |
| token-budget | 全局提供者与显式绑定，control/worker/ingress | token-metering、token-stats | 多维预算、条件判断、账本与恢复 |
| token-stats | 全局观测插件，worker/control | token-metering、models-dev | 统计、费用展示和可降级报表 |

以上插件全部按需启用，官方随发行版提供不等于自动开启。model-mapping 使用 scoped 模型；llm-protocol-adapter 使用 global-and-scoped，同时提供自动全局服务与显式协议转换绑定。路由级限流与可选的 Key 限速分别生效。

[`agy-router`](../../plugins/agy-router/README.md) 是按入口路由绑定的 scoped 插件，依赖 `models-dev` 与 `llm-protocol-adapter`，消费 `llm-protocol-adapter.conversion.v1`。独立原生设置页 `/#/plugins/agy-router/settings` 可从插件管理进入；在路由编辑器的插件区添加并保存绑定后，点击「前往设置」会附带 `?route=<ID>`，直接选中该入口路由。[`codex-router`](../../plugins/codex-router/README.md) 没有独立设置页，在 Responses 入口路由的插件表单中编辑和保存绑定。

```mermaid
flowchart TD
    B[Bungee 基础代理与匿名入口] --> H[通用插件 Host]
    H --> A[user-auth]
    H --> K[key-access]
    H --> R[key-rate-limit]
    H --> Q[token-budget]
    H --> T[token-stats]
    R --> K
    Q --> K
    Q --> M[token-metering 服务]
    Q -->|定价服务| T
    T --> M
    T --> D[models-dev 目录服务]
```

业务插件直接依赖平台 SDK 不算插件依赖。统计和预算共享 token-metering 的计量结果；预算通过 token-stats 的公开定价服务估算费用，不读取统计数据库或依赖报表队列。二者不导入彼此的内部代码，不共享业务账本，也不各自重复解析响应。计量插件内部可以使用 `packages/llms` 的解析器，不把解析器变成消费者的业务接口。

## 依赖图与激活语义

### 声明和验证

沿用 manifest 的 `dependencies` 声明必需插件及版本范围。catalog 在执行插件代码前验证名称、版本范围、缺失节点、循环和跨进程服务兼容性。只支持必需依赖，不支持可选依赖、自动下载或多版本并存。

请求启用 A 时计算完整传递闭包。例如 A 依赖 B，B 依赖 C，一次操作将 A/B/C 的激活记录放入同一配置 revision；不是发三个独立启用请求。依赖已启用则复用，缺失、版本不匹配或依赖环则在提交前拒绝并给出依赖路径。

继续使用 revisioned `plugin_activations` 作为持久化激活真值，其中包含解析后的完整闭包。不维护第二套可写的“实际启用列表”。自动启用的来源可在操作结果中说明；当前依赖者由 manifest 图及激活集合推导。禁用消费者不自动删除已经开启的依赖，因此不需要自动垃圾回收或依赖引用计数来决定激活真值。

### 停用、卸载与完整配置写入

- 对已启用 A，必需依赖 B/C 不能禁用；阻止的是实际启用的依赖者，不是 catalog 中所有安装过的插件。
- 关闭 A 后，B/C 保持激活；没有其他启用依赖者且 A 的在途服务引用已释放时可自行关闭。排空期间展示具体引用者，不把历史依赖永久当作阻止原因。
- 卸载、升级和替换产物同样检查依赖版本、现有运行租约及状态迁移，不允许通过删文件绕过停用约束。
- 配置编译与交互式 enable 计算完整依赖闭包；启动校验已持久化的集合。导入先核对源封装 hash，再按当前 catalog 整理本地聚合，预览与提交一致。缺失依赖和非法版本拒绝。
- 自依赖和依赖环直接拒绝，不通过不确定的初始化顺序处理。

依赖拓扑控制初始化和服务就绪顺序，不替代 Hook 阶段顺序。request 变换、最终准入、原始响应计量和响应变换是框架定义的不同边界，不能仅靠 priority 数字保证预算正确。

### 作用域约束

激活和 scoped binding 是两种状态。开启一个 scoped 插件不等于它对所有请求执行；依赖解析不能自动复制未知的 route/service options。

跨插件服务依赖只接受全局 provider。消费者可以是 global 或 scoped：scoped 消费者依赖全局 provider，不会扩大消费者自身覆盖的请求范围。global 消费者要求全局 provider。scoped-to-scoped 服务依赖暂不支持，避免制造不清楚的绑定继承与多实例选择。

现有不使用新服务契约的 scoped 插件按原规则执行。token-metering 的 global 范围保证预算消费者的任何目标请求均能取得同一种服务。

## 插件服务契约

manifest 的 `services` 声明提供和消费的服务 ID、整数契约版本与运行进程，strict parser 和依赖图共同验证。本地服务可声明 control、worker 或 ingress 进程；远端服务通过已声明的 RPC、snapshot、event 或 channel 契约访问。平台验证身份、版本、大小和期限，插件验证业务载荷。

消费声明片段（完整 manifest 仍需入口、作用域等字段）：

```json
{
  "name": "token-budget",
  "dependencies": {
    "token-metering": "^1.0.0",
    "token-stats": "^4.0.0"
  },
  "services": {
    "consumes": [
      { "plugin": "token-metering", "id": "token-metering.v1", "version": 1, "process": "worker" },
      { "plugin": "token-stats", "id": "token-stats.pricing.v1", "version": 1, "process": "worker" }
    ]
  }
}
```

Host 在 provider 就绪后将只读、可撤销的服务句柄注入消费者。只有显式声明的依赖才能取得句柄；不能按任意插件名读取别人的 storage 或直接取得插件实例。

同进程调用使用句柄，跨进程调用由 Host 提供认证的 RPC 代理，不传递 JavaScript 对象引用。RPC 必须有严格 schema、大小和超时限制，并绑定 caller 插件、服务版本、运行代际、请求/attempt 和目标进程身份。当前 bound-attempt RPC 不能不经扩展就用于管理认证或 ingress 策略调用。

依赖只约束声明过的边，不允许消费期间动态查找任意服务。调用图及服务引用同样不能成环；超时后的迟到回调不能继续使用已撤销存储 capability 写入旧状态。

### 计量服务的具体职责

worker 中的 token-metering 接收框架提供的最终请求与原始上游响应流，先于响应转换观察 usage。服务输出稳定的 request/attempt ID、实际模型、规范化 input/output、来源、完整性及结算版本。

输入和输出各自优先采用官方 usage，缺失时接受可用的本地估算，并分别标记来源和完整性。后续官方结果替换对应估算，不能重复累加。无法计量或估算的部分输出为 unknown，不填零；预算消费者保留未知记录供排查，但不计入额度、不改变规则主状态，也不影响流量；统计消费者按不完整展示。

消费者在接纳前注册需求：token-stats 使用可降级订阅；token-budget 使用必需订阅。存在必需订阅时，协议能力检查、attempt 观察准备及失败反馈必须可确认。一个消费者慢或失败不应阻塞另一个消费者；预算故障必须回到预算插件的状态机，而不是被报表 Hook 吞掉。

计量插件不存储 Key 的额度，不决定是否放行，不持有管理身份，不查询统计插件账本。它报告无法计量及观察丢失；消费者决定这些状态的业务后果。无消费者时不建立观察流；两个消费者同时订阅同一 attempt 时共享解析状态但不共享可写账本。

## 扩展点与最终请求执行

平台提供通用扩展点，不能将“如果插件名是 token-budget”写入 core。

| 扩展点 | 平台保证 | 插件负责 |
| --- | --- | --- |
| management.setupStatus / initialize | 只路由当前 provider 的初始化请求、Origin 校验与页面框架 | 账号校验、原子初始化；独立初始化页面不创建登录会话 |
| management.authenticate | 唯一选中的提供者、互斥模式、错误不回退 | 验证账号会话并输出管理主体 |
| management.authorize | API 声明能力及当前主体传入，拒绝结果强制执行 | 验证当前管理员会话并授权 |
| data.finalAdmission | 最终目标冻结、身份插件最新状态、持久保护 guard、单次外部请求许可 | 范围、速率、预算业务判断 |
| data.beforeAttempt | 每次发送前执行，绑定请求及 attempt 租约 | 故障转移目标检查、必要准备和账务登记 |
| transport.observeRaw | 请求和原始响应的通用观察及显式完整性 | LLM 解析及 token 规范化 |
| plugin.lifecycleGuard | 生命周期与状态编辑串行化、在途引用可追踪 | 强制认证 guard、路由保护停用检查、迁移及清理保护；限速／预算策略不阻止明确停用，租约推迟销毁 |
| plugin.statePublish | 持久化版本、发布 ACK、代际隔离及恢复操作 | 策略内容和账务状态的生成 |

准入链只有纯 validate、可取消 prepare，以及 Host 的共同最终决定，不提供通用的跨插件分布式 commit。所有初步校验成功后才能 prepare；跨进程 prepare 仅允许建立绑定 request/attempt ID 的 pending 记录或订阅租约，不能永久扣减额度或速率。某个准备失败或结果未知时不发许可，按同一 ID 查询并取消已确认准备项；未确认项进入可恢复状态，不能换 ID 重试。预算 pending 不预留 token，未发送时可幂等取消。

ingress 在最终准入序列内通过插件重新校验主体、全部策略版本和准备证明，再运行无 I/O、不可 await 的插件校验及状态计划。插件只能返回 Host 管理的命名空间内存状态写集合，不能在此阶段自行向其他进程提交、执行存储写入或直接修改计数。Host 在临时状态视图中完成所有计划，任一拒绝、异常或冲突都丢弃全部计划；全部成功后，通过一次状态根替换同时发布插件状态变化和 request ID 的发送许可。Key 速率扣减与许可由此拥有共同决定点，不存在先扣成功再被另一个插件拒绝的可见中间态。核心理解的是通用状态事务与许可，不解释桶、token 或预算字段。

撤销与共同决定在 ingress 同一序列中排序。prepare 的所有 await 之后重新校验，旧许可不能复用于客户端新的 HTTP 请求。所有共同决定按 request ID 幂等查询，许可绑定原请求和运行代际；worker 丢失响应时先查询，不重新产生决定或第二次扣减。决定之前取消不提交任何计数；决定之后客户端取消仍算一次已接纳请求，不回滚速率，未发送的预算 pending 可标记取消。ingress 崩溃导致决定证据丢失时，旧代际不能重新授权该请求；预算账务按 pending 恢复，速率桶按已经定义的重启规则重建。

不能满足上述副作用限制的插件只能注册纯校验，不能参与最终状态计划。真正的账务结算发生在 attempt 计量之后，使用独立的幂等持久化协议，不纳入这一内存决定。最终请求目标或策略版本变动时，必须重新 prepare/校验后才进入共同决定，不允许继续使用旧计划。

已有请求固定其认证和插件策略快照。后续内部 attempt 不重复扣 Key 外部请求速率，不重新检查因后续撤销或预算耗尽而变化的准入条件，但仍运行原策略的目标检查和 attempt 准备。只有全部必需步骤成功才发送。

## 多进程分工

master、ingress 和 worker 分别承载各自的通用 Host 与业务插件。

| 进程 | 平台 Host | 插件职责 |
| --- | --- | --- |
| master/control | 管理 API、存储 Worker 协调、插件迁移和状态发布 | user-auth，Key 策略编辑，预算账本事务，统计 API |
| ingress | 全实例准入序列、通用身份验证与持久保护 guard、策略 Host | key-access 验证 Key 与最终范围，Key 限流桶，预算准入计数 |
| worker | scoped Hook、目标冻结、原始传输观察、服务句柄 | 最终模型提取，token-metering，预算 attempt 准备与结算提交 |

ingress Host 仅加载 manifest 显式 ingress entry；不将全部 worker 插件或 UI 包加载到 ingress。manifest 区分代码运行进程和请求作用域，global 表示每个声明进程中的实例范围，不表示插件同时在所有进程执行。

Key 访问范围等策略从 master 发布到 ingress，worker 只提供实际目标和同请求的计量。每个 worker 的计量 provider 各有实例，ingress 的每 Key 桶及预算准入状态全实例只有一份；global 不能被理解为“整个部署只有一个 JS 对象”。

插件 RPC 验证 worker、配置 revision 和绑定。通用 RPC 区分新请求、仍有租约的 drain worker 在途调用、控制面调用，防止切换配置后拒绝原 worker 的合法结算，也防止已退出 worker 的旧消息继续有效。

## 状态与持久化

Key 真值与生命周期由 key-access 插件的耐久状态及发布协议负责。该插件保存凭证摘要、撤销状态、保护集合和每 Key 授权；key-rate-limit 按稳定 Key ID 保存策略；token-budget 按规则与计账桶保存用量，支持共享桶和单 Key 桶。管理员、会话与预算账本归相应插件。

core 提供 collection 和 resource extension 的通用只读 Host：按 manifest 声明加载 DTO reader，只传入 `get/list`，不启动已停用插件，不授予写权限。创建和撤销 Key 属于插件 API。配置 Worker 原子持久化管理强制认证 guard 和 provider 激活选择；guard 不进入普通配置导入导出。平台另行持久化受保护路由要求，catalog 目录缺失或读取异常不能抹掉这些保护。

平台提供异步 durable-state capability。插件状态、密钥、KV、命令日志、可靠事件和快照在 plugin-state.db，配置在 bungee.db，观察数据在 access.db。独立存储 Worker 执行查询与事务；master 通过消息协调，不在监督线程扫描 SQLite。普通 CAS 不记录历史命令，需要幂等结果的业务复用命令日志。状态、命令结果及 outbox 必须同库原子提交，未知结果不能自动重执行，见[存储契约](storage.md)。

Host 维护命名空间和版本，插件声明业务记录 schema。命名空间是 SDK 能力边界，不是同进程代码沙箱；安装插件代码属于可信管理操作。普通 PluginStorage 的观察能力由观察库承载，KV 由插件状态库承载。观察接口可以降级，不能作为强制预算权威，也不提供 SQL 沙箱。

| 持久化内容 | 所有者 | 是否受日志清理影响 |
| --- | --- | --- |
| 数据面 Key 摘要、授权、保护集合与撤销 | key-access | 否 |
| 管理身份、初始化状态及会话 | user-auth | 否 |
| 管理 provider 选择、路由保护 guard | core 通用 Host | 否 |
| 访问范围、Key 速率策略 | 对应策略插件 | 否 |
| 预算策略、attempt、周期账本 | token-budget | 否 |
| 统计聚合、价格缓存、图表数据 | token-stats | 按其保留策略 |
| 计量解析临时状态 | token-metering | 不属于持久化真值 |

停用保留插件状态，重新启用不清零额度；卸载代码不自动删除数据。显式清理命名空间需要通过 lifecycle guard，不能有未结算记录或引用该状态的运行租约。Key 撤销不删除尚需结算的对象身份；Key ID 永不复用。

停用期间保留的策略不作用于新请求，重新启用恢复原策略与账务，不追溯计入停用期间接纳的流量。存在未知用量记录不阻止明确停用，且相关记录保留供排查；重新启用预算后继续按已确认用量与[预算规则](../../plugins/token-budget/INTEGRATION.md)执行。

普通代理配置导入导出不替换管理身份、Key 或插件耐久运行状态，也不包含管理强制认证 guard。对于身份插件选择、激活集合和引用安全状态的配置，导入必须经过相同授权与 lifecycle 校验；已保护的 provider 不能通过在线替换、停用或导入解除。

## 两类发布与生命周期

插件代码、激活集合和 scoped binding 仍走配置 revision 和 worker 滚动发布。Key 变更与插件动态策略走独立的通用状态版本发布，不为额度或撤销替换整个 worker。基础层只理解版本、身份、持久保护要求、发布结果和必需扩展是否就绪，不解释策略内容。

初始化按依赖拓扑：catalog 验证 → provider 初始化 → 服务 ready → consumer 初始化 → 必需扩展校验 → 接纳新请求。control、ingress 和目标 worker 均报告同一 catalog/依赖图版本及所需服务 readiness，才允许相应运行代际服务。

候选运行时未 ready 时继续原 serving 代际。配置已提交而运行发布失败，返回 degraded/pending，不回滚数据库，不报告启用完成。不可因为新插件失败就向外提供缺少该强制策略的新运行代际。依赖关闭或故障时，已配置的必需扩展保留失败状态，相关新请求拒绝，不静默跳过。

停用执行：授权 → 锁定配置及相关状态版本 → 检查依赖、路由保护和认证切换 guard → 准备不含该消费者的新代际 → 协调准入切换 → 原请求排空和恢复 → 逆拓扑销毁。Key 限速／预算的有效策略、在途请求及待结算记录不阻止其停用切换，它们决定旧实例与状态何时能释放；清理数据和卸载代码仍须等待引用及未结算记录解除。

插件激活发布与 ingress 策略切换使用一个协调操作。新 worker 及其余必需扩展 ready 后，在 ingress 最终准入序列确定切换点。此后新请求不执行已停用插件；尚未取得许可的旧 prepare 必须取消并按新代际重新准备、校验，不能沿用旧计数计划或发送许可。切换前已获许可的请求按原快照执行。新请求仍须满足保留的保护要求及其他启用插件的规则。

操作状态区分 pending、新请求已切换但 draining、完全 stopped；切换确认前不能报告限制已取消。排空中的实例仅服务已有请求租约及幂等结算、恢复，不接受新的订阅或业务需求；原请求允许按原策略建立后续 attempt。消费者引用释放前不得销毁 provider，不能把新 revision 中不再激活当成旧实例立刻可卸载。停用本身不强制中断流，原请求超时和故障处理规则继续生效。

排空期间重新启用创建独立运行代际，复用同一耐久命名空间与幂等 ID。新旧代际的结算通过同一 writer 去重，不能初始化空账本；预算新准入先恢复必要账务，不能用重新启用绕过未知结果。

## 可选功能的关闭与故障

| 场景 | 行为 |
| --- | --- |
| 尚未选择管理保护，或停机显式 release-auth 后，且路由未配置保护 | 匿名管理、公开代理；选中认证 provider 但未就绪时拒绝管理访问 |
| 关闭 token-stats，预算仍启用 | 拒绝：预算依赖它的定价服务，须先停用预算及其他依赖者 |
| 关闭 token-metering，但有消费者激活或排空租约 | 拒绝并列出依赖者或在途引用者 |
| 关闭 token-budget，但仍有有效预算策略或待结算/在途请求 | 允许切换，新请求不受预算限制；原请求继续计量结算，状态保留，旧实例延后释放 |
| 关闭 key-rate-limit，但仍有有效策略 | 允许切换，新请求取消限速；保留策略，原请求使用原快照 |
| 关闭 key-access，但仍有受保护路由或启用依赖者 | 拒绝，须先解除全部保护并停用依赖者 |
| key-access 故障、保护状态读取失败或目录缺失 | 持久 guard 保留已有保护，不能变为公开 |
| 存在未知用量记录时明确关闭预算，再重新启用 | 停用后新请求无预算限制；未知记录与已确认用量均保留，重新启用后继续按已确认用量判断规则状态 |
| user-auth 故障或候选初始化失败 | 保持管理认证模式，不自动恢复匿名管理 |
| 计量失败，只有统计消费 | 统计标为不完整，不因报表故障终止代理流 |
| 计量失败，有预算消费 | 已发送流继续；预算插件将对应尝试记录为未知用量供排查，不计入已确认额度，后续请求按已确认用量判断 |
| master 不可用 | 无需 durable prepare 的既有策略按可信 ingress 状态继续；需要耐久登记的新预算 attempt 拒绝 |
| provider 原进程崩溃 | 不承诺流连接存活；重新服务前恢复版本及必要状态 |

没有强制认证时允许匿名管理；启用后所有管理操作要求有效会话，所有登录拥有同等管理能力。已安装 provider 的强制认证通过停机、本地 TTY 的 `release-auth` 主动解除；在线停用、替换和导入都不能解除保护。没有成员或角色分级。

## 插件中心与 SDK 界面

插件中心所有已安装插件可见，包括只提供服务的插件。展示：类型、支持作用域、运行进程、声明依赖、当前被谁依赖、服务健康、期望激活状态、实际发布状态及停用阻止原因。服务插件的“无 route/service 绑定”是正常状态，不显示为未使用故障。

依赖自动开启由操作结果列出，禁用按钮显示不能关闭的具体原因，API 同样强制检查。Key 限速与预算可直接关闭；访问控制须先解除全部保护。界面说明哪些限制取消、哪些 guard 尚未满足及数据保留情况。展示期望停用、新请求已切换、排空及完全停止；provider 分别显示启用依赖者和排空引用者，二者均为空时可关闭。

访问控制插件设置页统一维护 Key 与路由保护；创建或编辑 Key 只保存授权；路由保护由独立的公开开关修改。保护集合与授权范围分开，最后一个 Key 撤销不解除保护。core 通过通用 resource extension 读取高级策略摘要及停用后的只读状态。

没有强制认证时 Dashboard 直接进入。用户认证首次启用弹窗收集账号、密码和确认密码，以 `managementSetup.operation: "initialize"` 创建首个账号；已有账号以 `operation: "verify"` 验证。初始化状态查询只读，不启动插件。账号先提交到插件库，配置激活提交失败时保留账号，重读状态后改用已有账号验证；Host 不假设跨库原子性。启用弹窗随后建立 Cookie 会话，Host Cookie-only verify 核验后才加载 Dashboard、导航与插件 API。独立 `/#/setup` 呈现 provider 初始化组件，只创建账号并回登录页。core 不维护账号表，所有有效登录具有完整管理权限。

身份插件通过 `offlineRecovery: {kind: "identity", actions}` 声明各动作的 prompts 和 run。Host 通用分发终端输入、插件命名空间和时钟，持停止锁并等待存储关闭 ACK，不先启动插件或读取初始化状态，也不自动修改 provider 选择。user-auth 声明新增用户、按用户名改密和恢复锚点管理员；宿主保留 `release-auth` 通用动作。结构化输入仍仅用于 `kind: plugin-state`，详见[SDK 参考](../reference/plugin-api.md#离线恢复能力)。

插件开关保留原有 BSwitch；依赖或 guard 不能满足时 disabled，并说明具体原因，不修改基础组件样式。

## 实现定位

- [依赖图](../../packages/core/src/plugin-dependencies.ts)验证启用闭包、版本、循环与服务声明；[manifest parser](../../packages/core/src/plugin-manifest-catalog/manifest-parser.ts)严格解析契约。
- [服务 Host](../../packages/core/src/plugin-services.ts)与 [scoped registry](../../packages/core/src/scoped-plugin-registry.ts)管理声明、就绪和在途租约。
- [准入 Host](../../packages/core/src/data-admission/host.ts)、[worker 协调](../../packages/core/src/data-admission/worker.ts)及 [RPC](../../packages/core/src/data-admission/rpc.ts)执行版本复核、可取消准备与共同决定。
- [耐久状态](../../packages/core/src/plugin-durable-state.ts)提供命名空间、CAS 和幂等命令；[离线恢复](../../packages/core/src/master-runtime/offline-recovery.ts)持实例锁调用插件恢复能力。
- [观测存储](../../packages/core/src/plugin-storage.ts)提供通用能力，[统计 SQL](../../plugins/token-stats/server/storage.ts)归统计插件所有。观察能力与耐久业务状态分开授权。

## 统一网关装配与 SDK 3 内容需求边界

核心 HTTP 入口、路由、准入、选择、重试、请求规则、转发、响应规则、日志和正文服务都经 `Plugin.register(hooks)` 装配。正文服务通过同一 BaseHook 上的同步 `onGatewayBody` 提供者创建唯一 BodySource；没有第二套正文容器。启动校验每个必需阶段恰好一个 provider，缺失或重复直接失败。AsyncLocalStorage 固定本请求的运行装配，配置发布不替换在途请求快照；scoped 插件继续按原作用域顺序执行。

插件核心导入仅允许 `@jeffusion/bungee-core/plugin`，禁止源码或 dist 深层导入。SDK 暴露 BodyHandle 类型与上下文内的受控句柄，不暴露建立 reader 的运行时 factory；控制面 SDK 不因正文类型导入而加载 node:zlib。所有随发行插件统一使用 SDK 3，不提供兼容声明。

正文视图区分 original-request、outbound-request、upstream-response、client-response，绑定 request/attempt、版本、媒体及编码。响应瀑布在每个 tap 后更新表示；只读操作复用冻结缓存，写操作产生新版本。完整正文生命周期、独立的 WebSocket 边界及配置整理规则见 [HTTP 正文架构](./http-body.md)。

代理默认按 opaque 字节流传输。所有 runtime 插件/handler 必须实现 `bodyRequirements(context)`；manifest schema 为 3，缺方法明确初始化失败，不使用旧插件或兼容声明回退。需求按当前方法、URL、路由和已选择的 Service/Upstream 求值，未选中的 endpoint 插件不能要求读体。

请求需求区分 `none`、`json-read`、`json-write`：只读视图保留原始 wire，只有显式改写才序列化；响应需求为 `('json' | 'sse-json')[]`，重放通过独立 `replay` 声明。功能关闭、元数据操作、模型从 URL 可取得时不因 Hook 存在读取内容。预算模型筛选通过 `json-if-present` 请求解析已有正文，模型授权按准入策略声明 JSON 需求，无策略不会触发强制解析。

统计的 optional observe 独立于强制内容需求。token-metering 无消费者时不解析，有消费者时通过 BodyHandle 复用 wire、decoded、JSON 和 SSE 事件缓存；日志与 Token 可分别关闭，消费者的积压、期限、失败及取消互相隔离。HTTP body_parser_limit、worker 并发资源预算、日志保存配额是三个边界，不把日志保存上限变成统计或 HTTP 内容上限。gzip/zstd 在中央按需解码，同一表示正常计算只解析一次。超限、解码失败、不支持编码和慢消费者标记 incomplete 并继续主流；未知用量不填零。预算强制准入和可靠结算仍失败关闭。

资源默认见[正文架构](http-body.md)，可重复测量见[性能指南](../guides/performance.md)。资源容量不足可能拒绝必要解码或使可选消费者不完整。架构 CI 检查与负例测试在构建前执行；管理 API、OAuth、账号 usage 和模型目录是辅助网络边界，不能据此允许代理插件自行读取 HTTP 正文。

SSE Hook 使用独立封套 `{data,json?,event?,id?,retry?,comments?,raw?}`，原始事件元数据与 JSON 分离，禁止 `_event` 注入及按 payload.type 重建原始 event。转换器显式生成新协议事件，N:M 输出各自封套。

## Control 独立就绪

依赖图分别提供激活闭包和本地启动顺序。control 在首次数据面发布认领之前按本地依赖启动，配置提交后独立协调启停。已认领及执行中的发布、宿主持有的 serving 快照、ingress 的 active／prepared／retired 快照和状态租约共同保留旧实例及其依赖；引用最终释放后按消费者先于 provider 的顺序销毁。暂时失鲜的 ingress 目录保留最后认证的引用，直至新鲜目录确认释放。

启用状态、control 就绪和数据面 serving 分别判定。worker／ingress 发布校验其实际消费的控制服务，并要求声明 ingress 策略的组件具有已就绪的控制端策略来源。无关 control 故障保留组件降级状态，已持久化配置仍返回真实提交结果。管理 provider 就绪不以 worker 发布成功为前提，被选择的认证插件失败拒绝管理访问。

控制协调与认证预激活复用管理变更队列。提交结果未知时先重查原命令，确认当前配置及认证保护后再收敛控制实例。状态租约结算和 ingress 回调只调度后续协调，让原调用先返回，避免停止实例时等待自身。
