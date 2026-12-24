# 开发指南

本指南面向 Bungee 仓库贡献者，说明如何从源码启动、构建和验证改动，以及 CI 如何决定回归范围、校验发布证明。

## 开发环境

- Bun `1.4.2`：项目、Docker 和 CI 使用同一版本。
- Node.js `>=22`：根包声明的工具链兼容范围。自动发布工作流另行配置 Node.js 和 npm，用于 npm 可信发布。

## 仓库结构

| 目录 | 职责 |
| --- | --- |
| `packages/core/` | 运行引擎，包括 ingress、master/control、worker、请求处理、插件宿主和管理接口 |
| `packages/cli/` | 安装、初始化、离线恢复、守护进程和配置命令，见 [CLI 参考](../reference/cli.md) |
| `packages/llms/` | 可复用的协议转换及面向插件的公开接口 |
| `packages/types/` | 核心和工具共用的 TypeScript 契约类型 |
| `packages/ui/` | Svelte 管理界面和插件 UI SDK；管理界面构建产物嵌入核心 |
| `plugins/` | 随运行时分发、独立激活的插件；清单可声明服务端、控制面、ingress 或 UI 入口 |
| `docs/` | [项目文档](../README.md) |
| `scripts/` | 构建、检查、容器运行和发布工具 |
| `docker-compose.yml` | [容器部署配置](deployment.md) |

## 从源码启动

