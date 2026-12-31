# pi-turnflow

将 [omp-turnflow](https://github.com/Xeltra233/omp-turnflow) 的轮数与体积保护移植到 Pi。模型回复轮数超限时压缩当前会话；服务明确要求另开会话时，关联旧会话并继续一次。也可以按供应商开启请求前折叠。

## 加载

适配 `@earendil-works/pi-coding-agent` 1.10.0。直接从 GitHub 安装：

```powershell
pi install git:github.com/Xeltra233/pi-turnflow
```

重启 Pi 或输入 `/reload`，然后用 `/turnflow` 配置。以后用 `pi update git:github.com/Xeltra233/pi-turnflow` 单独更新，卸载用 `pi remove git:github.com/Xeltra233/pi-turnflow`。

### 从本地源码加载（可选）

Pi 提供运行时依赖，使用插件不需要在源码目录执行 `npm install`。在插件目录中临时试用：

```powershell
pi -e .
```

在其他项目使用时，把 `.` 换成插件目录的绝对路径。希望每次启动都加载，可在插件目录运行：

```powershell
pi install .
pi list
```

本地安装引用源码目录，不复制文件；保留该目录。卸载用 `pi remove .`，然后重启 Pi。不要同时安装又用 `-e` 加载另一份。

## 会话体积救援

上传图片、粘贴长文本后连「继续」都发不出去时，输入 **`/turnflow rescue`**。终端显示本地估算和可用操作；无需再发一条消息，恢复旧会话后也能用。估算只统计消息中的文字和图片，不是服务商的实际请求大小。

收到明确的请求体积或图片上限错误（如 HTTP 413）后，插件等宿主处理完，再尝试精简已完成交互中的图片及超过 8 KiB 的工具输出。只在有可精简内容时继续一次，不自动删当前上传，不自动另开会话。仅上下文长度、普通 400 或粘贴错误日志不触发。普通聊天不按固定大小截断。

| 命令 | 操作 |
| --- | --- |
| `/turnflow rescue status` | 仅查看估算和隔离状态，不发送 |
| `/turnflow rescue history` | 手动精简已完成的历史并继续 |
| `/turnflow rescue isolate` | 隔离当前分支的用户图片、工具图片和大工具输出，保留文字继续 |
| `/turnflow rescue batch 2` | 本次只带最近一次上传中的第 2 张；按需改序号，逐张发送 |
| `/turnflow rescue compress` | 本次带最近一组图片的压缩预览；无法减小时不发 |
| `/turnflow rescue file` | 将超过 8 KiB 的最长用户输入写入系统临时目录，发送本地路径供分段读取；结束后可自行删除提示中的文件 |
| `/turnflow rescue new` | 新建关联会话，只发送最多 24 KiB 的文字摘录及续接提示，优先保留首末用户输入和摘要；不带原图、工具正文或错误日志 |
| `/turnflow rescue restore` | 解除当前分支的隔离，不发请求；之后可能再次超限 |

隔离只影响模型请求，原始消息不改写；存档会记录隔离标记，重启后仍生效。逐张和压缩操作也会隔离其他图片及大工具输出，预览只供本次回复使用。带「继续」或发送材料的操作会启动模型请求，可能计费。轻量交接不是完整摘要，关键材料缺失时请重新提供。

## 按供应商设置

在终端输入 `/turnflow`，选择供应商，再选择本次会话策略或保存跨项目默认值。直接输入以下命令时，未指定供应商就使用当前模型的供应商。

| 命令 | 作用 |
| --- | --- |
| `/turnflow status` | 查看策略来源和最近一次估算的折叠前后轮数 |
| `/turnflow on` | 超过 85 轮时开始折叠，保留最近至少 30 轮 |
| `/turnflow light` | 超过 85 轮时开始折叠，保留最近至少 12 轮 |
| `/turnflow 60 20` | 自定义上限与保留轮数，两个正整数，前者更大 |
| `/turnflow off` | 本会话关闭折叠，仍保留两种错误保护 |
| `/turnflow reset` | 取消本会话覆盖，恢复继承 |
| `/turnflow global pirten 85 40` | 保存 `pirten` 的跨项目默认，也可用 `on` 或 `light` 代替数字 |
| `/turnflow global pirten off` | 移除该供应商的跨项目默认 |
| `/turnflow list` | 查看已保存的全局默认 |
| `/turnflow continue` | 手动从当前分支末尾的累计调用上限错误续接 |

**优先级**：会话设置（含 `off`）> 启动参数（如 `pi --turnflow pirten:85:30` 或 `pi --turnflow pirten`）> 跨项目默认 > 仅报错时保护。切换会话后清除临时设置。供应商按 Pi 的 `ctx.model.provider` 区分大小写匹配，同一供应商下的模型共用；不推断代理网关背后的实际路由。

跨项目默认保存到当前 Pi 配置目录的 `turnflow.json`，默认 `~/.pi/agent/turnflow.json`，跟随 `--agent-dir` 和 `PI_CODING_AGENT_DIR`。只保存供应商和轮数。其他进程切换会话时重新读取。文件损坏时跳过全局默认，不覆盖原文件；并发写入冲突时稍后重试。

## 发出请求前如何折叠

折叠只处理 Pi 的 `context` 请求副本，不改本地记录，不请求摘要模型。按连续的有效助手回复块计轮，工具结果会分隔回复，错误和中止不计入。以 85 / 30 为例，第 86 轮时折叠前 55 轮，到第 139 轮都沿用同一边界，第 140 轮时折叠前 110 轮。摘录本身占一轮。

保留用户输入、已有摘要和近期完整交互。早期助手回复替换为最近 10 段可见文字（每段最多 280 字符）和 16 个工具名称及成败状态，不带思考、工具参数或结果正文。工具调用和结果无法安全配对时保留原请求并提示。折叠不是完整摘要，也无法重置服务端独立计数。

## 超限后的处理

- **回复轮数超限**：只检查实时助手错误的 `errorMessage`，精确匹配 `param=session_turn_limit_exceeded` 或对应 JSON 字段。立即调用 Pi 压缩，避免旧请求自动重试；成功后仅在空闲且没有排队输入时发一次继续消息。压缩沿用 Pi 当前设置，可能产生摘要调用费用。历史太短、摘要失败或取消时不自动重试。普通 400、余额不足、断网、上下文长度错误及聊天里粘贴的日志不触发本插件。
- **累计调用达 100 次**：须有完整的 100 次上限和新开会话提示及匹配的 `invalid_request_error` 错误格式。兼容旧提示和含“跨日不清零，重发也可能计次”的新版提示，支持原版 HTTP 400、`Error Code` 和 Pi 的 HTTP 400 JSON 包装。TUI 和 RPC 在本轮结束后自动新建会话；有存档时通过 `parentSession` 关联原文件，不删除旧会话。续接首个请求再次触顶就停止。
- **交接范围**：以 Pi 当前分支中仍生效的历史为准，带入用户输入、压缩和分支摘要、最近可见回复摘录、工具状态及最多 8 批子任务回报。只摘录成功批次的可见正文，每批最多 4000 字符。不会复制原始错误、子代理私有轨迹、一般工具输出或运行中进程。
- **手动续接**：有未提交的终端草稿、待处理界面提示或排队消息时，先处理再输入 `/turnflow continue`。打开已有会话不会自动触发；可先用 `pi --resume` 选回出错会话。分支末尾已经有新输入或成功回复时不会回到旧错误。若新会话供应商改变，插件不会自动向它发送历史。RPC 客户端自己的本地草稿对 Pi 不可见。
- **子代理**：支持 Pi 官方 `subagent` 示例的结构化工具结果。子任务触顶时提示主会话核对进度并接手，不切换主会话，不自动重跑子任务。Pi 没有 OMP 的通用异步任务快照；其他扩展在 Pi 之外启动的后台任务不在等待或迁移范围内。

## 开发验证

使用 Node.js 22.19+，执行 `npm install` 后运行 `npm test`。测试在隔离配置和临时项目中启动固定版本 Pi CLI，使用本地回环 HTTP 服务检查实际发出的请求、重试、压缩记录和父子会话；不需要真实模型账户。

接口依据：[Pi 扩展生命周期](https://unpkg.com/@earendil-works/pi-coding-agent@1.10.0/docs/extensions.md)、[包加载](https://unpkg.com/@earendil-works/pi-coding-agent@1.10.0/docs/packages.md)、[子代理示例](https://unpkg.com/@earendil-works/pi-coding-agent@1.10.0/examples/extensions/subagent/index.ts)。
