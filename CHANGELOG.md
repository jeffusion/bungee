# [6.37.0](https://github.com/jeffusion/bungee/compare/v6.36.4...v6.37.0) (2026-12-27)


### Bug Fixes

* **core:** fix rate-limit stripping, WS history dispatch, and error redaction ([71ec9fc](https://github.com/jeffusion/bungee/commit/71ec9fc51466fe6003efd7f72bdf4fed2ffad559))
* **core:** preserve hosted WS pre-strip rate-limit context across dispatch ([a2bfe71](https://github.com/jeffusion/bungee/commit/a2bfe71c9b2be3457b6be6935072b087fff80b30))
* **core:** 修复原生 Responses WebSocket 上游失效传播与 Hook 错误日志 ([f757e28](https://github.com/jeffusion/bungee/commit/f757e28915642ecb3630545973a24348c52933c7))
* **core:** 关闭派发前上游失效竞态并保护 Hook 异常透传 ([54acc1e](https://github.com/jeffusion/bungee/commit/54acc1e099a71769b93f16a4d24e98285d1ceac4))
* **core:** 透传 WebSocket 请求日志主记录补齐路由与上游元数据 ([21ccc0b](https://github.com/jeffusion/bungee/commit/21ccc0b8fe467893e651f871b22f4efec5527396))
* **token-metering:** 优化透传 WebSocket 计量并保留出站请求模型 ([482accf](https://github.com/jeffusion/bungee/commit/482accf33c50bba563b477d89c504c26a265f5bd))
* **token-stats:** 无完整 token 用量的失败记录不提示配置价格 ([1fb2fa5](https://github.com/jeffusion/bungee/commit/1fb2fa5e3b4eab23aef69fd6776fd9963bf4baaa))


### Features

* **access:** enforce route-specific credentials and expose policy controls ([9e4f487](https://github.com/jeffusion/bungee/commit/9e4f48730dee778188c320131c6254991093b33c))
* **agy-router:** 支持内置模型图标、自动匹配与自定义覆盖 ([95465d0](https://github.com/jeffusion/bungee/commit/95465d08d68b28cf9cd89f4c24c163a9b2f9f2ab))
* **token-stats,core,token-metering:** 统一价格引用规则并完善自定义提供商与路由归因 ([e5d77aa](https://github.com/jeffusion/bungee/commit/e5d77aab01a3b1e36743c985e2dc67b605e98dd5))
* **token-stats,models-dev,core:** 重构 Token 定价与统计，支持自定义与目录提供商规则及按 Key 统计 ([13d5ef4](https://github.com/jeffusion/bungee/commit/13d5ef494ba05ae915e104deb924ec692cb611b8))
* **ui:** provide a shared empty state and design examples ([d9bd4fe](https://github.com/jeffusion/bungee/commit/d9bd4fe111fb2d6a98769a58101548fbaa2d04a8))
* **ui:** 重构路由条件表达式编辑器并支持插件条件选择器 ([dcf4039](https://github.com/jeffusion/bungee/commit/dcf403907ed8dc367cf46cc38e7a276b2ec2d41d))

## [6.36.4](https://github.com/jeffusion/bungee/compare/v6.36.3...v6.36.4) (2026-12-24)


### Bug Fixes

* **core:** 串行化观测 Worker 关闭顺序并复用主观测数据库连接 ([91dc560](https://github.com/jeffusion/bungee/commit/91dc5603371801023037286f8288d14fad95e168))

## [6.36.3](https://github.com/jeffusion/bungee/compare/v6.36.2...v6.36.3) (2026-12-23)


### Bug Fixes

* **core,request-logs,chatgpt-oauth:** 修正 WebSocket 中断归因、握手拒绝记录与关闭结算 ([f55b286](https://github.com/jeffusion/bungee/commit/f55b28617ce12c49abf7f37876ee26af25612904))

## [6.36.2](https://github.com/jeffusion/bungee/compare/v6.36.1...v6.36.2) (2026-12-21)


### Bug Fixes

* **core:** 升级配置库时移除 llm-tps 的历史路由绑定 ([28e2037](https://github.com/jeffusion/bungee/commit/28e2037962737e1d23f34bfb506fbeb2ca7a24b4))
* **core:** 排空确认丢失且控制端口关闭后在原预算内核验退出证明 ([de3f32c](https://github.com/jeffusion/bungee/commit/de3f32c03c4e1ff88d72e14213434006cc32f747))
* **core:** 核验排空退出证明返回时的单调截止时间 ([d724033](https://github.com/jeffusion/bungee/commit/d724033500feab673b96c2ec95a56e044a58faa7))
* **test:** 按业务回调和请求身份验证插件状态 SQL 探针 ([cc2e967](https://github.com/jeffusion/bungee/commit/cc2e967558a87b0d9be868f416c582b1c0aef797))

## [6.36.1](https://github.com/jeffusion/bungee/compare/v6.36.0...v6.36.1) (2026-12-20)


### Bug Fixes

* **ui:** 修复 BCheckbox 变更事件名以恢复 onchange 回调 ([5027c6f](https://github.com/jeffusion/bungee/commit/5027c6fa29065dd472621d21846008135babf0e1))

# [6.36.0](https://github.com/jeffusion/bungee/compare/v6.35.0...v6.36.0) (2026-12-20)


### Features

* **llm-tps,token-metering:** 改为全局统计、按单一维度分组并新增路由速度卡片 ([748d9c3](https://github.com/jeffusion/bungee/commit/748d9c3e0ca95c4a868e82288f74945dbf40b7c6))

# [6.35.0](https://github.com/jeffusion/bungee/compare/v6.34.0...v6.35.0) (2026-12-19)


### Features

* **ui:** 优化流量拓扑连线规划算法并固定三列自然排序 ([3d47020](https://github.com/jeffusion/bungee/commit/3d470203863fd24b8dbc47f824f001f312ca7ae7))

# [6.34.0](https://github.com/jeffusion/bungee/compare/v6.33.1...v6.34.0) (2026-12-19)


### Bug Fixes

* **core:** 限定配置升级未完成操作检查至当前运行纪元 ([7ac7491](https://github.com/jeffusion/bungee/commit/7ac74915edffc59ff0139fa908b664bb96b70e72))
* **ui:** 统一剪贴板复制实现以适配非安全上下文与弹窗焦点陷阱 ([bf027cc](https://github.com/jeffusion/bungee/commit/bf027cc847c6386742e8f82148211705faa66e08))


### Features

* **redaction,ui:** 完善脱敏规则中心、插件绑定交互与配置页编辑体验 ([57ddce2](https://github.com/jeffusion/bungee/commit/57ddce29b91537687c0215b8999814bb4624de38))
* **redaction:** 统一正文脱敏规则、绑定与日志证据 ([7711f02](https://github.com/jeffusion/bungee/commit/7711f02f15da0d7204d372c14ce358a166db78b6))
* **ui:** 新增顶部键帽栏与左侧图标轨双导航切换并优化壳层布局 ([94489b0](https://github.com/jeffusion/bungee/commit/94489b06c35b00e4cf0ebe1824e5a0c0d8d7ce0a))

## [6.33.1](https://github.com/jeffusion/bungee/compare/v6.33.0...v6.33.1) (2026-12-16)


### Bug Fixes

* **core:** 恢复中断的配置发布并限制数据面自愈次数 ([758b778](https://github.com/jeffusion/bungee/commit/758b778917b669ce4983241c0e2c693abbe39fe1))

# [6.33.0](https://github.com/jeffusion/bungee/compare/v6.32.1...v6.33.0) (2026-12-16)


### Features

* **core,ui:** 新增边级流量观测与交互式拓扑 ([bf442d9](https://github.com/jeffusion/bungee/commit/bf442d9d75e49e58f8c2cfcf2dab5b3fddd8e307))

## [6.32.1](https://github.com/jeffusion/bungee/compare/v6.32.0...v6.32.1) (2026-12-12)


### Bug Fixes

* **core:** 守护模式启动失败时清理退出并消除规范测试端口碰撞 ([e2971c4](https://github.com/jeffusion/bungee/commit/e2971c4bee89fa8e7125fad414e33f497dcdb82c))

# [6.32.0](https://github.com/jeffusion/bungee/compare/v6.31.0...v6.32.0) (2026-12-12)


### Bug Fixes

* **core,request-logs:** 透传持久 WS 创建前上游错误帧并保持连接级历史在存活期内有效 ([d477d80](https://github.com/jeffusion/bungee/commit/d477d80d15d8f6f00ffdf1e839aa683be3683e67))
* **core:** 修复 WS 未终态中断归约误报并记录不支持事件类型诊断 ([5b6e8db](https://github.com/jeffusion/bungee/commit/5b6e8dbe8dc9c473ee9e2c71c8cf8500d80dd60b))
* **core:** 修复请求日志 WebSocket 客户端关闭归约与 HTTP 观察收尾误判 ([b47a90f](https://github.com/jeffusion/bungee/commit/b47a90fb873ee948d64f499f6780fb8df39489e1))
* **core:** 放宽托管 WS 日志准入与观察超时并修正拒绝归约语义 ([e1cf655](https://github.com/jeffusion/bungee/commit/e1cf65501027ba30c290b5949e66e4356b7509bc))


### Features

* **core:** 支持 Codex Responses WebSocket 的 response.interrupt 控制帧 ([1c32404](https://github.com/jeffusion/bungee/commit/1c32404b0893c1798f734577d8df8dded8104df4))

# [6.31.0](https://github.com/jeffusion/bungee/compare/v6.30.0...v6.31.0) (2026-12-10)


### Bug Fixes

* **ui,core:** 移除前端 sessionStorage 保存锁定并为路由复制补充 expected_revision 乐观锁 ([e55936e](https://github.com/jeffusion/bungee/commit/e55936e5ac4dbb7b1c149a451010f99ad0eaf47f))


### Features

* **core:** 重构配置发布与原地热切换并引入插件 configUpdate 契约 ([7f8a582](https://github.com/jeffusion/bungee/commit/7f8a582fdfc047b8f3613d3fad5809e01af1e99d))

# [6.30.0](https://github.com/jeffusion/bungee/compare/v6.29.0...v6.30.0) (2026-12-09)


### Bug Fixes

* **request-body-redaction:** 完善脱敏插件设置页交互并重构全局统计展示 ([4244cea](https://github.com/jeffusion/bungee/commit/4244ceae482777ddac06f65b999a0ae4b34ce2d6))


### Features

* **ui:** 为 Button 组件新增 pending 状态与默认三点加载动效 ([49fa874](https://github.com/jeffusion/bungee/commit/49fa874b83f33ef045230961eab6c1a2df4defce))

# [6.29.0](https://github.com/jeffusion/bungee/compare/v6.28.0...v6.29.0) (2026-12-09)


### Features

* **cli:** 完善 Node.js CLI 契约、私有守护状态与跨平台发布配置 ([e73c2d9](https://github.com/jeffusion/bungee/commit/e73c2d9de6769338a833ec65fe767d0850f81634))

# [6.28.0](https://github.com/jeffusion/bungee/compare/v6.27.0...v6.28.0) (2026-12-09)


### Features

* **request-body-redaction:** 正则脱敏替换内容支持捕获组与完整匹配占位符 ([d717b22](https://github.com/jeffusion/bungee/commit/d717b224935220d2a9e56c458b51d8a75b1ad0db))

# [6.27.0](https://github.com/jeffusion/bungee/compare/v6.26.1...v6.27.0) (2026-12-09)


### Bug Fixes

* **core:** 解耦存储客户端 open 超时与业务请求超时 ([73fbad1](https://github.com/jeffusion/bungee/commit/73fbad1f2288075f34f76c84a508d90da26e60bb))
* **core:** 解耦观测存储客户端 open 超时与业务请求超时 ([b91172b](https://github.com/jeffusion/bungee/commit/b91172b93dd1383a9ffdd6c789fdd704037b9d7a))


### Features

* **ui:** 调整大模型网关与 API 网关默认仪表板布局模板 ([6ae299b](https://github.com/jeffusion/bungee/commit/6ae299b17698a625794548ec6afcdcb9fd9c5d02))

## [6.26.1](https://github.com/jeffusion/bungee/compare/v6.26.0...v6.26.1) (2026-12-09)


### Performance Improvements

* **docker:** 迁移生产镜像至 Alpine musl 并精简构建产物 ([fcad1b5](https://github.com/jeffusion/bungee/commit/fcad1b592fd72f6386d86afcc02b6f6e9694a35e))

# [6.26.0](https://github.com/jeffusion/bungee/compare/v6.25.0...v6.26.0) (2026-12-09)


### Features

* **core:** 仪表板统计接口新增按路由聚合上游尝试快照 ([fb7242b](https://github.com/jeffusion/bungee/commit/fb7242b24b60211fa2e5fec3801241b4adaa03ee))
* **ui:** 新增路由状态摘要与流量拓扑并接入仪表板和路由管理页 ([6919c67](https://github.com/jeffusion/bungee/commit/6919c67875aea2ee53b79b9901b232c340171673))
* **ui:** 统一路由与服务插件绑定管理并迁移紧凑按钮 ([a2b29c9](https://github.com/jeffusion/bungee/commit/a2b29c99215efcf011f4f8d5213e35b6b4fac880))

# [6.25.0](https://github.com/jeffusion/bungee/compare/v6.24.0...v6.25.0) (2026-12-08)


### Features

* **token-metering:** 支持 Gemini v1internal 封装协议统计与测速 ([25aea17](https://github.com/jeffusion/bungee/commit/25aea1715bbcc22b30836736e820ae5b60d5002b))

# [6.24.0](https://github.com/jeffusion/bungee/compare/v6.23.0...v6.24.0) (2026-12-07)


### Features

* **plugins:** 移除四个内置插件并清理相关测试与文档 ([f996f25](https://github.com/jeffusion/bungee/commit/f996f25fd075aea1ee0912c6148dde0b9fc6b4d4))

# [6.23.0](https://github.com/jeffusion/bungee/compare/v6.22.0...v6.23.0) (2026-12-07)


### Bug Fixes

* **agy-router:** 完善模型配置与流式协议转换 ([ead7c3b](https://github.com/jeffusion/bungee/commit/ead7c3baa2a427bc1bdc9a8b3647c200542f11c8))
* **core:** 移除 macOS 日志启动子进程并支持取消 ([48c8c89](https://github.com/jeffusion/bungee/commit/48c8c89fb79a3139140077a77d44212168c8d679))
* **gateway:** 保留仅选择目标时的请求体 ([e6ffd06](https://github.com/jeffusion/bungee/commit/e6ffd06751d430adf2ee34efbfd8112e8579c3e7))
* **request-logs:** 确认省略索引的 Gemini 单候选终态 ([0bd7583](https://github.com/jeffusion/bungee/commit/0bd7583eb1c525be61fdd20fbea95366bd148e0c))
* **test:** 为 ingress 监督 HTTP 单测默认使用受控时钟 ([7b59070](https://github.com/jeffusion/bungee/commit/7b5907098c340801eff5d3354b17fe4bd0874145))


### Features

* **agy-router:** 添加 Antigravity 模型路由插件 ([350d1f1](https://github.com/jeffusion/bungee/commit/350d1f15413b3281a40189d1045221264f19413d))
* **agy-router:** 迁移至独立设置页并在路由页提供概览直达 ([d4dc4ae](https://github.com/jeffusion/bungee/commit/d4dc4ae5090bd54b7b33f7dbe7388e78b780017d))

# [6.22.0](https://github.com/jeffusion/bungee/compare/v6.21.0...v6.22.0) (2026-12-06)


### Features

* **dashboard:** 调整成功率统计口径排除进行中与取消并单列取消数 ([bf13818](https://github.com/jeffusion/bungee/commit/bf13818328fda82a2f9d2a0db5de2793aad184d5))

# [6.21.0](https://github.com/jeffusion/bungee/compare/v6.20.0...v6.21.0) (2026-12-06)


### Features

* **request-body-redaction:** 优化脱敏配置页交互、简化路由状态并补充规则测试 ([0b218a6](https://github.com/jeffusion/bungee/commit/0b218a631fe6e13ba1aa8591cc560b87cc8a04a4))
* **ui:** 升级全局 SegmentedControl 为凹槽金属键帽与 LED 指示灯样式 ([4161792](https://github.com/jeffusion/bungee/commit/4161792c6d668811381eadfb0370bd3f4745ede0))

# [6.20.0](https://github.com/jeffusion/bungee/compare/v6.19.5...v6.20.0) (2026-12-06)


### Features

* **logs:** 优化请求详情时间线展示并修复共享弹窗关闭按钮居中 ([fdc68e0](https://github.com/jeffusion/bungee/commit/fdc68e064ffa2a0153e8fb0efb0aec4e4e85e3c9))

## [6.19.5](https://github.com/jeffusion/bungee/compare/v6.19.4...v6.19.5) (2026-12-06)


### Bug Fixes

* **release:** 防止上游 full-tests 跳过导致下游分发任务被传递跳过 ([c40753f](https://github.com/jeffusion/bungee/commit/c40753f005b05950387ad4eacabb0e3f8a91291d))

## [6.19.4](https://github.com/jeffusion/bungee/compare/v6.19.3...v6.19.4) (2026-12-06)


### Bug Fixes

* **release:** 解耦容器构建与测试卫生检查并重构 CI 发布流水线 ([28683b6](https://github.com/jeffusion/bungee/commit/28683b610e01279869ffb324b0f85aaaa118f9ec))

## [6.19.3](https://github.com/jeffusion/bungee/compare/v6.19.2...v6.19.3) (2026-12-05)


### Bug Fixes

* **test:** 封存 plugin-state 模板库以兼容 macOS SQLite WAL ([61d7d78](https://github.com/jeffusion/bungee/commit/61d7d78f79acddc6425e8335209146f557e5a2e2))
* **test:** 用 VACUUM INTO 封存 plugin-state 模板避免 macOS 残留 shm ([cf746db](https://github.com/jeffusion/bungee/commit/cf746db79cc15a2c05c38cf31229cef960a052f3))
* **test:** 避免 Worker 目录轮询与 64 并发 RPC 用例争抢链路槽位 ([36e7d4f](https://github.com/jeffusion/bungee/commit/36e7d4f8177c7a433bee44d802c491214211cf80))

## [6.19.2](https://github.com/jeffusion/bungee/compare/v6.19.1...v6.19.2) (2026-12-05)


### Bug Fixes

* **core:** 修复配置存储超时恢复死锁与观测 Worker 自愈 ([6c15035](https://github.com/jeffusion/bungee/commit/6c15035b8fb82d6c53011bca84370f7d68b9ccab))

## [6.19.1](https://github.com/jeffusion/bungee/compare/v6.19.0...v6.19.1) (2026-12-05)


### Bug Fixes

* **core:** 隔离日志清理并保护观测 Worker ([c3f1ffa](https://github.com/jeffusion/bungee/commit/c3f1ffa359d2bdc302f7f15aca7d63d09f135562))

# [6.19.0](https://github.com/jeffusion/bungee/compare/v6.18.0...v6.19.0) (2026-12-02)


### Bug Fixes

* **test:** 修复集成测试 macOS 竞态并发问题并清理冗余用例 ([94792fd](https://github.com/jeffusion/bungee/commit/94792fd8a6efe65953429560941a2bafc980f621))


### Features

* **ui:** 优化自动更新顶栏铭牌布局与系统更新弹窗 ([6b20de8](https://github.com/jeffusion/bungee/commit/6b20de836e99fb5dad09a6fc2d1e4652f79b3035))

# [6.18.0](https://github.com/jeffusion/bungee/compare/v6.17.0...v6.18.0) (2026-11-30)


### Features

* **plugins:** 新增请求脱敏插件 ([a63f9e9](https://github.com/jeffusion/bungee/commit/a63f9e954607989bba0da9d07e68226a87de3fd4))

# [6.17.0](https://github.com/jeffusion/bungee/compare/v6.16.2...v6.17.0) (2026-11-29)


### Bug Fixes

* **cli:** 强停前复核进程身份 ([fb2d58b](https://github.com/jeffusion/bungee/commit/fb2d58b7e8e7765886168c2738d90aab5dc677db))
* **request-logs:** 修复日志隐私、结算和查询并恢复主请求详情 ([f4cd883](https://github.com/jeffusion/bungee/commit/f4cd8834e3e5e6e5d02e10aee6723821c6448c8d))
* **request-logs:** 导出历史诊断时移除 URL 查询串 ([d1df3ab](https://github.com/jeffusion/bungee/commit/d1df3ab6534c822ddb2a8ae16509495549659cc1))
* **token-stats:** 以同机单调时钟计算跨进程写入期限 ([0554148](https://github.com/jeffusion/bungee/commit/0554148e890710ae62a8299ba4f304fa201fb8c6))
* **token-stats:** 保留计量失败阶段和存储错误编号 ([6c3e7ff](https://github.com/jeffusion/bungee/commit/6c3e7ff26fce254d3593f721d19fcb266a8659c8))
* **token-stats:** 在观察 RPC 的剩余时限内完成计量写入 ([162a47d](https://github.com/jeffusion/bungee/commit/162a47dfa59aca3517adf7a0e91767262a914cdf))
* **token-stats:** 有界重试统计写入争用 ([e39baaa](https://github.com/jeffusion/bungee/commit/e39baaaa4bba6414c361f803937359a18267641d))
* **ui:** 处理空响应并保留 HTTP 错误状态 ([c6fd442](https://github.com/jeffusion/bungee/commit/c6fd442be2f17e89e0119faef4c47f8c1e06f11f))
* **ui:** 放大弹窗关闭按钮 ([395e827](https://github.com/jeffusion/bungee/commit/395e8270c1ccc8dff94eb4fc60215fded8049721))


### Features

* **request-logs:** 重构请求日志事实、正文和查询 ([cf58d2c](https://github.com/jeffusion/bungee/commit/cf58d2c78f2c26b3924572185f7c0a6fed22910a))

## [6.16.2](https://github.com/jeffusion/bungee/compare/v6.16.1...v6.16.2) (2026-11-27)


### Bug Fixes

* **token-stats:** 查询时估算缺失费用 ([0e16848](https://github.com/jeffusion/bungee/commit/0e1684847971ec52babdea1c495698676c1dfb91))

## [6.16.1](https://github.com/jeffusion/bungee/compare/v6.16.0...v6.16.1) (2026-11-19)


### Bug Fixes

* **core:** 避免退役控制应答等待描述文件落盘 ([ec4002c](https://github.com/jeffusion/bungee/commit/ec4002c29b1d0ca7c64a232a3f351ea8cbd5c042))

# [6.16.0](https://github.com/jeffusion/bungee/compare/v6.15.1...v6.16.0) (2026-11-14)


### Bug Fixes

* **core:** 停止取消后的 worker 恢复重复入队 ([1228706](https://github.com/jeffusion/bungee/commit/122870653a889e027018be4c1ecd4ce2a04180ac))
* **gateway:** 补充 Codex WebSocket 生成失败的脱敏诊断 ([96695a3](https://github.com/jeffusion/bungee/commit/96695a3098f408698220d165d6aeaedeec68f295))


### Features

* **codex-router:** 支持 Chat 有损续聊与历史协议兼容 ([a135e55](https://github.com/jeffusion/bungee/commit/a135e553e5d98a88d3e82b75092b7e603fc97df5))

## [6.15.1](https://github.com/jeffusion/bungee/compare/v6.15.0...v6.15.1) (2026-11-11)


### Bug Fixes

* **llms:** 修复 Codex 跨协议续聊和页面快照转换 ([ef6a4f1](https://github.com/jeffusion/bungee/commit/ef6a4f10d0543d85810e0a8b884876fcef1b54bc))

# [6.15.0](https://github.com/jeffusion/bungee/compare/v6.14.1...v6.15.0) (2026-11-11)


### Bug Fixes

* **config:** 先验证候选配置再保存并切换流量 ([ef36e19](https://github.com/jeffusion/bungee/commit/ef36e19139a201ca65902f3ff8ff5d437d0fc842))
* **config:** 回收主进程中断后尚未就绪的候选 worker ([dd4fe7c](https://github.com/jeffusion/bungee/commit/dd4fe7ce60aa5f88184e6c92ce73e5d5a8a3b450))
* **llms:** 将 Codex 页面快照映射到 Gemini 用户上下文 ([d36b90d](https://github.com/jeffusion/bungee/commit/d36b90d463f22083e39fb86fa7a81532d7779c82))


### Features

* **codex-router:** 支持按模型绑定设置工具白名单 ([6a1cb31](https://github.com/jeffusion/bungee/commit/6a1cb3141df04972bcfa30f5179042e241c6f715))

## [6.14.1](https://github.com/jeffusion/bungee/compare/v6.14.0...v6.14.1) (2026-11-10)


### Bug Fixes

* **codex-router:** 尊重目标链路的请求改写 ([14cbc5a](https://github.com/jeffusion/bungee/commit/14cbc5a269fe104a776fece153f1bd36ff1c21bd))
* **test:** 等待 RPC 命令恢复并精简重复的网关用例 ([2f6c13f](https://github.com/jeffusion/bungee/commit/2f6c13f51c92e12e8337d8d99d2c5c9770fc1efd))

# [6.14.0](https://github.com/jeffusion/bungee/compare/v6.13.1...v6.14.0) (2026-11-10)


### Bug Fixes

* **test:** 消除网关进程与日志库的测试竞争 ([2a2e66b](https://github.com/jeffusion/bungee/commit/2a2e66b6eb1602ff8f07a118347ee5a103b69313))


### Features

* **core:** 支持按点号路径移除请求体字段 ([ea62562](https://github.com/jeffusion/bungee/commit/ea625623a771ac552510f55144800e26c0cedeb3))

## [6.13.1](https://github.com/jeffusion/bungee/compare/v6.13.0...v6.13.1) (2026-11-09)


### Bug Fixes

* **runtime:** 解耦控制生命周期并修复 worker 恢复 ([89043ed](https://github.com/jeffusion/bungee/commit/89043edcdf6f5ecbb64c8a9c8aecd78df1054499))
* **test:** 受控触发配置存储读取超时 ([356d0e6](https://github.com/jeffusion/bungee/commit/356d0e648d6fe8d10af7e10c48d0e9cf86439d0c))

# [6.13.0](https://github.com/jeffusion/bungee/compare/v6.12.0...v6.13.0) (2026-11-08)


### Bug Fixes

* **ci:** 修复请求日志回归和异步竞态 ([a047817](https://github.com/jeffusion/bungee/commit/a0478174ea7bc1610ae8b29a080df67b2c70cfad))
* **ci:** 等待配置查询完成并记录双 Worker 读流进度 ([c2dcbc0](https://github.com/jeffusion/bungee/commit/c2dcbc0c09f7d08b96d353cbecbc4f4f09615d5c))
* **ci:** 隔离存储故障测试中的系统启动探测 ([a3a81bd](https://github.com/jeffusion/bungee/commit/a3a81bd5ef96fcffbe0bfedf0d82ec7cef4b2588))


### Features

* **logs:** 将请求日志迁移到可扩展插件 ([0cdb76f](https://github.com/jeffusion/bungee/commit/0cdb76fe8f1aa711d64fc3eca52730914d603945))

# [6.12.0](https://github.com/jeffusion/bungee/compare/v6.11.3...v6.12.0) (2026-11-05)


### Bug Fixes

* **tests:** 修复 macOS 网关进程归属盘点 ([eed07ad](https://github.com/jeffusion/bungee/commit/eed07ad38268e358cc68c3e0e75d5c403912ceeb))
* **types:** 使用单调时钟记录 ACL 超时耗时 ([3999520](https://github.com/jeffusion/bungee/commit/399952018013625287cb9c67c85a07f36198f1a0))


### Features

* **config:** 解耦配置保存与后台发布 ([deedeb9](https://github.com/jeffusion/bungee/commit/deedeb94c8b0cad3678e23bef174a279e5557485))

## [6.11.3](https://github.com/jeffusion/bungee/compare/v6.11.2...v6.11.3) (2026-11-01)


### Bug Fixes

* **protocol:** preserve tool history and provider response semantics ([8c2dcb3](https://github.com/jeffusion/bungee/commit/8c2dcb38fdb747819b3a52068ecc71bd5df30380))
* **ui:** close navigation before initial focus completes ([24b96fb](https://github.com/jeffusion/bungee/commit/24b96fb5182b9cbba4abd8a3cd8b18ee5f0cb1d7))

## [6.11.2](https://github.com/jeffusion/bungee/compare/v6.11.1...v6.11.2) (2026-11-01)


### Bug Fixes

* correct settings publication feedback and channel read credit ([de850f8](https://github.com/jeffusion/bungee/commit/de850f8b65d5a58c08c90e141e9878954579ea5d))

## [6.11.1](https://github.com/jeffusion/bungee/compare/v6.11.0...v6.11.1) (2026-11-01)


### Bug Fixes

* **websocket:** make message size configurable ([ce033d9](https://github.com/jeffusion/bungee/commit/ce033d900d323c327326b613a77241d3177fa229))

# [6.11.0](https://github.com/jeffusion/bungee/compare/v6.10.1...v6.11.0) (2026-10-31)


### Features

* **ui:** unify bar charts and categorical colors ([ebcaed5](https://github.com/jeffusion/bungee/commit/ebcaed5c101ce6762fad8890103e003f4f1becf6))

## [6.10.1](https://github.com/jeffusion/bungee/compare/v6.10.0...v6.10.1) (2026-10-31)


### Bug Fixes

* **llms:** project tool images into Chat Completions messages ([1d3c17a](https://github.com/jeffusion/bungee/commit/1d3c17a0ed766d5a827c04f0481e204532ef85a7))

# [6.10.0](https://github.com/jeffusion/bungee/compare/v6.9.0...v6.10.0) (2026-10-31)


### Bug Fixes

* **ui:** keep update check failures quiet and readable ([9b9f2c0](https://github.com/jeffusion/bungee/commit/9b9f2c0e1d20ee22322ffc59c20f17f02f23ddcf))


### Features

* **chatgpt-oauth:** add account page and configurable reset strategies ([b59ebd7](https://github.com/jeffusion/bungee/commit/b59ebd7cd2c568c3d7bdb4adddd460d7b5c13d95))

# [6.9.0](https://github.com/jeffusion/bungee/compare/v6.8.2...v6.9.0) (2026-10-29)


### Features

* **websocket:** configure connection limits and expose request transport ([2e5feac](https://github.com/jeffusion/bungee/commit/2e5feac155867926dcd6e56d2cf6c76a60b9b56c))

## [6.8.2](https://github.com/jeffusion/bungee/compare/v6.8.1...v6.8.2) (2026-10-28)


### Bug Fixes

* **llms:** support Responses images and encrypted output preferences ([da88ea4](https://github.com/jeffusion/bungee/commit/da88ea458c1e06e3325a2fd3ee548b32b8007e65))

## [6.8.1](https://github.com/jeffusion/bungee/compare/v6.8.0...v6.8.1) (2026-10-28)


### Bug Fixes

* **test:** prepare storage before short progress probes ([26ca53d](https://github.com/jeffusion/bungee/commit/26ca53da3abb434a0786b1e7bd1b9622d202f1d3))
* **ui:** unify brand and version hover background ([0cf505a](https://github.com/jeffusion/bungee/commit/0cf505a6dfc08f861bf10dffff585b3972ea487f))

# [6.8.0](https://github.com/jeffusion/bungee/compare/v6.7.3...v6.8.0) (2026-10-27)


### Bug Fixes

* **ui:** refine system update entry and idle refresh behavior ([a73a3b3](https://github.com/jeffusion/bungee/commit/a73a3b3eb228f5c6d337eec16da4866fd0ebcc85))


### Features

* **llms:** support Responses to Gemini conversion ([bdb0136](https://github.com/jeffusion/bungee/commit/bdb0136d55b7442fa07859e15baf09662aedf23b))

## [6.7.3](https://github.com/jeffusion/bungee/compare/v6.7.2...v6.7.3) (2026-10-27)


### Bug Fixes

* **routes:** 使用独立接口复制路由并重建嵌套身份 ([dc4075e](https://github.com/jeffusion/bungee/commit/dc4075ec614d5de1118acdffccb862af91955bbb))

## [6.7.2](https://github.com/jeffusion/bungee/compare/v6.7.1...v6.7.2) (2026-10-27)


### Bug Fixes

* **ui:** refine navigation and update interactions ([8b3875d](https://github.com/jeffusion/bungee/commit/8b3875dc9616d7f2489167f9286a631a793e30af))

## [6.7.1](https://github.com/jeffusion/bungee/compare/v6.7.0...v6.7.1) (2026-10-27)


### Bug Fixes

* **release:** recover completed asset uploads after API errors ([36da553](https://github.com/jeffusion/bungee/commit/36da553aae528b141323af4cd20c8daf7b0b6052))

# [6.7.0](https://github.com/jeffusion/bungee/compare/v6.6.0...v6.7.0) (2026-10-26)


### Features

* **updates:** add user-triggered runtime upgrades ([6fb6a3a](https://github.com/jeffusion/bungee/commit/6fb6a3adb0332323d774af01880a25882bcf283d))

# [6.6.0](https://github.com/jeffusion/bungee/compare/v6.5.1...v6.6.0) (2026-10-25)


### Features

* **gateway:** support mixed route targets and unify management UI ([d9e55a1](https://github.com/jeffusion/bungee/commit/d9e55a1d56bc7c2f50873a6e5ba31125214ddae5))

## [6.5.1](https://github.com/jeffusion/bungee/compare/v6.5.0...v6.5.1) (2026-10-25)


### Bug Fixes

* **llm:** derive reasoning capabilities and preserve compatible streams ([24d71bf](https://github.com/jeffusion/bungee/commit/24d71bfe1e1b68acbf92d298411ad0e8ca15ece1))

# [6.5.0](https://github.com/jeffusion/bungee/compare/v6.4.1...v6.5.0) (2026-10-24)


### Features

* **gateway:** support nested service references and multi-service routes ([31af504](https://github.com/jeffusion/bungee/commit/31af5049210f345c9627eccc7669226d72833e13))

## [6.4.1](https://github.com/jeffusion/bungee/compare/v6.4.0...v6.4.1) (2026-10-23)


### Bug Fixes

* **chatgpt-oauth:** release explicit unused reset fence ([9f73a10](https://github.com/jeffusion/bungee/commit/9f73a101657ede761b56d2f9559c7bd4b67f46d6))

# [6.4.0](https://github.com/jeffusion/bungee/compare/v6.3.1...v6.4.0) (2026-10-23)


### Features

* **menus:** 按职责分组预置导航菜单 ([7393bfc](https://github.com/jeffusion/bungee/commit/7393bfccc15dd9d39614937c11553ccf2d91cafe))

## [6.3.1](https://github.com/jeffusion/bungee/compare/v6.3.0...v6.3.1) (2026-10-22)


### Bug Fixes

* **dashboard:** correct TPS upstream grouping and fluid desktop layouts ([bbee34f](https://github.com/jeffusion/bungee/commit/bbee34f7c1492c7c3ad9a5860a5575c9cfe20818))
* **test:** run repository control artifact checks as integration tests ([4c71a57](https://github.com/jeffusion/bungee/commit/4c71a570c4d67c63d33baa5acdd60ef86f150363))

# [6.3.0](https://github.com/jeffusion/bungee/compare/v6.2.1...v6.3.0) (2026-10-22)


### Features

* **llm-tps:** add model rankings and refine dashboard navigation ([e8cff90](https://github.com/jeffusion/bungee/commit/e8cff909a4fa534e34a5a42e1afea11bce234c8f))

## [6.2.1](https://github.com/jeffusion/bungee/compare/v6.2.0...v6.2.1) (2026-10-22)


### Bug Fixes

* **ci:** pin Linux regression jobs to Ubuntu 24.04 ([c67c35d](https://github.com/jeffusion/bungee/commit/c67c35da34928e1f73aa9264d610f0de4abbe6bc))
* **codex-router:** accept native relay completion events ([aa68439](https://github.com/jeffusion/bungee/commit/aa684391e73472e396320e2d8be022244fdf1d9d))

# [6.2.0](https://github.com/jeffusion/bungee/compare/v6.1.1...v6.2.0) (2026-10-21)


### Features

* **llm-tps:** add route-scoped generation speed statistics ([e47d0e5](https://github.com/jeffusion/bungee/commit/e47d0e510d4631dbd1bf8131f1711dc6eb075307))

## [6.1.1](https://github.com/jeffusion/bungee/compare/v6.1.0...v6.1.1) (2026-10-20)


### Bug Fixes

* **auth:** finish activation before background publication converges ([d26c41e](https://github.com/jeffusion/bungee/commit/d26c41e58b45fb82a7fb7713939d885283dbf387))
* **ui:** refresh background publication after plugin activation ([94292ac](https://github.com/jeffusion/bungee/commit/94292ace995566f7f5e50c33bd829b5d2db1b603))

# [6.1.0](https://github.com/jeffusion/bungee/compare/v6.0.4...v6.1.0) (2026-10-20)


### Features

* **auth:** initialize administrators online and add recovery actions ([064cf2f](https://github.com/jeffusion/bungee/commit/064cf2f2badfeaf482298b410f78f16689fd1d57))

## [6.0.4](https://github.com/jeffusion/bungee/compare/v6.0.3...v6.0.4) (2026-10-20)


### Bug Fixes

* **auth:** distinguish provider initialization before activation ([06a85ad](https://github.com/jeffusion/bungee/commit/06a85adeed17b927e247ca0e1069da20ad40cafb))

## [6.0.3](https://github.com/jeffusion/bungee/compare/v6.0.2...v6.0.3) (2026-10-20)


### Bug Fixes

* **core:** register stopped-process signals before initialization ([c5405f6](https://github.com/jeffusion/bungee/commit/c5405f6013b3132a5f0c38c207e3a19d0fd455a9))

## [6.0.2](https://github.com/jeffusion/bungee/compare/v6.0.1...v6.0.2) (2026-10-19)


### Bug Fixes

* **core:** remove unavailable plugin records before startup ([5d5b967](https://github.com/jeffusion/bungee/commit/5d5b9672ed6d5a66913b28d404c02a91bf370d2f))

## [6.0.1](https://github.com/jeffusion/bungee/compare/v6.0.0...v6.0.1) (2026-10-19)


### Bug Fixes

* **plugins:** align host engine ranges with Bungee 6 ([0f41097](https://github.com/jeffusion/bungee/commit/0f410978f96d8d4526b5ce8ac6491e4c36d3f146))

# [6.0.0](https://github.com/jeffusion/bungee/compare/v5.26.0...v6.0.0) (2026-10-19)


* feat(auth)!: replace local accounts with multi-user authentication ([de767b4](https://github.com/jeffusion/bungee/commit/de767b472b15e833a7554126f6cb0cdcd2dc2acb))


### BREAKING CHANGES

* user-auth replaces local-accounts. Previous accounts,
cookies, and authentication state are not migrated; deployments must back up
and initialize user-auth explicitly. Stale plugin activations fail closed.

# [5.26.0](https://github.com/jeffusion/bungee/compare/v5.25.0...v5.26.0) (2026-10-19)


### Bug Fixes

* **ci:** restore offline icon resources for regression tests ([6549966](https://github.com/jeffusion/bungee/commit/6549966947fa369101004e5dc2730c2bbbb6f57f))
* **menus:** keep move submenus inside the viewport ([732f458](https://github.com/jeffusion/bungee/commit/732f458de7dc10ca1503b23ce23fb76536c525b6))


### Features

* **menus:** unify navigation and offline icon management ([575faa6](https://github.com/jeffusion/bungee/commit/575faa68719b4e4ff37796cffbe97252e38b6f67))

# [5.25.0](https://github.com/jeffusion/bungee/compare/v5.24.3...v5.25.0) (2026-10-16)


### Features

* **cli:** initialize and persist plugin secrets keys ([eca6038](https://github.com/jeffusion/bungee/commit/eca603889ee23bfe4a3d314c7af0a7ab529e572e))

## [5.24.3](https://github.com/jeffusion/bungee/compare/v5.24.2...v5.24.3) (2026-10-16)


### Bug Fixes

* **ci:** generate proof after skipped test jobs ([f644f4b](https://github.com/jeffusion/bungee/commit/f644f4b9937902d6a93f89116467ee5928d0462f))

## [5.24.2](https://github.com/jeffusion/bungee/compare/v5.24.1...v5.24.2) (2026-10-15)


### Bug Fixes

* **codex-router:** cache large catalogs and match prerelease clients ([7fc842c](https://github.com/jeffusion/bungee/commit/7fc842c1382dbc3266a96e3fd18f483cfc9d4821))

## [5.24.1](https://github.com/jeffusion/bungee/compare/v5.24.0...v5.24.1) (2026-10-14)


### Bug Fixes

* **codex-router:** cache model snapshots with upstream etags ([e9c0814](https://github.com/jeffusion/bungee/commit/e9c081414d7bcc2bf49d1be8fea7f271efcf75d7))

# [5.24.0](https://github.com/jeffusion/bungee/compare/v5.23.3...v5.24.0) (2026-10-14)


### Bug Fixes

* **ci:** separate PR provenance from tested checkout ([d6c36dc](https://github.com/jeffusion/bungee/commit/d6c36dc5eb9c8bd188938e931d420d732d6a52cf))


### Features

* **chatgpt-oauth:** support standalone web search ([ecb5e5c](https://github.com/jeffusion/bungee/commit/ecb5e5c1fcc065fb712a4d3f370e4edd825d8639))

## [5.23.3](https://github.com/jeffusion/bungee/compare/v5.23.2...v5.23.3) (2026-10-13)


### Bug Fixes

* **cli:** size Unix marker queries for host-wide process lists ([dcda51d](https://github.com/jeffusion/bungee/commit/dcda51d424c613ebef7de02b6a89852d5574ae23))
* **runtime:** bound storage recovery and persist worker retirement proofs ([b86590b](https://github.com/jeffusion/bungee/commit/b86590b63845d0f3c3bf15ecadd6ac92ec070c9b))
* **supervision:** classify missing guards before filesystem probes ([10efe74](https://github.com/jeffusion/bungee/commit/10efe747c58dcb882f2433fa11f33f1f27507d89))

## [5.23.2](https://github.com/jeffusion/bungee/compare/v5.23.1...v5.23.2) (2026-10-12)


### Bug Fixes

* **model-mapping:** validate explicit catalog identities ([c0e3167](https://github.com/jeffusion/bungee/commit/c0e31675266541eeb46e21cc0887323780916126))

## [5.23.1](https://github.com/jeffusion/bungee/compare/v5.23.0...v5.23.1) (2026-10-12)


### Bug Fixes

* **codex-router:** stabilize catalog etags and response completion ([2e6e467](https://github.com/jeffusion/bungee/commit/2e6e467b5a468895885502267f1aada8c3205d91))
* **gateway:** resolve dispatch paths from target protocols ([3d71fd4](https://github.com/jeffusion/bungee/commit/3d71fd475ce5cdff6023fdb8cc4fd6e7b597e4ca))

# [5.23.0](https://github.com/jeffusion/bungee/compare/v5.22.0...v5.23.0) (2026-10-11)


### Bug Fixes

* **chatgpt-oauth:** unify Responses entry paths ([b97a16e](https://github.com/jeffusion/bungee/commit/b97a16eab46745e0db34a92c35ec5c3dd7f92094))
* **gateway:** preserve protocol paths across route dispatch ([058d68c](https://github.com/jeffusion/bungee/commit/058d68c41d3ee0c6226b7bbc61a6797bd4fa46db))
* **ingress:** keep renewal tied to the active lease ([268aa75](https://github.com/jeffusion/bungee/commit/268aa759f6a19b7b98c6f173b1c0518b39bf140c))
* **ui:** allow unset optional plugin bindings ([bebb7a1](https://github.com/jeffusion/bungee/commit/bebb7a1d407c6ef530a0897052e06ccf7a7fb93a))
* **ui:** unify Codex router target selection and summaries ([0716ff4](https://github.com/jeffusion/bungee/commit/0716ff4b4a3de604097cd6a0efe9d684037e20dd))


### Features

* **codex-router:** configure and verify collaboration relay ([c698b9b](https://github.com/jeffusion/bungee/commit/c698b9b0d2be3c05627bb36df9809c4338a35149))
* **codex-router:** distinguish added and replaced models ([d66f1f9](https://github.com/jeffusion/bungee/commit/d66f1f9e9fe9b64950747dde8fb45f3208467bf3))
* **codex-router:** relay encrypted collaboration tasks ([6802e59](https://github.com/jeffusion/bungee/commit/6802e5937454ffb2b6533727cfb117e8f544acad))
* **gateway:** authorize and meter internal auxiliary requests ([0dd431b](https://github.com/jeffusion/bungee/commit/0dd431bfa815ba81eacb14a1ac5af224bf9d7152))
* **llms:** normalize plaintext agent collaboration ([2386eff](https://github.com/jeffusion/bungee/commit/2386effb128c92a83a5dec38d9251947d5eb6d4f))

# [5.22.0](https://github.com/jeffusion/bungee/compare/v5.21.1...v5.22.0) (2026-10-11)


### Bug Fixes

* **llm:** omit validated optional Codex web search declarations ([90d381d](https://github.com/jeffusion/bungee/commit/90d381d1d532ca7e48ca269bb846f034675858da))
* **llm:** preserve reasoning aliases without poisoning upstream health ([9b09ad9](https://github.com/jeffusion/bungee/commit/9b09ad913129afb36cd3a0a8f22319994ad262a2))
* **plugins:** adapt protocol adapter to updated runtime and test layout ([dcfbed7](https://github.com/jeffusion/bungee/commit/dcfbed7718f741c4b948073e2696b5e205d67f59))


### Features

* **models-dev:** expose snapshot-consistent reasoning controls ([66f92de](https://github.com/jeffusion/bungee/commit/66f92de97711953ddc407f2a0111771782d01b12))
* **plugins:** support global providers with scoped protocol bindings ([4f05eff](https://github.com/jeffusion/bungee/commit/4f05eff6c702169fddcf6073abb904ac44facaeb))

## [5.21.1](https://github.com/jeffusion/bungee/compare/v5.21.0...v5.21.1) (2026-10-11)


### Bug Fixes

* **test:** account for generated build sources in plan identity ([a9cbcfc](https://github.com/jeffusion/bungee/commit/a9cbcfc756122dea1227532013000a03f8d76973))
* **test:** await dialog scale completion before geometry checks ([05aba47](https://github.com/jeffusion/bungee/commit/05aba47db6dc2da8ec9e6a5e136ba62a001b8ced))
* **test:** await reset confirmation dismissal before next action ([484325d](https://github.com/jeffusion/bungee/commit/484325da9321b26c43af22346e2208767d27263b))
* **test:** check UI style boundaries per file ([27f1027](https://github.com/jeffusion/bungee/commit/27f102729ff749023994d1a362e73d8775f064c8))
* **test:** fence status responses during OAuth notice checks ([488e12f](https://github.com/jeffusion/bungee/commit/488e12f42b6fbd6d1b8281bd2c3582fd74706ec7))
* **test:** isolate configuration recovery timer stub ([8451e70](https://github.com/jeffusion/bungee/commit/8451e70933e2116cb97aa1bc0ad17435aeb7cea0))
* **test:** resolve repository aliases for plan outputs ([70ecb78](https://github.com/jeffusion/bungee/commit/70ecb78fcc4e0b549fbd00bed68ad7ca45cd419d))
* **test:** synchronize remote RPC cancellation ([c488a61](https://github.com/jeffusion/bungee/commit/c488a617a1dfed90cf815fc74a8da1b67202cd22))
* **test:** synchronize responsive widgets and platform shortcuts ([c3be9f2](https://github.com/jeffusion/bungee/commit/c3be9f23edf6803aca9cfc04e009f67bcc57e39a))
* **test:** wait for dialog autofocus before focus assertions ([3537911](https://github.com/jeffusion/bungee/commit/3537911a7756079a639045792e0d6111ae7ff4fc))
* **test:** wait for native touch scrolling before assertions ([a6f4a28](https://github.com/jeffusion/bungee/commit/a6f4a284a41c855911942511b4ea354eaf992096))
* **test:** wait for responsive header layout ([9d79b6a](https://github.com/jeffusion/bungee/commit/9d79b6a7832cc562ff783f13c417657687f37871))
* **test:** warm fixture entries before browser navigation ([5c53f3d](https://github.com/jeffusion/bungee/commit/5c53f3d713805aefaafc600d55711e3c40a32f93))


### Performance Improvements

* **test:** select affected suites and shard browser CI ([041d8f5](https://github.com/jeffusion/bungee/commit/041d8f5341c09e847f8988045abc28778d2abc7f))

# [5.21.0](https://github.com/jeffusion/bungee/compare/v5.20.0...v5.21.0) (2026-10-09)


### Bug Fixes

* **ci:** isolate plugin artifacts and use complete registry fixtures ([b36bcbf](https://github.com/jeffusion/bungee/commit/b36bcbfb1d23956e484030fdb35b1c98739edc7b))
* **codex-router:** clarify model bindings and align native UI ([8f847e6](https://github.com/jeffusion/bungee/commit/8f847e60494a307af977dd160202343fd6272ca2))
* **codex-router:** correct binding controls and protocol ownership ([c6cb853](https://github.com/jeffusion/bungee/commit/c6cb85371fc85b3409674584a1401888d87c4b47))
* **codex-router:** display target model names in Codex catalog ([54b410c](https://github.com/jeffusion/bungee/commit/54b410c42e5ca146289d01e2784c23157f607601))
* **codex-router:** group and align model binding fields ([11390ce](https://github.com/jeffusion/bungee/commit/11390cecc4114a75f51ae06c1509417a78ab6232))
* **codex-router:** preserve canonical history and request diagnostics ([497d4a9](https://github.com/jeffusion/bungee/commit/497d4a920c5cdee8349e390f60812745fb1bd957))
* **codex-router:** remove redundant protocol hint ([23a3196](https://github.com/jeffusion/bungee/commit/23a3196df28c76f2472f5103d8e9e739f160503d))
* **codex-router:** remove route protocol compatibility ([eab2325](https://github.com/jeffusion/bungee/commit/eab232518e70e094e3415a41eaf850bb6e915f95))
* **codex-router:** restore nullable plain reasoning in tool history ([6e3306b](https://github.com/jeffusion/bungee/commit/6e3306b34de247711a68bd48244beb6c82b1aed4))
* **codex-router:** use relative schema translation keys ([87fd236](https://github.com/jeffusion/bungee/commit/87fd236e65a69c68bdb6bb1498db6988ca67c3cc))
* **llms:** decode Codex tool carriers and generation preferences ([a3f2e4e](https://github.com/jeffusion/bungee/commit/a3f2e4efa5ec13d600c5c0b5e2bc2f448c504154))


### Features

* **codex-router:** integrate websocket sessions and worker history ([50a86ce](https://github.com/jeffusion/bungee/commit/50a86ce3bc72e7dba68691bf225be5e4c26e1072))
* **codex-router:** select source models from shared catalog ([bf34b93](https://github.com/jeffusion/bungee/commit/bf34b93efd9ee0cbe37f1dc2cb522364e44d9682))

# [5.20.0](https://github.com/jeffusion/bungee/compare/v5.19.0...v5.20.0) (2026-10-09)


### Features

* **codex-router:** share protocol codecs and bounded history ([cd078bc](https://github.com/jeffusion/bungee/commit/cd078bcca02a43dfa7d21adbd9983a69e0ab7b9f))

# [5.19.0](https://github.com/jeffusion/bungee/compare/v5.18.0...v5.19.0) (2026-10-09)


### Bug Fixes

* **gateway:** preserve endpoint plugin scope during dispatch prewarming ([a3dd763](https://github.com/jeffusion/bungee/commit/a3dd763a0246fd27befe8eb99ea9ee918d94ef93))


### Features

* **gateway:** dispatch model bindings before admission ([786afd3](https://github.com/jeffusion/bungee/commit/786afd3805a772f2b35ad58e466cfbcf3eca2caa))

# [5.18.0](https://github.com/jeffusion/bungee/compare/v5.17.0...v5.18.0) (2026-10-09)


### Features

* **codex-router:** add catalog bindings on websocket baseline ([02a56bb](https://github.com/jeffusion/bungee/commit/02a56bb1e67447202382725b98c3249f0700fed6))

# [5.17.0](https://github.com/jeffusion/bungee/compare/v5.16.0...v5.17.0) (2026-10-09)


### Features

* **gateway:** support websocket proxying and responses metering ([8fc891d](https://github.com/jeffusion/bungee/commit/8fc891dd5d37df3197a00dce17ba1506f047fa0f))

# [5.16.0](https://github.com/jeffusion/bungee/compare/v5.15.2...v5.16.0) (2026-10-08)


### Features

* **ui:** add per-card token stats loading and trends ([a0fbca6](https://github.com/jeffusion/bungee/commit/a0fbca6e43c4f68c83a2e747cd427a2331a5df0f))

## [5.15.2](https://github.com/jeffusion/bungee/compare/v5.15.1...v5.15.2) (2026-10-08)


### Bug Fixes

* **key-access:** decouple public routes from key permissions ([edc4a1a](https://github.com/jeffusion/bungee/commit/edc4a1a7c0cec44d745cbb29155285077575c19c))

## [5.15.1](https://github.com/jeffusion/bungee/compare/v5.15.0...v5.15.1) (2026-10-08)


### Bug Fixes

* **ui:** honor style isolation and update logout guard regression ([5c56b1b](https://github.com/jeffusion/bungee/commit/5c56b1b4fe88411e588f6fc9788dac97c883a4af))
* **ui:** refine navigation and stabilize dashboard loading ([22c6781](https://github.com/jeffusion/bungee/commit/22c67810a74b830a052b35cff770949b579afdce))

# [5.15.0](https://github.com/jeffusion/bungee/compare/v5.14.1...v5.15.0) (2026-10-08)


### Features

* **core:** unify gateway hooks and shared body processing ([48f041f](https://github.com/jeffusion/bungee/commit/48f041f77e6815736053d3ca66120be7536ca5e9))

## [5.14.1](https://github.com/jeffusion/bungee/compare/v5.14.0...v5.14.1) (2026-10-08)


### Bug Fixes

* **core:** format SSE body logs as event-data arrays ([3248e51](https://github.com/jeffusion/bungee/commit/3248e51eb72e5069143b411082ad4503254bdc42))
* **core:** recognize negotiated SSE logs without response media type ([bfd1035](https://github.com/jeffusion/bungee/commit/bfd1035ac372ed5d02cd181f4c3ca651febe37ee))
* **core:** record body logs independently of payload transformations ([bbb0f2a](https://github.com/jeffusion/bungee/commit/bbb0f2a15524ad0b5afa9075a31ad69123b2b8a6))
* **core:** retain streamed diagnostics in final logs ([7986d8a](https://github.com/jeffusion/bungee/commit/7986d8a271d25dac9a6086d0d8ae2b1a715d4b6b))
* **core:** serialize compressed body log decoding ([5307faf](https://github.com/jeffusion/bungee/commit/5307faf4a1c864d27a410d974acc73b9e8f55560))

# [5.14.0](https://github.com/jeffusion/bungee/compare/v5.13.0...v5.14.0) (2026-10-07)


### Bug Fixes

* **ui:** guard chart translations and align responsive layout checks ([dbc7f5d](https://github.com/jeffusion/bungee/commit/dbc7f5dfd4e4e5b143ff4de8f6b86370820eada3))
* **ui:** respect LLM template in dashboard browser regression ([67eebec](https://github.com/jeffusion/bungee/commit/67eebec21c72ad19db952b1a6d192b27770a47fe))


### Features

* **logs:** separate transport outcomes and refine dashboard statistics ([5cf8dfa](https://github.com/jeffusion/bungee/commit/5cf8dfa527ba1f88ce8656f34b7ceaf70b1a1a5c))

# [5.13.0](https://github.com/jeffusion/bungee/compare/v5.12.0...v5.13.0) (2026-10-07)


### Features

* **core:** proxy HTTP bodies opaquely and migrate directional rules ([b73c9a6](https://github.com/jeffusion/bungee/commit/b73c9a6609e5d08b858f5fc525bd06085b1e5450))

# [5.12.0](https://github.com/jeffusion/bungee/compare/v5.11.0...v5.12.0) (2026-10-07)


### Bug Fixes

* **ui:** inject usage eligibility helper in quota widget tests ([1e98ad1](https://github.com/jeffusion/bungee/commit/1e98ad103e7406c35b6e95bd9d29080c0906ccbb))


### Features

* **chatgpt-oauth:** support SIWC login and local account deletion ([4088cf9](https://github.com/jeffusion/bungee/commit/4088cf95376fb9444b04cbdb5aca7fab77f2be70))

# [5.11.0](https://github.com/jeffusion/bungee/compare/v5.10.0...v5.11.0) (2026-10-07)


### Bug Fixes

* **core:** observe adopted worker exit during drain acknowledgement ([9ff70c7](https://github.com/jeffusion/bungee/commit/9ff70c7cb3a83571e13aba6befa17ebca39fefbf))
* **core:** preserve RPC settlement and refresh worker cleanup evidence ([ec25797](https://github.com/jeffusion/bungee/commit/ec257970d5b210aee61cad20fe0adb7f7de5cadf))
* **core:** report incomplete worker retirement proof once ([69cb152](https://github.com/jeffusion/bungee/commit/69cb15208a013777cb2e0f69bff67c94438cb6fa))
* **docker:** preserve executor identity and rebuild rebased UI ([9a9d5f3](https://github.com/jeffusion/bungee/commit/9a9d5f31337ea78a2be795e5bd8d2d398301df88))
* **tests:** migrate pricing browser fixtures to shared catalog ([aed938c](https://github.com/jeffusion/bungee/commit/aed938c7a68374d8606342d161a6ba00d37b73c8))
* **tests:** use system temp directory for worker exit fixture ([32b24b0](https://github.com/jeffusion/bungee/commit/32b24b04c3a5e5ea53f24c00855c4e6b381f29c8))
* **ui:** enforce integer number input during editing ([440d8a9](https://github.com/jeffusion/bungee/commit/440d8a9a8848c9dbc62c979d511fa59f69e98e97))


### Features

* **models-dev:** use integer hours for catalog refresh ([764fea4](https://github.com/jeffusion/bungee/commit/764fea40844c35aea3a66542eb5ce26bd8268c5f))
* **plugins:** unify host communication and model pricing ([f108123](https://github.com/jeffusion/bungee/commit/f108123c113326801c9c3f47e66854fd5548f1a6))
* **token-stats:** improve automatic price estimates ([d8994be](https://github.com/jeffusion/bungee/commit/d8994bee8f4b16ae1923f5bc1de61bc92eb90aee))
* **token-stats:** map client aliases to provider model prices ([08c5d07](https://github.com/jeffusion/bungee/commit/08c5d072ff6429a9b76ed169a0e91a00aa181cb1))


### Performance Improvements

* **token-stats:** load pricing models on demand ([ec4c9b2](https://github.com/jeffusion/bungee/commit/ec4c9b259e8931b0021fae39c8af254d742a9aac))

# [5.10.0](https://github.com/jeffusion/bungee/compare/v5.9.0...v5.10.0) (2026-10-06)


### Bug Fixes

* **ui:** scope shared editor navigation styles ([2fdb56a](https://github.com/jeffusion/bungee/commit/2fdb56a1a88a3c1cf1ca86edf7a8e8af95db4d7b))


### Features

* **local-accounts:** make session timeouts configurable ([b71d565](https://github.com/jeffusion/bungee/commit/b71d5651f7d9fc0e94d4ab75d8f72c1405a92067))

# [5.9.0](https://github.com/jeffusion/bungee/compare/v5.8.1...v5.9.0) (2026-10-05)


### Bug Fixes

* **tests:** isolate canonical admission observation from controller sequences ([e72c300](https://github.com/jeffusion/bungee/commit/e72c30025353645f635f3dddb11b5e9a4bb1b4b1))
* **ui:** preserve native vertical scrolling over carousels ([1536c00](https://github.com/jeffusion/bungee/commit/1536c00650463e674eaa46fa6d78cb09bd84216e))
* **ui:** unify collapsed header menu button sizing ([9ee904b](https://github.com/jeffusion/bungee/commit/9ee904b6fe40eba2d513fe07965237820247306b))


### Features

* **ui:** separate business navigation from system management ([5116cf3](https://github.com/jeffusion/bungee/commit/5116cf3d7b65038d56ec7c8e9bea73276163ad90))

## [5.8.1](https://github.com/jeffusion/bungee/compare/v5.8.0...v5.8.1) (2026-10-04)


### Bug Fixes

* **auth:** restore host-owned logout and simplify login UI ([8ea10ef](https://github.com/jeffusion/bungee/commit/8ea10efba6eb301f20c9211f0dc1978300912d5f))

# [5.8.0](https://github.com/jeffusion/bungee/compare/v5.7.0...v5.8.0) (2026-10-04)


### Bug Fixes

* **core:** verify Linux exit identity after executable ENOENT ([d7f1cae](https://github.com/jeffusion/bungee/commit/d7f1caec6fc7ffada4a09fb1e763bbd7d664e00c))
* **test:** isolate port broker unit lease state ([5342919](https://github.com/jeffusion/bungee/commit/53429196b77dc5889cce2d40a3de2c78a39c6b69))


### Features

* **auth:** decouple provider-owned management login UI ([19b4669](https://github.com/jeffusion/bungee/commit/19b46690c3046a667014c018052f0a1c335671c1))

# [5.7.0](https://github.com/jeffusion/bungee/compare/v5.6.2...v5.7.0) (2026-10-04)


### Bug Fixes

* **core:** share kernel deadlines across supervised processes ([202c492](https://github.com/jeffusion/bungee/commit/202c4928a895aa2e6c66fb117206c923989248f7))
* **ui:** simplify carousel controls and support touch navigation ([557d038](https://github.com/jeffusion/bungee/commit/557d0380e685b362ede09519bbd000c51befcbaf))
* **ui:** use default interval for ChatGPT quota carousel ([742874e](https://github.com/jeffusion/bungee/commit/742874ea565e2c1d1004a50b6c0c40e99cf9e99f))


### Features

* **ui:** add carousel and rotate ChatGPT quota cards ([4249361](https://github.com/jeffusion/bungee/commit/4249361e310fd189de88db3fbbe62e2b1a79e4f2))
* **ui:** paginate ChatGPT quota accounts by card height ([ef7e960](https://github.com/jeffusion/bungee/commit/ef7e960e2b528cc9d875566300e31ab4bb14ba46))
* **ui:** share adaptive carousel across dashboard cards ([9281773](https://github.com/jeffusion/bungee/commit/92817733fe5c01165e96752af4486b0e45281332))

## [5.6.2](https://github.com/jeffusion/bungee/compare/v5.6.1...v5.6.2) (2026-10-04)


### Bug Fixes

* **ci:** stabilize publication checks and trace drain failures ([9b455aa](https://github.com/jeffusion/bungee/commit/9b455aa46d2757bfc5b2332552af50c1acf69d4c))
* **core:** preserve Authorization headers through admission ([09308b9](https://github.com/jeffusion/bungee/commit/09308b985f953c53aab20927e29e7767bc39bbb2))

## [5.6.1](https://github.com/jeffusion/bungee/compare/v5.6.0...v5.6.1) (2026-10-04)


### Bug Fixes

* **core:** preserve worker status budget after lease expiry ([3938bc8](https://github.com/jeffusion/bungee/commit/3938bc802a88945c661d143dd38f79a8a872b697))
* **core:** retry transient admission handoff reads ([afb2df8](https://github.com/jeffusion/bungee/commit/afb2df8a0752345cf44b7695b4b9cd9fe0bc1b54))
* **core:** retry transient ingress exit uncertainty ([98141ba](https://github.com/jeffusion/bungee/commit/98141ba9e2205e56497d5981faf689307465c11c))
* **plugins:** automatically activate required dependencies ([9654eca](https://github.com/jeffusion/bungee/commit/9654ecac5b29a33a465c7c817ea7770047670761))

# [5.6.0](https://github.com/jeffusion/bungee/compare/v5.5.0...v5.6.0) (2026-10-03)


### Bug Fixes

* **chatgpt-oauth:** move auto reset toggle to credit heading ([137e741](https://github.com/jeffusion/bungee/commit/137e741218c34d34d95f68def4e444a70fbd35fd))


### Features

* **chatgpt-oauth:** schedule automatic reset credits before expiry ([ca05e4a](https://github.com/jeffusion/bungee/commit/ca05e4af93ea90357c18ed589e7c6d61afb559d8))

# [5.5.0](https://github.com/jeffusion/bungee/compare/v5.4.6...v5.5.0) (2026-10-03)


### Bug Fixes

* **ci:** align auth fixtures and support Windows recovery ([02b3f91](https://github.com/jeffusion/bungee/commit/02b3f9198e1054820025020b3a587b6f8bf23151))
* **recovery:** await result output and correct Windows fixtures ([72e47e2](https://github.com/jeffusion/bungee/commit/72e47e20689205c43f87ab5581c5f8ca3cb9701f))
* **recovery:** read native stdin and stabilize lifecycle tests ([7e6e29a](https://github.com/jeffusion/bungee/commit/7e6e29a23079c495f6b0e7deb151b9550fb96fca))
* **runtime:** ignore retired worker admission failures ([2d77e0d](https://github.com/jeffusion/bungee/commit/2d77e0d61b37df75e81be63f8f25ba23b5a3da8e))


### Features

* **auth:** separate management and route access with optional plugins ([447a08b](https://github.com/jeffusion/bungee/commit/447a08b80000efc312ebe6ba4fcc5927cd743884))

## [5.4.6](https://github.com/jeffusion/bungee/compare/v5.4.5...v5.4.6) (2026-10-03)


### Bug Fixes

* **ci:** await worker exit evidence and bind release App identity ([5824733](https://github.com/jeffusion/bungee/commit/582473371ba59c4c06872c0b1070fd1c5c821245))
* **ci:** isolate release credentials with a GitHub App ([595bcad](https://github.com/jeffusion/bungee/commit/595bcad1d3096ccd79812c4543e469011ffb1159))
* **test:** wait for initial ingress admission before probing public listener ([d0e3af7](https://github.com/jeffusion/bungee/commit/d0e3af722c0e4164bb16f1f6e9142172751193f7))
* **ui:** center header navigation and restore clock ([3565aff](https://github.com/jeffusion/bungee/commit/3565aff738f3a5e15c81d161c365efea517f78ff))

## [5.4.5](https://github.com/jeffusion/bungee/compare/v5.4.4...v5.4.5) (2026-10-03)


### Bug Fixes

* **ci:** build workspace dependencies before release ([8f59487](https://github.com/jeffusion/bungee/commit/8f59487e3d2ee3007b8ffd0556f6482ec16624cb))
* **config:** 保留接管进程启动身份并修复跨平台退出校验 ([db9d654](https://github.com/jeffusion/bungee/commit/db9d654c816114b87a45ef2a51b5ddb8fada7bea))
* **config:** 修复滚动发布排空超时与状态确认 ([a4a91fa](https://github.com/jeffusion/bungee/commit/a4a91fab901fd9bce6dcc4d36bf6c57ae3df033a))

## [5.4.4](https://github.com/jeffusion/bungee/compare/v5.4.3...v5.4.4) (2026-10-02)


### Bug Fixes

* **ui:** refine header navigation and unify chart tooltips ([ecdf12a](https://github.com/jeffusion/bungee/commit/ecdf12a5a066e648c3e53c2ea4e3cd5cfc317360))
* **ui:** restore active header navigation caret ([513ac3c](https://github.com/jeffusion/bungee/commit/513ac3c5fe0c50dd3de8a87d6227f66bd4c85772))
* **ui:** restore adaptive header navigation widths ([b1ee6fe](https://github.com/jeffusion/bungee/commit/b1ee6fe10a51b8473dd0bd19be4055548d70fab0))

## [5.4.3](https://github.com/jeffusion/bungee/compare/v5.4.2...v5.4.3) (2026-10-02)


### Bug Fixes

* **chatgpt-oauth:** preserve upstream error diagnostics ([a2bdb78](https://github.com/jeffusion/bungee/commit/a2bdb78e72c08dfb69d79c1e9cd0eaf5d532f981))
* **proxy:** let route deadlines control upstream timeouts ([c1eda2b](https://github.com/jeffusion/bungee/commit/c1eda2bf418b28d63265b5af5ce7e48694c2c985))

## [5.4.2](https://github.com/jeffusion/bungee/compare/v5.4.1...v5.4.2) (2026-10-02)


### Bug Fixes

* **ui:** simplify header breakpoint and clear build warnings ([39d50a7](https://github.com/jeffusion/bungee/commit/39d50a7aabe342d8d04b409470e71bd7fce7135c))

## [5.4.1](https://github.com/jeffusion/bungee/compare/v5.4.0...v5.4.1) (2026-10-02)


### Bug Fixes

* **ui:** make header navigation responsive ([fee0def](https://github.com/jeffusion/bungee/commit/fee0def4d5ee3f29ed451fedad8400c691920f0e))
* **ui:** remove stale version and redundant trend summaries ([240f710](https://github.com/jeffusion/bungee/commit/240f7102fdf8844828e4e6ecd95e68ef5336f246))

# [5.4.0](https://github.com/jeffusion/bungee/compare/v5.3.2...v5.4.0) (2026-10-01)


### Features

* **token-stats:** 完善统计页时间范围与仪表板展示 ([b4d4f50](https://github.com/jeffusion/bungee/commit/b4d4f5067b93a06b93592cae29e1a8ebeb7f558d))
* **token-stats:** 统一自然周期统计与趋势图交互 ([59c84d2](https://github.com/jeffusion/bungee/commit/59c84d2de527969825fbaf29ed230e775f635b86))

## [5.3.2](https://github.com/jeffusion/bungee/compare/v5.3.1...v5.3.2) (2026-10-01)


### Bug Fixes

* **ui:** 修复清空上游条件后服务保存失败 ([d8135e3](https://github.com/jeffusion/bungee/commit/d8135e33c61ce6d0d232856680b2901fb9a1bf61))

## [5.3.1](https://github.com/jeffusion/bungee/compare/v5.3.0...v5.3.1) (2026-10-01)


### Bug Fixes

* **ui:** 修复 service 复制时配置 ID 冲突 ([d931b37](https://github.com/jeffusion/bungee/commit/d931b37048707e62644f123c4686cb7f82422a6b))

# [5.3.0](https://github.com/jeffusion/bungee/compare/v5.2.1...v5.3.0) (2026-10-01)


### Features

* **dashboard:** 新增网关场景布局模板并默认大模型布局 ([0b1d82e](https://github.com/jeffusion/bungee/commit/0b1d82ecd4f684f48391cf3fb9adcf9cd5915013))

## [5.2.1](https://github.com/jeffusion/bungee/compare/v5.2.0...v5.2.1) (2026-10-01)


### Bug Fixes

* **config:** prevent false save timeouts and delayed worker exit detection ([ebf968a](https://github.com/jeffusion/bungee/commit/ebf968a87fecadd41694ade755a21afbf0d8a8f6))

# [5.2.0](https://github.com/jeffusion/bungee/compare/v5.1.6...v5.2.0) (2026-10-01)


### Features

* **token-stats:** 拆分仪表板卡片并新增独立统计页 ([be91652](https://github.com/jeffusion/bungee/commit/be916525de0ca2b374ec4dd6ba1bdb2913a368a7))

## [5.1.6](https://github.com/jeffusion/bungee/compare/v5.1.5...v5.1.6) (2026-10-01)


### Bug Fixes

* **ui:** 修正 Dashboard 指标卡片的趋势比较 ([f436295](https://github.com/jeffusion/bungee/commit/f436295a42b0cac8a2b34bd2ab563a5eff7dc894))

## [5.1.5](https://github.com/jeffusion/bungee/compare/v5.1.4...v5.1.5) (2026-10-01)


### Bug Fixes

* **ui:** clarify status distribution and align dashboard KPI regions ([a927827](https://github.com/jeffusion/bungee/commit/a92782751121b6d4650ffc8c490393ca15d88e10))
* **ui:** unify dashboard library modal and transitions ([1f932d1](https://github.com/jeffusion/bungee/commit/1f932d10a274a5f7d7583695dccb2e2d45a9c0b6))

## [5.1.4](https://github.com/jeffusion/bungee/compare/v5.1.3...v5.1.4) (2026-10-01)


### Bug Fixes

* **core:** preserve detailed shutdown failure evidence ([fc6110d](https://github.com/jeffusion/bungee/commit/fc6110dab91eef09d8705e351cdc2d5a0bb70e60))
* **daemon:** handle metadata races during Windows ACL checks ([9749f53](https://github.com/jeffusion/bungee/commit/9749f53ee69646b9bb1e403e9c6772dc62faceba))
* **stats:** unify dashboard final request outcomes ([181a4fb](https://github.com/jeffusion/bungee/commit/181a4fb1c97c7407983f620b4d764e75f74b4b2b))

## [5.1.3](https://github.com/jeffusion/bungee/compare/v5.1.2...v5.1.3) (2026-10-01)


### Bug Fixes

* **ui:** fill viewport height with dashboard library ([0033898](https://github.com/jeffusion/bungee/commit/0033898679940e5e2858bf3a43efdc68f3998239))

## [5.1.2](https://github.com/jeffusion/bungee/compare/v5.1.1...v5.1.2) (2026-10-01)


### Bug Fixes

* **core:** preserve OAuth account identity in service routes ([fda097e](https://github.com/jeffusion/bungee/commit/fda097e125a9b1cd8dbc182cbc4f2447831893d9))
* **ui:** preserve dashboard columns when filling vertical gaps ([3cb316e](https://github.com/jeffusion/bungee/commit/3cb316e9b370ba8a42f1980854674945a1b8ee98))

## [5.1.1](https://github.com/jeffusion/bungee/compare/v5.1.0...v5.1.1) (2026-09-30)


### Bug Fixes

* **ui:** refine dashboard grid and layout editing interactions ([9e3b163](https://github.com/jeffusion/bungee/commit/9e3b16358879e46808e1053a4fc9845e0bf0702c))

# [5.1.0](https://github.com/jeffusion/bungee/compare/v5.0.0...v5.1.0) (2026-09-30)


### Bug Fixes

* **chatgpt-oauth:** align SSE limits and preserve stream logs ([4a395b5](https://github.com/jeffusion/bungee/commit/4a395b54d9ec80c8f181ea236ef63c6698ab2b46))
* **ci:** align widget contracts and release SQLite statements ([9b93a37](https://github.com/jeffusion/bungee/commit/9b93a37e76d906fd5ac334e42479b7a7a059f65a))
* **config:** migrate degraded legacy timeout operations ([0b83c79](https://github.com/jeffusion/bungee/commit/0b83c79da7d9e0c23894e0beb058caee04eabef8))
* **config:** migrate legacy service timeouts on startup ([05976dd](https://github.com/jeffusion/bungee/commit/05976ddc0681a2b8109373721b680284458dfea2))
* **core:** honor global request body size limit ([1a6ee10](https://github.com/jeffusion/bungee/commit/1a6ee107295001adb75a312ad363aade69b13b06))
* **core:** preserve completed SSE outcomes after client cancellation ([d802d19](https://github.com/jeffusion/bungee/commit/d802d191a9176677b3a6e407d7f265f5b9f11a25))


### Features

* **token-stats:** add model usage and cost dashboard ([1b005d9](https://github.com/jeffusion/bungee/commit/1b005d990cbb01f19dd1b31468afa43731385966))
* **token-stats:** enable global metering and configurable pricing ([98aa5eb](https://github.com/jeffusion/bungee/commit/98aa5ebf80b61abeae18bbdb2319fe59cfa02b44))
* **ui:** add customizable industrial dashboard ([9cb6a34](https://github.com/jeffusion/bungee/commit/9cb6a3409189fafd50572dcc8ea6d28bc29e7852))

# [5.0.0](https://github.com/jeffusion/bungee/compare/v4.6.0...v5.0.0) (2026-09-29)


* feat(routes)!: configure upstream response deadlines per route ([7e0099d](https://github.com/jeffusion/bungee/commit/7e0099d33a61ffad1e3151cb0f40caa0dd10206c))


### BREAKING CHANGES

* Service timeout fields are removed.
Clear them with the previous release before upgrading existing databases.

# [4.6.0](https://github.com/jeffusion/bungee/compare/v4.5.0...v4.6.0) (2026-09-29)


### Features

* **logging:** allow storing bodies up to 5 MiB ([4bd52b9](https://github.com/jeffusion/bungee/commit/4bd52b937976c6b7916e852f5bf9fe5a83efd997))

# [4.5.0](https://github.com/jeffusion/bungee/compare/v4.4.3...v4.5.0) (2026-09-28)


### Features

* **chatgpt-oauth:** support route account handoff ([32cd821](https://github.com/jeffusion/bungee/commit/32cd821dc54799f3959956820d6b256cac65f468))

## [4.4.3](https://github.com/jeffusion/bungee/compare/v4.4.2...v4.4.3) (2026-09-28)


### Bug Fixes

* **chatgpt-oauth:** preserve Codex Lite request semantics ([9a4222b](https://github.com/jeffusion/bungee/commit/9a4222b3d8ac3f968197ca366aa2beecc104799f))

## [4.4.2](https://github.com/jeffusion/bungee/compare/v4.4.1...v4.4.2) (2026-09-26)


### Bug Fixes

* **docker:** make startup scripts readable by bun ([2a2a72a](https://github.com/jeffusion/bungee/commit/2a2a72a89937b94cec14308a4d04b18ec6c0cce6))
* **model-mapping:** paginate large model catalogs ([a42135e](https://github.com/jeffusion/bungee/commit/a42135e9d5961e42050b5aacaa7ac28c7b35f4a5))
* **ui:** prevent route target reactive loop ([c17744b](https://github.com/jeffusion/bungee/commit/c17744ba6f7e65de3f94aa66252bcc9455f0f5b2))

## [4.4.1](https://github.com/jeffusion/bungee/compare/v4.4.0...v4.4.1) (2026-09-26)


### Bug Fixes

* **ui:** align service endpoint order and simplify save actions ([8efa8a4](https://github.com/jeffusion/bungee/commit/8efa8a4c4566ec43bcd667daf6f64de3e4e055a2))

# [4.4.0](https://github.com/jeffusion/bungee/compare/v4.3.0...v4.4.0) (2026-09-23)


### Bug Fixes

* **chatgpt-oauth:** clarify account status and type ([b5deae5](https://github.com/jeffusion/bungee/commit/b5deae51f60127917e1c1b0a04f555b2f30ff148))
* **chatgpt-oauth:** correct quota display and reset controls ([254fd55](https://github.com/jeffusion/bungee/commit/254fd552d9e28ac86cf4b0e4714c76d6e2b160b6))
* **chatgpt-oauth:** label quota windows by duration ([85c0830](https://github.com/jeffusion/bungee/commit/85c0830d2a9e3769cdc59bb0e4bcb1568c375f6c))
* **chatgpt-oauth:** refine account login and quota controls ([238ae2e](https://github.com/jeffusion/bungee/commit/238ae2e942170f36fccf6b4adf9d3614003afa05))
* **core:** configure access logging WAL before workers start ([2b6d17b](https://github.com/jeffusion/bungee/commit/2b6d17b14aab92e7e3ee50fc050334bf2445337c))
* **core:** honor configured stats storage path ([1a41345](https://github.com/jeffusion/bungee/commit/1a41345290711c774851943ed7aba731b2509c3c))
* **core:** make instance locks container-safe ([0567272](https://github.com/jeffusion/bungee/commit/05672724e2e1a1966bcfff3ab4cbcb95ab0d3a8f))
* **core:** preserve client errors without poisoning upstream health ([48cb257](https://github.com/jeffusion/bungee/commit/48cb25747c90a31fd67854015a872a72a4186c7e))
* **core:** preserve managed binding identity ([cb41a46](https://github.com/jeffusion/bungee/commit/cb41a46dfcb80005dd0668b2c07864c49b51a12e))
* **core:** prevent plugin activation publication failures ([937744e](https://github.com/jeffusion/bungee/commit/937744e5837abec0af328ed792d542ad45db4596))
* **core:** serve UI assets for enabled plugins ([69083f9](https://github.com/jeffusion/bungee/commit/69083f941ede39d28ad643ad2ed5d9e047a1eb71))
* **core:** share access database with plugin runtime ([7409260](https://github.com/jeffusion/bungee/commit/74092608158cb91515b323db0571e330127314e1))
* **plugin:** accept Codex SSE without content type ([7cd2c72](https://github.com/jeffusion/bungee/commit/7cd2c725d8bda46e85d2a4f8e8b9a0b898708ad7))
* **ui:** align OAuth controls and dialogs ([ceb6c3d](https://github.com/jeffusion/bungee/commit/ceb6c3da0ca2d695f0a9f7340722800515a0e7c9))
* **ui:** avoid double dialog close highlight ([414cbdc](https://github.com/jeffusion/bungee/commit/414cbdcaa45b2a7ac331deeb96f263bd865b0565))
* **ui:** compact quota widget header ([4ef76d6](https://github.com/jeffusion/bungee/commit/4ef76d61febc08a02c509a89470c07bc12968596))
* **ui:** keep industrial dialog close focus single-layer ([e42e6d4](https://github.com/jeffusion/bungee/commit/e42e6d4f76bc1d2ceba5dc798e137d984603a948))
* **ui:** refine industrial forms and responsive layouts ([1fae6a6](https://github.com/jeffusion/bungee/commit/1fae6a60ee0040092c154b85312a3ed5a5569ade))
* **ui:** restore upstream editor dialog styling ([9bfee04](https://github.com/jeffusion/bungee/commit/9bfee04fe707c6b8cff50924536be617797f0904))
* **ui:** standardize OAuth dialogs ([530ba41](https://github.com/jeffusion/bungee/commit/530ba410d345156478ae24879f3f6a374b96248e))
* **ui:** unify industrial dialog close focus border ([986f525](https://github.com/jeffusion/bungee/commit/986f525b0883b5cb866179da0acf22b25f368146))


### Features

* **chatgpt-oauth:** add quota and reset-credit account management ([5ba9298](https://github.com/jeffusion/bungee/commit/5ba9298333ea10542d28f6bd82e501fcafb82daf))
* **chatgpt-oauth:** add quota dashboard widget ([d2bf670](https://github.com/jeffusion/bungee/commit/d2bf670e02eb9623ab6c89ecc931138ff8dd115b))
* **cli:** support SQLite configuration lifecycle ([62bf8e1](https://github.com/jeffusion/bungee/commit/62bf8e1c03aa78e416c1f493190018e22d468d07))
* **core:** add ChatGPT OAuth upstream integration ([b5a62b5](https://github.com/jeffusion/bungee/commit/b5a62b571b8e520897cc60d5aeb5d122db779a30))
* **core:** add managed outbound header profiles ([59dfcad](https://github.com/jeffusion/bungee/commit/59dfcad40993189c1b961f9e66a0ee29fc975805))
* **core:** add revisioned SQLite configuration control plane ([4eebfe5](https://github.com/jeffusion/bungee/commit/4eebfe5d17e329a31723e78a1206b690ecb75fbb))
* separate management plane and redesign global settings ([ddac53a](https://github.com/jeffusion/bungee/commit/ddac53aab359d01e01b393f2f2e66dfa3b7052b1))
* **ui:** integrate ChatGPT OAuth account management ([1c6aa94](https://github.com/jeffusion/bungee/commit/1c6aa9491455cb2ec3dbb8f763a43e665c8b345b))
* **ui:** integrate revisioned configuration management ([0d90c0c](https://github.com/jeffusion/bungee/commit/0d90c0c4e199d3b0d6dafc798312a090c4925321))

# [4.3.0](https://github.com/jeffusion/bungee/compare/v4.2.0...v4.3.0) (2026-07-17)


### Bug Fixes

* **ci:** start Vite dev server before Playwright smoke tests ([76d470d](https://github.com/jeffusion/bungee/commit/76d470d71f3b8926c8093a8c1ae93ea5701bf170))
* **core:** chain stats tests now call production LogQueryService ([738c9de](https://github.com/jeffusion/bungee/commit/738c9de77cf82b813c55912754372cfb29aeb934))
* **core:** restore passive health recovery path broken by healthFilter ([6eac9a6](https://github.com/jeffusion/bungee/commit/6eac9a6eb585ca658139af23447eb883f471149b))
* **failover:** simplify retry_on_response to keyword list; fix remove button ([19f59b1](https://github.com/jeffusion/bungee/commit/19f59b133fda02922163457a1a9f4b40dd0b6654))
* **ui:** break effect_update_depth_exceeded loop in BasicInfoSection path_rewrite sync ([0f2dcba](https://github.com/jeffusion/bungee/commit/0f2dcbab05b779c7bb462718ff2d69f9c2dd94cf)), closes [#4402](https://github.com/jeffusion/bungee/issues/4402)
* **ui:** bselect default full-width, route filters opt-in autoWidth ([4cb92ea](https://github.com/jeffusion/bungee/commit/4cb92ea6777c12e7c286eb56b7eddada5f7d7c78))
* **ui:** chain list status display + flattened attempt detail nesting ([0a2f9b8](https://github.com/jeffusion/bungee/commit/0a2f9b83ee9a9461c3de10132dcd73741a079404))
* **ui:** dashboard upstream status chart — horizontal layout, industrial styling, overflow scroll ([411da7d](https://github.com/jeffusion/bungee/commit/411da7da14c191631c6887ebf6b1cd3a383c3716))
* **ui:** raise BSelect dropdown z-index so it renders above z-[100] modals ([c7e7f38](https://github.com/jeffusion/bungee/commit/c7e7f38e40061395796098856b1afbd627f9636b))
* **ui:** route modification editors fail to load existing data ([963cbb7](https://github.com/jeffusion/bungee/commit/963cbb7cf535a5e6357b8d185007191816a8e467))
* **ui:** stabilize BSelect single-mode width via ghost span (4th regression) ([217ea7c](https://github.com/jeffusion/bungee/commit/217ea7cd6aba1449f2f1787b79dc769c70b1c571))


### Features

* **api:** expose /api/stats/upstreams/last-used endpoint ([05be232](https://github.com/jeffusion/bungee/commit/05be23249f2772d7e63589ad4b4f539c1b59dfe7))
* **core,ui:** failover bug fixes + health_check extraction from FailoverConfig ([10f7fb4](https://github.com/jeffusion/bungee/commit/10f7fb42ce06a1e046f9a3baed9bbd358456a488))
* **core,ui:** split load balancing policy into strategy-pattern selector ([ed08ec8](https://github.com/jeffusion/bungee/commit/ed08ec8d8edbea74be579cbee80c3fa25f73882a))
* **core:** add chain aggregation to LogQueryService ([ad16ab3](https://github.com/jeffusion/bungee/commit/ad16ab386c7f2f20a33d1d343b52d5d0571ff1ce))
* **core:** add retry_on_response failover based on response body content ([44e3ffb](https://github.com/jeffusion/bungee/commit/44e3ffba7ee91e41d52d23e3b269525718165419))
* **core:** switch dashboard stats to chain dimension ([f4709ff](https://github.com/jeffusion/bungee/commit/f4709ff32656bb36f18b48f81bdd317d3314534e))
* **core:** track per-upstream last_used_time in runtime-state ([ffb13f5](https://github.com/jeffusion/bungee/commit/ffb13f57527b2cca2a96ab7627c56c31f69c21c1))
* **ui:** add 'last used' column to service endpoints drawer ([0d8cec0](https://github.com/jeffusion/bungee/commit/0d8cec072c6496559ea9e21817852552e63b3be1))
* **ui:** add chain dimension tooltips to dashboard KpiCards ([2808e86](https://github.com/jeffusion/bungee/commit/2808e864dac8d827c02c826e112f8f8fc643abdb))
* **ui:** add retry_on_response rules form to FailoverEditor ([79a3eb1](https://github.com/jeffusion/bungee/commit/79a3eb1bdd70655f255f0b78ef7b43f7413765e7))
* **ui:** chain aggregation view in request logs ([64e6137](https://github.com/jeffusion/bungee/commit/64e6137a588c265695c606ee66d496435efcc06e))

# [4.2.0](https://github.com/jeffusion/bungee/compare/v4.1.0...v4.2.0) (2026-07-06)


### Bug Fixes

* **build:** track industrial/data/ to fix CI UI build failure ([42ee521](https://github.com/jeffusion/bungee/commit/42ee5219d385ac38aaccb934be56a9c0058bd804))
* **ui:** adapt JsonBodyViewer theme tokens to industrial dark ([45f8469](https://github.com/jeffusion/bungee/commit/45f84695fc85a5cdf9cc987aef01d52348d2c767)), closes [#fb923](https://github.com/jeffusion/bungee/issues/fb923)
* **ui:** add nx-btn-md size variant to unify toolbar element heights ([fbe5a84](https://github.com/jeffusion/bungee/commit/fbe5a847a02d44ae372fb40a3f7c46d7d65da1f8))
* **ui:** drop redundant left border on LoggingEditor body subform ([8e43d93](https://github.com/jeffusion/bungee/commit/8e43d93427c3fb4c2c5702e26f61d724ae94d7eb))
* **ui:** enable plugin toggle persistence and use default-size switch ([025aa7f](https://github.com/jeffusion/bungee/commit/025aa7f5871561911c26e4ab240bf89d2c700761))
* **ui:** enlarge log detail body viewer area ([0f0e786](https://github.com/jeffusion/bungee/commit/0f0e7862f3365985b35964b10690da4bccfab69d))
* **ui:** forward BSwitch newChecked and per-plugin processing guard ([2b556e7](https://github.com/jeffusion/bungee/commit/2b556e7de9aadcbd6706b0152a20677708e1e408))
* **ui:** make sort selects responsive with flex-wrap in Logs filter panel ([d2c1747](https://github.com/jeffusion/bungee/commit/d2c174719b6ebe225673cdff0e54170bf90b2b8a))
* **ui:** remove svelte-jsoneditor internal borders from JsonBodyViewer ([91f43d9](https://github.com/jeffusion/bungee/commit/91f43d94d9dab84b5100f0627f818502dec5f217))
* **ui:** replace all DaisyUI CSS dropdowns with Bits UI DropdownMenu ([56d7470](https://github.com/jeffusion/bungee/commit/56d7470408f417d9ecea53f3e61cb5329184169f))
* **ui:** rewrite NxSelect with Bits UI to fix nested dropdown conflict ([3e62f46](https://github.com/jeffusion/bungee/commit/3e62f46288ecb79f5bb5dd4df4f5d1e076da785f))
* **ui:** satisfy migration guards ([ac32eec](https://github.com/jeffusion/bungee/commit/ac32eeca32985b99b464a7fbaf7fb9e13cea80a5))
* **ui:** set min-height on log detail modal content area ([cf395a6](https://github.com/jeffusion/bungee/commit/cf395a6856394f93040c46a41e5e0b4e0a83300f))
* **ui:** unify Configuration center form controls to shadcn primitives ([cfe65c5](https://github.com/jeffusion/bungee/commit/cfe65c5c3014246e2eeb6ea8f13ff2bb32df2f35))
* **ui:** wire BDropdownAction trigger via bits-ui Trigger ([31f7dd4](https://github.com/jeffusion/bungee/commit/31f7dd4d3ef9b9a80fa8cbbe264ed8d4f33c174b))


### Features

* **core:** implement four-layer plugin lifecycle with phase-aware execution ([379c23b](https://github.com/jeffusion/bungee/commit/379c23b3293d594c96b38bfca5480df29db87bad))
* **plugin:** add deepseek-reasoning-fix plugin ([0f3ae3c](https://github.com/jeffusion/bungee/commit/0f3ae3c5d491db313bb7bec2600367c5d8d125bc))
* **ui:** add NxSelect component, replace all native <select> in Logs page ([e760463](https://github.com/jeffusion/bungee/commit/e7604632afc1ceb0027fb246f1637faf45191b7e))
* **ui:** add route overview panel to dashboard and unify section titles ([b5a2bfc](https://github.com/jeffusion/bungee/commit/b5a2bfca297232d5c14310f095274e6d54fad196))
* **ui:** change dashboard KPI from requests/sec to requests/min ([10e8b11](https://github.com/jeffusion/bungee/commit/10e8b11d3c4fe16de546bfb51f92331c981dd75b))
* **ui:** complete shadcn-svelte migration and route editor overhaul ([e863696](https://github.com/jeffusion/bungee/commit/e8636967d3fd0f4708111f612ef2e9cc61126843))
* **ui:** drop Plugin Scope Model static panel from plugins page ([44d496d](https://github.com/jeffusion/bungee/commit/44d496d8dcaf0ff547544f443d2219f6bcbbb98e))
* **ui:** migrate dashboard to shadcn primitives ([bf37dd7](https://github.com/jeffusion/bungee/commit/bf37dd72d7a8f76cfe9d7dff980bd408fad23ad0))
* **ui:** migrate service management and failover/sticky/upstream forms to industrial primitives ([75be638](https://github.com/jeffusion/bungee/commit/75be638785caa66c63ede75a34162cac1139f613))
* **ui:** redesign MetricBar with industrial allocation bar style ([8df3355](https://github.com/jeffusion/bungee/commit/8df3355eef1f8b845ff5d5307b26609c6910cbd5))
* **ui:** unify industrial primitives and multi-size switch with glyph slot ([91dadb2](https://github.com/jeffusion/bungee/commit/91dadb238ace6980750e76c5db5c4ad19800c589))
* **ui:** upgrade dashboard KPI card from service-only to cluster overview ([4540a75](https://github.com/jeffusion/bungee/commit/4540a7518bc1099388a5cfce3e0cd0408c995470)), closes [#5](https://github.com/jeffusion/bungee/issues/5)

# [4.1.0](https://github.com/jeffusion/bungee/compare/v4.0.0...v4.1.0) (2026-05-26)


### Features

* **core/api:** expose Service endpoints in REST API and support new config model ([cf77d18](https://github.com/jeffusion/bungee/commit/cf77d1876fef23afa0571c6228544c843cfc0922))
* **core:** implement inline endpoints to service migration and v2-v3 migrations ([64dc901](https://github.com/jeffusion/bungee/commit/64dc901c05eec094eb32f7f317d16f852cf19d0c))
* **ui/i18n:** add Service, Endpoint, and design system translation keys ([52c0944](https://github.com/jeffusion/bungee/commit/52c0944f9636998fc160ca118b9aa44b0aca2972))
* **ui:** add industrial design system primitive component library ([cc00f9a](https://github.com/jeffusion/bungee/commit/cc00f9a91c0b7f67d04a762dd371796aa3e4e34f))
* **ui:** add industrial loading indicator ([2f30130](https://github.com/jeffusion/bungee/commit/2f30130b57424c9d0d07ece8bf964e09f0a8a314))
* **ui:** add new route/service editor components and sections ([e60629b](https://github.com/jeffusion/bungee/commit/e60629b63e30619c8372a8499d6ae211eb9c8273))
* **ui:** add service API helpers and route-service view model utilities ([0076023](https://github.com/jeffusion/bungee/commit/0076023ce71a2018b3a1de85b9cd590ec515ea8d))
* **ui:** add Service management pages and update Dashboard and Configuration ([1507b2b](https://github.com/jeffusion/bungee/commit/1507b2beca2d6c498cf3ac2dee2bfd5d076d64b2))
* **ui:** enhance configuration status and operations layout ([767d9e7](https://github.com/jeffusion/bungee/commit/767d9e71d1a89bfb2e6fe7943f37d0253dc99f10))
* **ui:** introduce industrial design system, theme tokens, and base styles ([c93b274](https://github.com/jeffusion/bungee/commit/c93b2748be8fbda8a698791895cd2979dfb03c0b))
* **ui:** refactor RoutesIndex and RouteEditor for Service model support ([bc2f999](https://github.com/jeffusion/bungee/commit/bc2f999a27597ffca62e9bf852c5c3a260c5181a))
* **ui:** update App.svelte root layout for v3 navigation and theme ([0ec3781](https://github.com/jeffusion/bungee/commit/0ec37814eb872068a1bbc7df64b25ef97f081500))
* **ui:** update DesignSystem page with industrial theme primitives ([62a14dd](https://github.com/jeffusion/bungee/commit/62a14dd9fe0e16ed4a8bd8279588d375d70fadd9))
* **ui:** update Login, Logs, Plugins, and NotFound pages for v3 theme ([f173eae](https://github.com/jeffusion/bungee/commit/f173eaebd9ec85bd5551068d8ed1c1613fb926b4))
* **ui:** update types and validators for V3 Service and snake_case model ([9d10ca9](https://github.com/jeffusion/bungee/commit/9d10ca92f3d0effa695d04ba473b8d029585d0f3))

# [4.0.0](https://github.com/jeffusion/bungee/compare/v3.3.1...v4.0.0) (2026-05-05)


### Bug Fixes

* **failover:** ensure probeTimeoutMs respects failover.enabled ([0e9256c](https://github.com/jeffusion/bungee/commit/0e9256cfb176cc262fa56747c20751de8cbf649c))


### Features

* **ui:** redesign logo and add favicon support ([d675797](https://github.com/jeffusion/bungee/commit/d675797e116d6ca20048996b2f1671d9eea30f74)), closes [#4F46E5](https://github.com/jeffusion/bungee/issues/4F46E5) [#0D9488](https://github.com/jeffusion/bungee/issues/0D9488)


### BREAKING CHANGES

* **failover:** Configuration structure changed from:
  - failover.requestTimeoutMs → timeouts.requestMs
  - failover.connectTimeoutMs → timeouts.connectMs
  - failover.recoveryTimeoutMs → failover.recovery.probeTimeoutMs

Migration is handled automatically via config-migrations framework.

Closes: <issue-number>

## [3.3.1](https://github.com/jeffusion/bungee/compare/v3.3.0...v3.3.1) (2026-05-04)


### Bug Fixes

* **gemini:** repair thought signature handling ([8b364c4](https://github.com/jeffusion/bungee/commit/8b364c4bd378f920aea1274a5578fd89bf277aac))
* **llms:** align anthropic openai parity ([43f79a6](https://github.com/jeffusion/bungee/commit/43f79a6cbdb7a7a0811372818f1d15c791959363))

# [3.3.0](https://github.com/jeffusion/bungee/compare/v3.2.1...v3.3.0) (2026-04-13)


### Bug Fixes

* **ai-transformer:** stop injecting stream_options during anthropic conversion ([8c0df80](https://github.com/jeffusion/bungee/commit/8c0df80b6660cacd5d2cab1b3df44358730d2c87))
* **build:** rewrite built plugin manifest entrypoints ([73796c6](https://github.com/jeffusion/bungee/commit/73796c629cd7054629e797c2c5bf2a811272bee9))
* **ci:** add build:llms step before running tests ([8feb1b7](https://github.com/jeffusion/bungee/commit/8feb1b77b99e2422ffa4a21b9d6fc8fa79ab79f7))
* **ci:** add build:llms step to release workflow ([57c85d7](https://github.com/jeffusion/bungee/commit/57c85d7a971f61abddafd4de635adb0caa459882))
* **core:** limit dev plugin discovery to project plugins ([aa44903](https://github.com/jeffusion/bungee/commit/aa449032e7a56b0c6d386827f5f7a888516ca9ab))
* **core:** load named plugins from cached manifests ([58ac632](https://github.com/jeffusion/bungee/commit/58ac6320b26ad6be7752a76c203efee8f3cc57a0))
* **core:** share editor model catalogs across workers ([b8a4347](https://github.com/jeffusion/bungee/commit/b8a43477846e1dde7e5ba2e646f523475a392c5e))
* **i18n:** add missing common.select translation key ([12d3970](https://github.com/jeffusion/bungee/commit/12d3970ff04af3495b802bb37e9defd64671f431))
* **test:** isolate plugin-editor-models from CI auth config ([01e3e9f](https://github.com/jeffusion/bungee/commit/01e3e9fe34fefffd73e957b70ae05944c3e60383))
* **token-stats:** keep streaming token tracking side-effect free ([34e18fb](https://github.com/jeffusion/bungee/commit/34e18fbc39207d5b6e03ecbca523bac43a4b2b1a))
* **ui:** localize dynamic plugin form copy ([f80b067](https://github.com/jeffusion/bungee/commit/f80b067242f27d2816e636f0954fbfa61e890f61))
* **ui:** restore plugin metadata translations ([447f94b](https://github.com/jeffusion/bungee/commit/447f94bb22a7b0500837dae2d20ab55ceb2da799))
* **ui:** translate plugin detail and editor metadata ([50e021a](https://github.com/jeffusion/bungee/commit/50e021a007f25a6ceeff0b6e6114bd31dcadfde9))


### Features

* **core:** add multi-worker plugin convergence ([9a0dc36](https://github.com/jeffusion/bungee/commit/9a0dc362ffc21253653292cbd3239d07dff0f8fa))
* **core:** add plugin artifact contract validation ([e10ce2d](https://github.com/jeffusion/bungee/commit/e10ce2d98b8ed89f7b708bd950c6ec25de067fcc))
* **core:** add plugin runtime orchestrator ([71ea3de](https://github.com/jeffusion/bungee/commit/71ea3de7417d44d202febf4c490293da58089cec))
* **core:** add plugin runtime state machine ([47e3295](https://github.com/jeffusion/bungee/commit/47e3295c7266160ded9edec16ccd7df022093ed1))
* **core:** enforce scoped plugin rollback semantics ([0591b4e](https://github.com/jeffusion/bungee/commit/0591b4ef9764dcd7324ba462e5abb9aa6df55cf5))
* **core:** finalize plugin hooks after stream completion ([a1566f6](https://github.com/jeffusion/bungee/commit/a1566f6e5c1dba000347f91c3c62bf35643f7edf))
* **core:** gate sandbox plugin assets by runtime state ([1f6078a](https://github.com/jeffusion/bungee/commit/1f6078a36a283229cccb16567a6518805b2c3719))
* **core:** reconcile plugin API control plane ([e52295d](https://github.com/jeffusion/bungee/commit/e52295d7b2bde04406aafc1f90cfc9aaa7141005))
* **llms:** add canonical token accounting primitives ([38310bd](https://github.com/jeffusion/bungee/commit/38310bd394e5f39ee92a0936c3a06636bf0f65b3))
* **model-mapping:** manual catalog management with searchable UI ([6dc2ffb](https://github.com/jeffusion/bungee/commit/6dc2ffbc504935ebe95dddd92cd51720a877ed06))
* **plugins:** migrate built-in plugin manifests to vnext ([6959fbf](https://github.com/jeffusion/bungee/commit/6959fbfdabaee30c5450d005a5f51dbd6a54b4e4))
* **token-stats:** add v2 aggregate stats pipeline ([ef799c8](https://github.com/jeffusion/bungee/commit/ef799c8cb0b825386f10506572a4f34ab43e6a42))

## [3.2.1](https://github.com/jeffusion/bungee/compare/v3.2.0...v3.2.1) (2026-04-08)


### Bug Fixes

* **release:** gracefully skip already published versions ([6a6d3c5](https://github.com/jeffusion/bungee/commit/6a6d3c599e8de32beb212911d378f828d1c10176))

# [3.2.0](https://github.com/jeffusion/bungee/compare/v3.1.0...v3.2.0) (2026-04-08)


### Bug Fixes

* **model-mapping:** support Gemini URL path model mapping ([6aeef57](https://github.com/jeffusion/bungee/commit/6aeef5772daf395132b874a422127acad37f4af6))
* **plugins:** enforce reasoning_content on assistant tool calls ([c88c481](https://github.com/jeffusion/bungee/commit/c88c481b471a22c54e90d50320ab15de08718ae2))
* **plugins:** fill reasoning_content for array-based tool calls ([b5463f5](https://github.com/jeffusion/bungee/commit/b5463f5d258ee50913343da5c2a8b7e141efd70b))
* **test:** add missing recoveryAttemptCount to mock upstream helpers ([077a60d](https://github.com/jeffusion/bungee/commit/077a60d40f1ef8dbd3fb3d7219ea2cf6ff9a901e))
* **ui:** restore sticky session editor and retry rule validation ([ae44c17](https://github.com/jeffusion/bungee/commit/ae44c170f7b789d3ff74b9e30525eb74b257abd2))


### Features

* **core:** add sticky routing and responses guard ([56a7521](https://github.com/jeffusion/bungee/commit/56a7521001de2a3c8c9c79dceda959cdb9423fc0))
* implement exponential backoff for unhealthy upstream recovery ([af0ad86](https://github.com/jeffusion/bungee/commit/af0ad86af742726de830b5c656f7a4582b8c5dc8))
* **model-mapping:** add standalone plugin and strict row filtering ([950a617](https://github.com/jeffusion/bungee/commit/950a617bd6ed08b70e8650da15359a473f3a6ac5))
* **plugins:** unify OpenAI responses/messages chat compatibility ([3a4fcb1](https://github.com/jeffusion/bungee/commit/3a4fcb179ac4a321d74b60fd293315f11b997ea6))

# [3.2.0](https://github.com/jeffusion/bungee/compare/v3.1.0...v3.2.0) (2026-03-28)


### Bug Fixes

* **plugins:** enforce reasoning_content on assistant tool calls ([c88c481](https://github.com/jeffusion/bungee/commit/c88c481b471a22c54e90d50320ab15de08718ae2))
* **plugins:** fill reasoning_content for array-based tool calls ([b5463f5](https://github.com/jeffusion/bungee/commit/b5463f5d258ee50913343da5c2a8b7e141efd70b))
* **ui:** restore sticky session editor and retry rule validation ([ae44c17](https://github.com/jeffusion/bungee/commit/ae44c170f7b789d3ff74b9e30525eb74b257abd2))


### Features

* **core:** add sticky routing and responses guard ([56a7521](https://github.com/jeffusion/bungee/commit/56a7521001de2a3c8c9c79dceda959cdb9423fc0))
* **model-mapping:** add standalone plugin and strict row filtering ([950a617](https://github.com/jeffusion/bungee/commit/950a617bd6ed08b70e8650da15359a473f3a6ac5))
* **plugins:** unify OpenAI responses/messages chat compatibility ([3a4fcb1](https://github.com/jeffusion/bungee/commit/3a4fcb179ac4a321d74b60fd293315f11b997ea6))

# [3.1.0](https://github.com/jeffusion/bungee/compare/v3.0.0...v3.1.0) (2026-03-26)


### Features

* **plugins:** add openai-messages-to-chat compatibility plugin ([76c0175](https://github.com/jeffusion/bungee/commit/76c01751c27ea5095dde4fab901672739e6631c7))

# [3.0.0](https://github.com/jeffusion/bungee/compare/v2.4.0...v3.0.0) (2026-03-25)


### Bug Fixes

* **ai-transformer:** correct Gemini countTokens request format ([fea0faf](https://github.com/jeffusion/bungee/commit/fea0faf0e235f76a6277cac3e8cc673391fe67f5))
* **ai-transformer:** enforce strict mapping and reactive config visibility ([6ac7afb](https://github.com/jeffusion/bungee/commit/6ac7afb5cf11bcf14bca9681a10d990ce79c0fe0))
* **ai-transformer:** harden tool conversion edge cases ([bcd47c1](https://github.com/jeffusion/bungee/commit/bcd47c15f891f9bf965e78403bf7ea393e498458))
* **ai-transformer:** preserve OpenAI reasoning as Anthropic thinking ([28699be](https://github.com/jeffusion/bungee/commit/28699be476d5e8576b10d63d73f354da19f30ac9))
* **core:** fix plugin isolation for upstreams with identical targets ([afa5d68](https://github.com/jeffusion/bungee/commit/afa5d6825827913ce56d4d5633e72ff55bedfa6d))
* **core:** isolate scoped plugin init config across upstream scenarios ([c90ea9a](https://github.com/jeffusion/bungee/commit/c90ea9a8ae209681524e3d99e0b60020cb91d9fb))
* **core:** prioritize custom plugin resolution and normalize upstream ids ([196982d](https://github.com/jeffusion/bungee/commit/196982d807d5832446db5f09277a603dabaad616))
* **i18n:** add missing common.yes and common.no translations ([0590e07](https://github.com/jeffusion/bungee/commit/0590e07b30c3154b2be910ad6c379a256e7d68c6))
* **plugins:** initialize ScopedPluginRegistry and improve timeline accuracy ([670419f](https://github.com/jeffusion/bungee/commit/670419ffbd33020433ae13660c2219aa07366243))
* **plugins:** isolate upstream plugin scope and refactor token-stats v2.0 ([92d218e](https://github.com/jeffusion/bungee/commit/92d218ee5a4cc823559fd407bd4ef9e2f7d87a4d))
* **plugins:** make anthropic sanitizer fully opt-in and tighten config preview visibility ([1cb78a3](https://github.com/jeffusion/bungee/commit/1cb78a3c8610ec766113942affad632578e7add7))
* **release:** migrate npm publishing to trusted publishing ([f9d5240](https://github.com/jeffusion/bungee/commit/f9d524069d2f5950dffd3e45c0e56680d004cd2e))
* **ui:** track smart-input data files for CI builds ([28251c0](https://github.com/jeffusion/bungee/commit/28251c00c6cd2977f07e54f700be6bc8d195c0fb))
* **upstream:** use array index as upstream runtime identifier ([1d158e2](https://github.com/jeffusion/bungee/commit/1d158e2453596f2a64a27f633683d6511b5a64ec))


### Code Refactoring

* **plugins:** externalize built-in plugins and implement precompiled hooks ([c5886fe](https://github.com/jeffusion/bungee/commit/c5886fef6775fadee1f80890200a710947a52f23))


### Features

* **core:** enhance plugin system with path params, permissions declaration, and UI asset build ([4cb2fab](https://github.com/jeffusion/bungee/commit/4cb2fabea6d2f398a06b08666e790df0b052d9c7))
* **health-check:** add custom headers and query parameters support ([3b1fe33](https://github.com/jeffusion/bungee/commit/3b1fe33cf6af82da80f1ade193f8e7dd83cbf2cd))
* **health-check:** add POST request body support and optimize failover ([ea65813](https://github.com/jeffusion/bungee/commit/ea6581362b93cd43684bc7c075e245bb0ca3ed9a))
* **logs:** persist SSE stream logs and upgrade structured body viewer UX ([530f98f](https://github.com/jeffusion/bungee/commit/530f98f05e22ce158022328c648439ba8591eb97))
* **plugins:** add anthropic filter error tool results plugin ([a656e26](https://github.com/jeffusion/bungee/commit/a656e26f8d15b2c95ddd36ca1ed600f82e20cee4))
* **plugins:** add anthropic tool name transformer with request/response stream fixes ([8b2fea0](https://github.com/jeffusion/bungee/commit/8b2fea07fe26bec5dfa6e2ae497033ad88f8c262))
* **plugins:** add virtual field transform system for dynamic forms ([ed65c97](https://github.com/jeffusion/bungee/commit/ed65c975e5bf7f63897f647012e6e59a4b0b2d0f))
* **ui:** add smart form input component system ([e10137c](https://github.com/jeffusion/bungee/commit/e10137cc87377d86f530db71cfcc983ff4659a1b))
* **ui:** establish comprehensive design system and component showcase ([64134da](https://github.com/jeffusion/bungee/commit/64134dae69948276e197e06c3b2f2b4eb1a1db4b))
* **upstream:** add condition expression support for dynamic upstream filtering ([226f37b](https://github.com/jeffusion/bungee/commit/226f37b49554978eebcaca47f5614ea5498785b2))


### BREAKING CHANGES

* **plugins:** Built-in plugins are now external and must be installed
separately or placed in the plugins/ directory.

# [2.4.0](https://github.com/jeffusion/bungee/compare/v2.3.1...v2.4.0) (2025-12-05)


### Features

* **ui:** add inline editing for upstream priority and weight in modal ([4ca6996](https://github.com/jeffusion/bungee/commit/4ca699607cca63caa968d49edb40d78c5ede179f))
* **ui:** add platform-aware keyboard shortcuts and fix accessibility warnings ([3d88c76](https://github.com/jeffusion/bungee/commit/3d88c7617f3f6c54be4b56831f5720ac023c8996))

## [2.3.1](https://github.com/jeffusion/bungee/compare/v2.3.0...v2.3.1) (2025-12-01)


### Bug Fixes

* **build:** resolve circular dependency in code splitting ([f1c8cfe](https://github.com/jeffusion/bungee/commit/f1c8cfe51983fae852985ee23832dc9562e3311d))

# [2.3.0](https://github.com/jeffusion/bungee/compare/v2.2.0...v2.3.0) (2025-12-01)


### Features

* **core,ui:** add query parameter transformation support ([59d1939](https://github.com/jeffusion/bungee/commit/59d19396e263f63b3213557928f7152b37fe25ec))
* **core:** add dynamic plugin loading support for Docker deployment ([fbcf41d](https://github.com/jeffusion/bungee/commit/fbcf41d3512810b6be0bf275385ae3c2d5106810))
* **ui:** enhance route card UI and fix modal z-index issues ([b304da3](https://github.com/jeffusion/bungee/commit/b304da35fbfd0b997c72920b53ce453e5adea850))
* **ui:** enhance route editor UI/UX with comprehensive improvements ([9b920c4](https://github.com/jeffusion/bungee/commit/9b920c400539a1fd2dc3db820e4a26ff6f4a6231))
* **ui:** merge search and refresh areas into unified responsive action bar ([a2a98c2](https://github.com/jeffusion/bungee/commit/a2a98c23f9b1a219c5ab86c87370985df37fcd2a))
* **ui:** refactor logs page filter UI to dropdown + chips design ([b7d4d86](https://github.com/jeffusion/bungee/commit/b7d4d8646fbd7e31ad730d6720d701fb7d65e1f1))

# [2.2.0](https://github.com/jeffusion/bungee/compare/v2.1.0...v2.2.0) (2025-11-25)


### Bug Fixes

* **ui:** fix chart sync race condition on page navigation ([912113e](https://github.com/jeffusion/bungee/commit/912113e8605a62fa27f73ae9bfbfe6f56244166b))
* **ui:** improve chart grid visibility in light mode ([76fd164](https://github.com/jeffusion/bungee/commit/76fd164d8bc4bd5da2eb790ef8bb56b9befdd5c0))


### Features

* **ui:** add chart synchronization and improve no-data display ([b07e8e9](https://github.com/jeffusion/bungee/commit/b07e8e94b6501fb8671827b6fa5aa9332411cae9))
* **ui:** add unified upstream stats API and improve chart interactions ([8b09a9c](https://github.com/jeffusion/bungee/commit/8b09a9c4a6cd424d6f3eff57d050f14f896d43b4))

# [2.1.0](https://github.com/jeffusion/bungee/compare/v2.0.0...v2.1.0) (2025-11-12)


### Features

* **ci:** optimize CI workflow and add binary release support ([ebf9bb6](https://github.com/jeffusion/bungee/commit/ebf9bb6fc831eb775c92098dcc03cb542c44c96a))