按[源码快速开始](../../README.md#from-source)安装依赖、运行首次 `bun run build`，并使用稳定的插件密钥初始化隔离的 SQLite 存储。启动时沿用初始化所用的路径和密钥。`bun run dev` 监听源码变更，`bun run start` 不监听；生成的 UI、共享包或编译后的插件入口变更后应重新构建。

管理界面默认位于 `http://localhost:8089/`，设计系统页面位于 `http://localhost:8089/#/design`。管理 API 使用 `/api`，已激活插件的沙箱 iframe 资源使用 `/plugins`，健康检查使用 `/health`。独立运行时，公开监听器默认绑定 `0.0.0.0:8088`，只处理代理流量，不提供管理页面或 API；源码快速开始把开发实例的公开监听器也限制在回环地址。

## 根目录命令

除非工具另有说明，从仓库根目录执行命令。命令定义以 [根包配置](../../package.json)为准。

| 命令 | 用途 |
| --- | --- |
| `bun run start` | 从源码启动核心，不监听文件变更 |
| `bun run dev` | 从源码启动核心，监听文件变更 |
| `bun run build` | 构建共享类型、协议转换、原生组件登记表、管理界面、核心和 CLI |
| `bun run build:full` | 执行 `build`，再打包独立二进制 |
| `bun run build:clean` | 删除工作区的 `dist`、本地 `bin/bungee-*` 产物和嵌入管理界面的生成源码 |
| `bun run build:types` | 构建共享类型 |
| `bun run build:llms` | 构建协议转换包及公开插件接口 |
| `bun run generate:widgets` | 根据插件清单生成原生组件登记表 |
| `bun run build:ui` | 构建管理界面 |
| `bun run bundle:ui` | 将已构建的管理界面资源嵌入核心 |
| `bun run build:core` | 构建核心、存储 Worker、公开插件 SDK 和随附插件 |
| `bun run build:cli` | 构建 CLI |
| `bun run build:binaries` | 构建独立二进制 |
| `bun run check:architecture` | 检查网关架构、测试维护规范和 UI 规范，并运行各检查器的单测 |
| `bun run test` | 构建当前产物，再依次执行全部单测和集成测试 |
| `bun run test:fast` | 执行全部单测，不启动数据库、服务、子进程或浏览器 |
| `bun run test:integration` | 执行全部集成测试，使用隔离的本地资源 |
| `bun run test:plan --base <ref>` | 以 JSON 输出累计差异对应的测试范围，不构建也不执行测试 |
| `bun run test:affected --base <ref>` | 按计划构建，执行全部单测和选定的集成测试；纯文档改动不执行应用回归 |
| `bun run benchmark` | 用合成数据测量 HTTP 正文处理的资源用量和耗时 |
| `bun run version:sync <version>` | 写入根包及工作区包的版本元数据 |
| `bun run publish:dry` | 完整构建并试打包，不发布 |
| `bun run publish` | 手动构建和发布 npm 包，再上传独立二进制；需要发布授权和相应凭据 |
| `bun run release:binaries <version>` | 将已构建的二进制归档上传至指定版本的 GitHub Release；需要 `GITHUB_TOKEN` |

## 构建流程

根 `build` 按以下顺序生成相互匹配的产物：

1. 构建共享类型和协议转换包。
2. 生成原生组件登记表。
3. 构建管理界面并将静态资源嵌入核心。
4. 构建核心、存储 Worker 和随附插件。
5. 构建 CLI。

[核心构建脚本](../../packages/core/scripts/build.ts)在打包前调用[图标资源生成器](../../packages/core/scripts/generate-icon-resources.ts)，读取锁文件确定的 Iconify JSON 依赖，将名称索引、许可证元数据和压缩后的离线图形数据写入 `packages/core/src/ui/icon-resources.ts`。不要手动编辑生成文件。新增图标集时，声明数据依赖并在[图标集登记表](../../packages/core/src/ui/icon-collections.ts)中注册；图标发现、校验和搜索使用该登记表，无需修改前端。验证代表性图标和默认映射，不必遍历整个图标集。

打包核心入口和公开插件 SDK 后，核心构建脚本还单独编译三个存储 Worker。运行时从构建产物加载它们，不依赖源码目录。

| 用途 | `packages/core/dist/` 中的产物 |
| --- | --- |
| 配置存储 | `config-storage-worker.js` |
| 插件状态存储 | `plugin-state-worker.js` |
| 可观测性存储 | `observability-worker.js` |

## 测试策略

测试放在主要被验证的包、插件或工具内：`packages/<package>/tests/`、`plugins/<plugin>/tests/` 或 `scripts/tests/`。跨模块流程放在根 `tests/`。按职责使用以下目录：

- `unit/`：使用确定性输入、受控时钟和替身验证规则，不启动真实数据库、监听器、子进程或浏览器。
- `integration/`：验证真实本地数据库、服务接口或进程协作，只启动目标所需资源。
- `helpers/`：显式管理准备、等待和清理；导入辅助模块不得分配资源。
- `fixtures/`：存放被测系统加载的数据或组件。

测试文件用连字符命名为 `<行为>.test.ts`，层级由目录表达。测试入口不相互导入，生产代码不导入测试。集成测试复用当前代码树的构建产物和同文件中的服务，案例之间隔离数据，跨文件使用独立资源。以可观察的结果确认异步操作和清理完成；不靠重复执行或添加固定等待掩盖失败。快照与测试就近保存，数据库、截图、日志和性能结果留在仓库外。

按 [UI 人工审查清单](../../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md#8-manual-ui-review)验证页面展示和交互。自动化回归验证业务规则、服务契约和进程行为；真实供应商或凭据验证不属于普通回归。

从仓库根目录运行 `bun run test` 执行完整回归。直接执行 `test:fast` 或 `test:integration` 前先构建；相关 SDK 或产物发生变化后重新构建。两个分类入口通过 `--isolate` 隔离测试文件，分别按 `tests/unit/` 和 `tests/integration/` 路径筛选。Bun 依据目录发现测试，不维护单独的文件名单；[bunfig.toml](../../bunfig.toml)排除辅助代码、夹具、手动验收、生成目录和 `**/tests/benchmarks/**` 等路径。

`bun run build` 只构建，不运行检查。`bun run check:architecture` 按顺序执行[网关架构检查](../../scripts/checks/check-gateway-architecture.ts)、[测试维护检查](../../scripts/checks/check-test-hygiene.ts)和 [UI 规范检查](../../scripts/checks/check-ui-spec.ts)，并分别运行检查器的[单元测试](../../scripts/tests/unit/checks/)。测试准入、隔离和性能预算见[脚本与测试维护指引](../../.agents/skills/scripts/SKILL.md#测试维护)。

### 按改动范围验证

从仓库根目录指定清晰的比较基线：

```bash
bun run test:plan --base origin/main
bun run test:affected --base origin/main
```

本地选择覆盖累计提交、已暂存和未暂存的改动，以及未被忽略的新文件；重命名、删除同时考虑相关路径及变更前后的依赖关系。计划记录基线提交、被测提交和内容标识。本地工作区使用 SHA256 指纹，CI 的提交模式使用 Git 树 SHA。基线缺失或 Git、配置不可读取时直接报错，不生成空范围。

可选的 `--head SHA` 记录 PR 源提交身份，只接受 40 位小写十六进制 SHA。它不选择检出的内容，也不要求本地已有该提交。生成 CI 证明必须提供该身份，本地计划可省略。

非纯文档改动始终执行全部单测。集成范围取命中规则的并集：

| 改动 | 验证范围 |
| --- | --- |
| 明确列入规则的文档、许可证、Agent 规则或技能路径 | 全部改动均为文档时，不构建产品、不运行应用测试；CI 仍执行 `check:architecture` |
| 管理界面或插件 UI | 构建和全部单测，不增加集成项；插件没有测试时回退全量 |
| 插件服务端或插件契约 | 插件及其反向依赖插件、核心和根目录的集成测试 |
| 插件清单 | 与插件服务端相同 |
| CLI | CLI、核心及根目录的集成测试 |
| 协议转换包 | 转换包、核心、根目录、使用其 SDK 的插件及其反向依赖的集成测试 |
| 核心、共享类型、工具、依赖、构建配置或 CI | 完整回归 |
| 测试入口 | 全部单测及改动后仍存在的集成测试入口 |
| 模块辅助代码或夹具 | 归属模块及已识别的跨模块使用方的测试 |
| 根级辅助代码或夹具、未知路径、因受影响而选中但无测试的可执行模块 | 回退全量，并记录原因 |

[范围规则与依赖发现](../../scripts/checks/test-selection.ts)由[测试选择入口](../../scripts/checks/select-tests.ts)调用。文档豁免按路径判定；夹具中的 Markdown 是测试输入，不属于文档豁免。新增测试按目录发现。新增模块、跨模块依赖或夹具使用方时，同步检查范围规则及其用例。不要把按范围执行的结果报告为完整回归。

`test:affected` 按计划自行构建；`test:plan` 不构建、不测试。直接运行分类命令总是执行整个分类。CI 每次使用同一份基于提交的计划；执行时拒绝与当前提交或代码树不符的计划，实际执行记录和 Bun 原生耗时写入仓库外的临时目录。

### 构建产物与存储验证

完成构建后，可单独运行[真实进程集成测试](../../tests/integration/real-process-canonical.test.ts)：

```bash
bun test --isolate tests/integration/real-process-canonical.test.ts
```

测试通过回环 HTTP 访问已构建的 JavaScript 运行时，使用独立的临时存储和本地上游。它验证正常重启后 Cookie 和 Bearer 会话、已保存的代理路由仍可用，没有服务中的 Worker 时已鉴权的管理功能仍可用，并检查所属进程退出和端口关闭。凭据撤销和离线账户恢复由各自的集成测试覆盖。JavaScript 回归通过不代表独立二进制或其他平台通过验收。

手动验收独立二进制的存储时，将已构建的可执行文件路径传给[存储验收脚本](../../tests/manual/storage-native-acceptance.ts)。脚本也验证凭据撤销和离线账户恢复，不属于自动回归：

```bash
bun tests/manual/storage-native-acceptance.ts /absolute/path/to/bungee-linux
```

## CI 与发布

### PR 验证

从开发分支直接向 `main` 提交 PR。[CI 工作流](../../.github/workflows/ci.yml)在 PR 及后续更新时运行，以 PR 基线 SHA 与实际检出的测试提交比较，覆盖整个 PR 而非最后一次推送。

| 平台 | 构建、集成和最终核验使用的 runner | GitHub Actions 必需检查的精确名称 |
| --- | --- | --- |
| Linux | `ubuntu-24.04` | `test (ubuntu-latest)` |
| macOS | `macos-latest` | `test (macos-latest)` |

`ubuntu-latest` 是 Linux 矩阵标识，不是上表任务实际使用的 runner。仓库分支保护应将两项必需检查绑定到 GitHub Actions，并启用严格状态检查：合并前，两项检查须通过，PR 分支也须与 `main` 保持同步。

非纯文档计划每个平台各构建一次并执行全部快速测试。需要集成测试时，独立任务从对应平台和代码树恢复构建产物（包括嵌入的管理界面资源、离线图标资源和原生组件登记表），再串行执行选定用例并使用 `--isolate` 隔离测试文件。各任务使用独立工作区和端口；最终检查对照 Bun 的实际执行文件记录核验证据，缺失、失败、取消或意外跳过的任务不能通过。非纯文档计划另外在 Linux 上构建生产 Docker 镜像但不推送，检查选中的运行时版本、可执行文件、相邻插件目录和配置初始化。生成最终证明前，计划要求的 Docker 任务也必须成功。

### 发布证明

推送到 `main` 会启动 [Release 工作流](../../.github/workflows/release.yml)。发布前，工作流确认提交是合并到 `main` 的 PR 的最终提交，其最新 PR CI 及两项平台检查均成功，且当前 Git 树与 CI 证明中的测试树一致。管理员绕过分支合并规则也不能免除这项发布验证。

[CI 证明检查](../../scripts/checks/test-proof.ts)使用 `testCommit` 和 `tree` 标识被测的检出内容，用 `head` 和 `pr` 标识来源 PR，用 `runId` 和 `runAttempt` 标识执行，并记录范围 (`none`、`affected` 或 `full`) 和两平台结果。证明中的 `head` 取自计划，发布时与 GitHub 独立提供的 PR 源提交比较。PR CI 可能检出合并提交，变基合并也可能生成不同的提交 SHA；两者只要 Git 树相同即可比较测试内容。

- 只有同一 Git 树上双平台成功的 `full` 证明可直接复用。对有效的 `none` 或 `affected` 证明，Release 在进入发布环境、取得发布凭据、变更版本或上传产物前，调用共享 CI 工作流执行双平台全量验证。
- 共享全量验证以发布提交作为检出内容和比较基线，即使差异为空也选择全部测试。来源 SHA 仍使用原 PR 的 `head`；全量证明绑定实际执行它的 Release 运行和尝试，不改变原 PR 证明的身份。
- 缺少、过期、格式不受支持或身份不匹配的 `tested-pr` 证明会阻断发布，而不是用发布流程补跑替代；证明产物保留 14 天。证明缺失或过期时应先重跑 PR CI。

### 发布产物

Release 串行发布，并在调用 semantic-release 前再次确认远端 `main` 仍指向待发布提交。semantic-release 使用限于本仓库的 GitHub App 安装令牌提交包版本和 `CHANGELOG.md` 并创建 GitHub Release；版本提交含 `[skip ci]`。npm 使用通过 GitHub Actions OIDC（`id-token: write`）的[可信发布](https://docs.npmjs.com/trusted-publishers)，不使用 GitHub App 令牌或预存的 npm 发布令牌。

发布新版本后，独立任务检出并校验已发布提交，将版本标签和 `latest` 标签的镜像推送到 GHCR，并构建独立二进制归档、上传至 GitHub Release。未发布新版本时不发布这些产物。

## 工具维护

永久工具放在 `scripts/`；只供单个包使用的工具留在包内。临时诊断及证据放在仓库外。

| 目录 | 职责与副作用 |
| --- | --- |
| `scripts/build/` | 从源码和清单生成包产物、原生组件登记表、嵌入 UI 和二进制归档；可覆盖生成文件 |
| `scripts/checks/` | 分析源码语法树、检查测试与 UI 规范、选择测试范围并校验实际执行证明 |
| `scripts/runtime/` | 容器启动和健康检查；读取容器环境，以退出码反映管理面和数据面是否均已就绪 |
| `scripts/release/` | 同步版本、试打包、发布包及上传归档；真实发布需要授权 |
| `tests/benchmarks/` | 从合成正文负载获得资源和延迟指标，不使用生产数据 |

在仓库根目录执行 `bun scripts/build/generate-favicons.ts` 可重新生成 `packages/ui/public` 下的站点图标和 Web 应用清单。脚本需要 `rsvg-convert`，以该目录下的 `favicon.svg` 为输入。

[手动发布脚本](../../scripts/release/publish.ts)从自身路径定位仓库根目录。`publish:dry` 仍执行 `build:full`，但把 npm 包打到仓库外的临时目录，结束时只清理该目录并还原临时改写的 `package.json`，不删除仓库已有的归档。

[二进制上传脚本](../../scripts/release/upload-binaries.ts)接收不带 `v` 的 `<version>`（例如 `6.29.0`），由脚本拼接出标签 `v6.29.0`，并从环境读取 `GITHUB_TOKEN`。它使用 `bin/` 中已构建的归档。手动发布中若上传失败，命令以非零状态退出，已发布到 npm 的包不会回滚；修复错误后，按提示单独重试上传，不重复发布 npm 包。

## 运行时诊断

### 间歇性停机失败

运行时在聚合错误前，在失败点记录 `Shutdown step failed`。结构化 `shutdown` 字段记录清理阶段 `stage`、有界脱敏错误链（含可用的错误码和堆栈）及该阶段可用的耗时等信息。Worker 清理记录已确认的数量，并在获得预期成员时记录预期数量和最多 16 个未确认 PID。退出探测区分 `exact`、`dead`、`mismatch`、`unknown`、`threw` 和 `not_run`，并记录可用的身份捕获与探测次数。Ingress 相关诊断还可提供停机命令结果、探测超时和是否达到截止时间。`process_identity_probe` 记录归并为 `unknown` 前的 OS 或查询错误。

真实进程测试在停机异常路径输出进程角色、停机前的退出状态、PID、退出码或信号和捕获输出的最后 2048 个字符。与运行时日志的 `reporterPid` 对照，避免误用共享日志中的其他进程记录。结构化诊断的读取和脱敏另有测试；空日志或重试成功不能证明问题出在运行时或测试框架。诊断本身不改变停机截止时间、重试、清理顺序或退出证明的要求。

### 跨进程配置发布截止时间

开始排空（C）与 Worker 退出（E）的截止时间依赖共享内核单调时钟，而不是 Bun 进程相对的 `process.hrtime.bigint()`。Linux 使用 `CLOCK_BOOTTIME`，macOS 使用 `CLOCK_MONOTONIC_RAW`；两者都把系统挂起时间计入窗口，同一次启动的进程共享时间起点，调节系统墙上时钟不会重开窗口。Windows 运行时代码使用 `QueryPerformanceCounter`。运行时在允许控制器或 Worker 加入前验证系统库绑定和时钟采样；不可用时拒绝加入。

截止时间标识的 `kernel-monotonic-v1:` 前缀绑定时钟域。跨进程解释截止时间前，必须同时匹配时钟域和系统启动身份；匹配失败时保留 Worker 所有权，不推定进程已退出，也不重开截止窗口。配置发布及退役机理见[运行架构](../architecture/runtime.md)。

## 贡献约定

- 使用 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/)，让 PR 聚焦于同一目的，方便增量评审。
- 行为变更时核对已有覆盖，为明确的回归风险新增或更新测试；配置或操作行为变化时同步更新相关文档。提交 PR 前建议运行 `bun run test`。
- 管理界面和插件 UI 遵循[组件归属与样式隔离规范](../../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md#347-mandatory-component-ownership-and-style-isolation)。重复的 DOM 结构提取为共享组件，组件 CSS 限定在自身作用域。不得临时添加全局样式；确有例外时明确记录原因和适用范围，提交评审并在浏览器中验证。
