# models.dev 目录（models-dev）

`models-dev` 下载并维护 `https://models.dev/api.json` 的模型目录，保留无价格模型、所有 provider 及其 `api` 和全部模型字段。插件：

- 通过 Bungee 的版本化快照机制发布不可变快照；
- 在 control 与 worker 进程中发布相同契约的**本地只读服务** `models-dev.catalog.v1` 和 `models-dev.capabilities.v1`；
- 在 control 提供目录状态/设置/刷新与查询的 HTTP API。

其他插件只依赖并消费该公开服务，不读取 models-dev 的 KV、表或文件，也不导入下载/缓存实现。

## 数据与一致性

- control 是唯一网络写入者：下载、解析并将 `{version, fetchedAt, catalog}` 原子提交到平台分块快照，成功提交后才发布新版本。目录正文仅从平台快照恢复；没有快照时保持空状态，等待首次成功下载。
- 刷新失败保留最后一次有效目录并给出明确 `error`；快照缺失时服务状态为 `empty`/`failed`，绝不伪装成价格 0。
- worker 消费 control 发布的平台版本化快照，验证摘要和正文结构后在本进程构建只读目录视图，每 5 秒对账并在版本更新时整体原子替换。请求期的定价和查询使用该视图，不访问网络或数据库。
- 其他插件从本进程的公开服务读取目录和能力；管理 UI 通过 control HTTP API 查询。目录快照的标识为 `models-dev.catalog.snapshot.v1`。消费者不得读取插件私有存储或导入 `server/*` 内部实现。
- 插件要求平台提供耐久分块快照存储 `services.snapshot.store()`；缺少该能力时，控制面返回能力错误。
- 目录正文通过分块快照传递，快照正文上限 32 MiB，保留 3 个版本。

## 公开契约

[contract.ts](contract.ts) 导出服务 ID、快照契约与读取类型。两个只读服务都同步查询进程内快照，不进行 I/O。

### 目录服务 `models-dev.catalog.v1`

- `status()`：`empty|ready|stale|failed`、版本、抓取时间、provider/model 计数、错误。
- `providers()`：provider 列表，含 `provider.api`。
- `modelOptions({provider,search,page,pageSize,pricedOnly})`：有界分页模型列表；`pricedOnly: true` 仅返回有可用价格的模型，并在筛选后计算总数与分页。
- `resolveModel({ model, pricingProvider?, url?, mode? })`：解析一个目录模型；没有匹配时返回 `null`。
  - `mode: "exact"`（默认）：区分大小写。显式 `pricingProvider` 优先；未显式指定时，依次尝试上游 URL 匹配的提供商、已知提供商前缀和全目录唯一的精确模型名。
  - `mode: "estimate"`：用于参考定价，还可匹配归一化名称、原始模型提供商和同系列带日期的版本。显式提供商 ID 仍限定查找范围；URL 仅作为提示。估算匹配不用于确认模型能力。
- `resolveProvider({ url })`：按规范化后的 host 和路径段匹配 `provider.api`，无匹配或歧义时返回 `null`。

### 能力服务 `models-dev.capabilities.v1`

- `status()`：返回同一目录快照的状态。
- `model({ provider?, model, url? })`：按精确、区分大小写的模型 ID 读取能力。显式 `provider` 优先；否则，如有 `url`，必须从 `provider.api` 唯一匹配提供商；若未提供 URL，则要求模型 ID 在全目录唯一。找不到对应条目时返回 `null`。
- 结果含 `provider`、`model`、`name`、`catalogVersion`，以及上下文窗口 `contextWindow`、输出上限 `outputLimit`、工具调用 `toolCall`、推理 `reasoning` 和输入模态 `inputModalities`。缺失或非法的数值上限为 `null`。
- 推理控制项 `reasoningOptions` 来自目录的 `reasoning_options`，不从 `reasoning` 推断。`reasoningOptionsStatus` 为 `known`、`missing` 或 `invalid`；缺失或无效时列表为 `null`，经过校验的空列表仍为 `known`。

## HTTP API（control）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/catalog/status` | 状态、设置、上次尝试/成功、下次刷新、错误、计数、版本 |
| GET | `/catalog/providers` | provider 列表 |
| GET | `/catalog/models?provider=&search=&page=&pricedOnly=` | 有界分页模型；`pricedOnly=true` 仅返回有价格的模型（也接受 `1`、`false`、`0`） |
| PUT | `/catalog/settings` | `{autoRefresh, intervalHours, timeoutSeconds}` |
| POST | `/catalog/refresh` | 触发一次刷新（异步） |

## 刷新设置

设置页管理目录刷新，供消费目录的插件共用。自动刷新默认开启；`intervalHours` 为 1–24 小时的整数，默认 24；`timeoutSeconds` 为 5–120 秒的整数，默认 15。

设置输入只接受整数，必填空值不能保存。界面中的越界整数在失焦或按 Enter 时调整到最近边界；HTTP API 拒绝超出范围的值。
