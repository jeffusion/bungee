# 创建插件

本指南帮助仓库开发者创建、编译并启用一个仅修改请求头的 scoped 插件。先安装[开发环境](development.md)，了解[插件 API](../reference/plugin-api.md)；需要 UI 时先读取[设计规范](../../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md)。

## 创建插件

1. 建立 `plugins/example-header/manifest.json`：

```json
{
  "name": "example-header",
  "version": "1.0.0",
  "schemaVersion": 3,
  "artifactKind": "runtime-plugin",
  "main": "server/index.ts",
  "runtimeScope": "scoped",
  "capabilities": ["hooks", "dynamicRuntimeLoad"],
  "uiExtensionMode": "none",
  "engines": { "bungee": "^6.0.0" },
  "configSchema": []
}
```

`runtimeScope` 缺省为 `scoped`。`configUpdate` 缺省为 `static`：任何配置发布都替换 worker 进程。仅无状态 worker hook 插件可显式声明 `"configUpdate": "dynamic"`，此时若该插件自身的激活、绑定、选项与作用域均未变化，可随其他纯配置变更原地热切换；含 `control`、`ingress`、`management`、`services`、`endpointProviders` 或 `requestLogging` 的插件不能声明 `dynamic`。

2. 建立 `plugins/example-header/server/index.ts`：

```ts
import { definePlugin, type Plugin, type PluginBodyRequirements, type PluginHooks } from '@jeffusion/bungee-core/plugin';

export default definePlugin(class implements Plugin {
  static readonly name = 'example-header';
  static readonly version = '1.0.0';

  bodyRequirements(): PluginBodyRequirements {
    return { request: 'none' };
  }

  register(hooks: PluginHooks): void {
    hooks.onBeforeRequest.tapPromise('example-header', async context => {
      context.headers['x-example-header'] = 'active';
      return context;
    });
  }
});
```

此插件不读取正文。`onBeforeRequest` 是瀑布 Hook，必须返回上下文；不要实现一个同名直接方法来代替注册。

3. 在仓库根构建：

```bash
bun run build
```

构建工具编译 server/control/ingress 入口并输出到 `packages/core/dist/plugins/`，发行 manifest 指向编译后的文件。检查构建成功、目标目录含 manifest 与 index.js，再启动独立开发实例。

4. 在插件中心启用 example-header，并在一条开发路由绑定它。全局 activation 与路由 binding 的 enabled 分别控制可用性和执行范围。
5. 保存后确认实际服务 revision 已切换。向受控上游发送请求，确认上游收到 `x-example-header: active`，响应仍可完整读取。验证时使用开发路由，不把生产返回 200 作为插件执行证明。

## 添加配置和业务能力

如果功能只适用于部分资源，用 `bindingScopes` 声明实际支持的作用域（`route`、`service` 或 `upstream`）。插件面板据此筛选候选，配置编译时也会拒绝越界绑定。

配置需要独立页面时，声明 `bindingConfigMode: "settings-page"` 和明确的静态设置入口。设置页按作用域查询参数和稳定资源 ID 定位绑定；应能处理已保存但未启用、没有参数的待配置绑定。校验通过后在同一绑定写入参数并启用，移除时只删除当前资源的绑定。字段约束见[插件 API](../reference/plugin-api.md)。

构造器接收 binding options；在 manifest 的 `configSchema` 定义字段，静态 `configSchema` 与其保持一致。用 `configConstraints` 声明跨字段约束：例如 [LLM 协议适配器 manifest](../../plugins/llm-protocol-adapter/manifest.json) 用 `allowed-tuples` 列出支持的源、目标协议组合。宿主校验配置，不能用 UI 表单校验替代服务端校验。

需要正文时根据 method、路径和功能声明 json-read/json-write；响应读取使用 bodyHandle，流转换使用 SSEEnvelope。完整边界见[正文契约](../reference/plugin-api.md#正文与-sse)。

需要跨插件能力时，声明 dependencies 与 services，再通过服务句柄消费；参考 [model-mapping](../../plugins/model-mapping/server/index.ts)。需要持久业务状态时添加 control entry，通过异步 durableState 做 CAS；需要幂等外部操作时采用命令日志及结果查询，不用普通 KV 模拟原子账本。

API、管理登录和 UI 贡献均需 manifest 声明。管理登录与一次性初始化由选中的 provider 组件实现，见[登录与初始化组件契约](../reference/plugin-api.md#管理认证登录界面)。原生导航页通过 `contributes.navigation` 引用 `ui.components` 中声明的组件；设 `layout: "standalone"` 可让该导航页在管理外壳内独立显示，不套用插件详情页布局。参考[请求日志 manifest](../../plugins/request-logs/manifest.json)；绑定到路由、服务或上游的插件通过 `contributes.settings` 与 `nativeSettingsComponent` 提供原生配置页，参考 [Antigravity Router manifest](../../plugins/agy-router/manifest.json)；要贡献仪表板原生卡片，参考 [LLM TPS manifest](../../plugins/llm-tps/manifest.json) 的 `nativeWidgets`。API 权限由宿主门禁执行；声明不能将第三方 JavaScript 代码变成沙箱。

需要把插件管理的账号等资源作为 Route / Service 的上游端点提供时，在 `contributes.endpointProviders` 声明端点提供方。每个提供方包含 `id`、`label`、`listEndpoints` 和按 `profile` 组织的 `origin` 与 `credentialPolicy`，可选 `icon` 与 `managePath`。`listEndpoints` 引用 `contributes.api` 中已声明的 GET control handler（返回 `{ items: [{ ref, label, profile, available, ... }] }`），`managePath` 必须指向该插件已声明的导航或设置页，不能另写 API 路径。`credentialPolicy` 限定精确 HTTPS Origin、请求路径、方法和允许的凭据头。宿主按 `endpoint.provider` 四元组 `{ plugin, provider, profile, ref }` 实例化插件并获取凭据；`ref` 对宿主不透明，由插件自行解析。声明 `endpointProviders` 的插件不能再作为普通中间件绑定到 Route / Service / Endpoint（`bindingScopes` 为空），同一端点也不能同时绑定该插件。参考 [ChatGPT OAuth manifest](../../plugins/chatgpt-oauth/manifest.json) 及其[使用指南](../../plugins/chatgpt-oauth/README.md)。

## 调试与结果确认

- 使用公开 SDK 的 logger，记录插件名、scope 与请求 ID，不输出凭据或完整正文。
- `init` 获取能力，构造器保持无异步副作用；`reset` 清理请求状态，`onDestroy` 释放资源。
- 单测通过实际 Hook 调用验证返回值及修改，不能直接调用不存在的 plugin.onRequest。
- 检查初始化、依赖和发布失败日志。已提交版本与 serving 版本不同，说明运行发布尚未完成；不要继续写入试图掩盖问题。
- 隔离环境的构建、浏览器与真实进程验证入口见[开发指南](development.md)。

典型实现：[model-mapping](../../plugins/model-mapping/server/index.ts)、[LLM 协议适配器](../../plugins/llm-protocol-adapter/server/index.ts)、[控制面账户插件](../../plugins/user-auth/server/control.ts)。
