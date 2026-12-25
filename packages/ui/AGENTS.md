# 管理 UI 开发

遵循[根指引](../../AGENTS.md)。触及本包、插件原生组件或管理根下 HTML 前，读取[工业设计规范](docs/INDUSTRIAL_DESIGN_SYSTEM.md)。

- 使用单一深色工业主题、橙色强调和现有设计 token。
- 基础交互采用 `src/components/ui/`；工业语义组件采用 `src/components/industrial/`；业务组件归 `src/components/domain/`，布局归 `shell/`。禁止恢复已删除的 Nx、表单和输入兼容包装层。
- 新增及修改组件使用 Svelte 5 runes、事件属性和 snippets；响应式翻译计算必须先检查 `$isLoading`。
- 重复结构由共享组件拥有；样式由组件隔离。新增或修改全局样式必须先按规范记录明确例外并审查，禁止刷新样式基线掩盖失败。
- 所有操作反馈（如保存、删除、复制、切换等）仅允许使用操作组件自身动态反馈（如按钮图标或加载态变化）或右上角全局消息提示（`$stores/toast` 的 `toast.show`）；未经用户明确授权，禁止使用页面内元素（横幅、提示条、占位块等）呈现操作反馈。
- 修改 UI 行为后按设计规范完成页面交互、控制台错误和截图的人工审查。
- 原生组件注册表由 `bun run generate:widgets` 生成，不手改生成入口。

| 任务 | 按需读取 |
| --- | --- |
| 组件、布局与样式 | 设计规范相应章节、组件源码、`/#/design` |
| 插件组件 | 目标插件 manifest、README、[插件参考](../../docs/reference/plugin-api.md) |
| UI 验收 | 设计规范 §8 的人工审查清单 |
| 文档或工具 | [documentation](../../.agents/skills/documentation/SKILL.md) 或 [scripts](../../.agents/skills/scripts/SKILL.md) |
