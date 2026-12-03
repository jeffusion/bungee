# Antigravity 模型路由

`agy-router` 在 Antigravity CLI 的 Google 账号模式下，把 Bungee 的模型添加到客户端模型列表。客户端使用 `CLOUD_CODE_URL` 连接入口。账号、额度和原生模型请求继续发往 Google Cloud Code，原生生成的请求正文和 SSE 保留原有字节。

## 本机接入

1. 让 Bungee 公开入口监听回环地址，例如 `HOST=127.0.0.1`。使用本机专用实例，不通过其他反向代理公开该入口。
2. 启用 `agy-router`，在入口路由添加插件。入口上游配置为原版 CLI 账号对应的 Cloud Code origin。个人账号使用 `https://daily-cloudcode-pa.googleapis.com`。使用专用实例的根路由即可保留 Cloud Code 路径。
3. 在插件的「模型绑定」里添加别名、上游模型 ID、上下文窗口、目标路由或服务及目标协议。目标可以接收 Chat Completions 或 Gemini GenerateContent，提供商凭据由目标配置管理。
4. 使用已登录 Google 的原版 CLI 验证模型列表，再选择新增模型发起生成。若 Bungee 端口不同，请替换示例地址。

```bash
CLOUD_CODE_URL=http://127.0.0.1:8088 agy models
CLOUD_CODE_URL=http://127.0.0.1:8088 agy --model agy-ext-example
```

别名 `example` 在客户端显示为模型 ID `agy-ext-example`。插件在 Google 返回的目录中追加绑定，保留原生条目与默认模型。移除的绑定若仍被客户端缓存，生成会返回 `agy_router_unknown_model`。清空模型绑定后，Google 请求继续透传。

## 路由与凭据

- 入口使用 ingress 验证过的连接对端，仅放行回环客户端并拒绝带 `Origin` 的请求。入口保持本机专用，避免其他反向代理把外部客户端呈现为回环连接。
- 原生请求保留 Google Bearer，目标必须是 HTTPS 的 Google Cloud Code origin。本机 HTTP 回环上游可用于受控测试。入口路由的请求规则应保持原生正文和凭据。
- Bungee 模型分支会移除客户端的请求头和查询串，并拆开 Cloud Code 请求。路由或服务随后注入该上游的独立凭据。现有 `key-access` 的 Bearer 认证与 Google 账号模式共用 `Authorization` 头，入口应依靠本地连接限制。
- 注入模型时，插件按需关闭 Cloud Code 实验响应中的直连迁移开关，供生成留在代理链路上。Cloud Code 是客户端内部协议，升级 `agy` 后需要复核目录、模型选择和流式终态。

Chat 转换支持文本和可映射的函数工具。显式 Gemini 推理配置、不可转换的历史会被拒绝。Gemini 目标使用共享 Gemini SSE 解析，保留可识别的原生数据。切换上游时，建议用新会话避免把提供商专属的历史签名带到另一条链路。

Cloud Code 请求封套、模型目录和流式响应形状参考 [AGY Lab](https://github.com/Fanch-hui/agy-lab/tree/c935d28863304d93ded07459263477c57fdd2a0e)。
