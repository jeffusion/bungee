# Antigravity 模型路由

`agy-router` 在 Antigravity CLI 的 Google 账号模式下，把 Bungee 的模型添加到客户端列表，或为指定的原生模型 ID 配置替代目标。客户端使用 `CLOUD_CODE_URL` 连接入口。账号、额度和未绑定的原生模型请求继续发往 Google Cloud Code。未绑定模型的生成请求和 SSE 保留原有字节。

## 接入

1. 创建入口路由，将上游配置为原版 CLI 账号对应的 Cloud Code origin。个人账号使用 `https://daily-cloudcode-pa.googleapis.com`。使用专用实例的根路由即可保留 Cloud Code 路径。
2. 在「插件管理」启用 `agy-router`，打开「Antigravity 模型路由 → 设置」，选中入口路由。在「模型绑定」里选择新增模型或替换原生模型，再选择上游模型、转发路由或服务及目标协议。目标可以接收 Chat Completions、Gemini GenerateContent 或 Responses，提供商凭据由目标配置管理。Responses 使用 HTTP SSE，网关在目标基址后拼接 `/responses`，公共 OpenAI API 的目标基址需包含 `/v1`。
3. 核对转发预览后保存。如果所选路由上的插件绑定已禁用，设置页会提示保存将重新启用；未修改配置时可点击「启用并保存」，修改后保存也会重新启用该绑定。模型绑定仅对所选入口路由生效；清空并确认移除会解除该路由的插件绑定。把示例地址换成 Bungee 入口地址，使用已登录 Google 的原版 CLI 验证模型列表，再选择配置的模型发起生成。

```bash
CLOUD_CODE_URL=http://127.0.0.1:8088 agy models
CLOUD_CODE_URL=http://127.0.0.1:8088 agy --model agy-ext-example
```

新增模型会自动分配 `agy-ext-*` ID，上例使用的是 `agy-ext-example`。替换时输入 `agy models` 中区分大小写的原生模型 ID。目录保留该 ID 和所在位置，生成请求按绑定转给 Bungee。同一个客户端 ID 只能绑定一次。目录中找不到替换 ID 时不会追加条目。

每个提供给 AGY 的模型都会携带 `iconDetails`，包括新增模型、替换模型和思考档位变体。插件优先使用高级设置中的显式图标，其次按上游模型名和单厂商提供商自动匹配内置彩色品牌图标，无法识别时默认使用 Gemini 图标。模型绑定编辑器和路由配置展示会同步显示图标；清空显式图标即可恢复自动识别。图标只影响目录和界面展示，不改变上游模型或路由。

从模型目录选择上游时，插件会填入显示名称和上下文窗口，并按提供商、模型和接收协议自动发布可用的思考档位。用 `agy models` 查看档位对应的完整模型 ID，也可以对分组使用 `--effort`。显式绑定优先占用同名 ID。替换原生档位时，插件会从原生分组目录移除该档位的声明，并保留可直接调用的完整模型 ID。替换目标的档位列在该 ID 后。手动输入模型或目录没有可用档位时，客户端只显示一个条目。缺少目录上下文时，填写该模型实际支持的窗口。

在模型绑定里勾选「可作为规划者」或「可作为执行者」，可将该模型及其可用档位加入原版 CLI 的对应角色列表。两个选项默认关闭。Google 账号需已开启 Orchestrator 模型选择，原有候选和默认模型仍由 Google 和客户端提供。

模型目录提供输出上限时，插件按该值发布，最大值受目录上下文和绑定上下文限制。手动填写模型或目录缺少输出上限时，插件以绑定上下文作为输出上限。

已绑定的转发目标不可用时，生成请求报错。移除绑定后，原生 ID 恢复发往 Google；已删除的 `agy-ext-*` 模型如果仍被客户端缓存，生成请求返回 `agy_router_unknown_model`。

外部模型报错时，插件会在原有错误提示后附上可安全显示的上游详情。无法及时读取或脱敏时，返回通用提示。

## 路由与凭据

- 访问控制按客户端命中的入口路由生效。将转发目标路由设为受保护只限制对该目标路由的直接外部访问，不影响经由入口路由的 `agy-router` 内部转发；入口 Key 无需额外绑定目标路由。Google 账号模式通过 `Authorization` 传递 Google Bearer，若入口受 Bungee Key 保护，默认 Bearer 提取也读取该请求头；需要同时保留 Google Bearer 时，为 Bungee Key 配置不同的[路由提取来源](../../docs/architecture/access-control.md#路由保护与-key-授权)。
- 原生请求保留 Google Bearer，目标必须是 HTTPS 的 Google Cloud Code origin。本机 HTTP 回环上游可用于受控测试。入口路由的请求规则应保持原生正文和凭据。
- Bungee 模型分支会移除客户端的请求头和查询串，并拆开 Cloud Code 请求。路由或服务随后注入该上游的独立凭据。
- 注入模型时，插件按需关闭 Cloud Code 实验响应中的直连迁移开关，供生成留在代理链路上。Cloud Code 是客户端内部协议，升级 `agy` 后需要复核目录、模型选择和流式终态。

Chat 和 Responses 转换支持文本和可映射的函数工具。Responses 请求提供完整历史，并发送 `store: false`。选择模型档位后，Chat 请求写入 `reasoning_effort`，Gemini 请求写入 `thinkingLevel`，Responses 请求写入 `reasoning.effort`。请求规则和故障切换可以改写出站模型和档位。配置者负责选择目标支持的参数。AGY 传入的档位配置不一致、推理配置无法映射或历史无法转换时，插件会报错。Gemini 目标使用共享 Gemini SSE 解析，保留可识别的原生数据。切换上游时，建议用新会话避免把提供商专属的历史签名带到另一条链路。

Responses 回包中的可读推理摘要映射为 AGY 的思考内容。转换在输出时省略上游的加密推理和原始推理字段，正文、函数调用和终态继续按 Gemini 协议发送。此行为参考 [CLIProxyAPI 的 Codex 到 Gemini 转换](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/translator/codex/gemini/codex_gemini_response.go)。

Cloud Code 请求封套、模型目录和流式响应形状参考 [AGY Lab](https://github.com/Fanch-hui/agy-lab/tree/c935d28863304d93ded07459263477c57fdd2a0e)。


## 图标来源

内置品牌矢量图标参考 [@lobehub/icons-static-svg](https://github.com/lobehub/lobe-icons/tree/master/packages/static-svg)（MIT）与 [AGY Lab](https://github.com/Fanch-hui/agy-lab)。
