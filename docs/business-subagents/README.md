# 接入一个业务子智能体

把查询和审批插件装进仓库外的项目。在 OpenCode 原生聊天里跑一次查询，再看主智能体如何处理报价和审批。

接入自己的接口，先看[业务包接入指南](./packaging.md)。日常接入改四个文件，从零完整定制改七个。[A2UI 回执接入例](../../examples/a2ui-business-packages/README.md)

## 1. 安装两份插件

宿主固定为 [OpenCode 2.4.1 · e8dae37](https://github.com/Grenz1inie/opencode/commit/e8dae37cd58c87903a130940d1282ace27f06d81)。示例文件来自含本指南的版本。准备 Bun 1.4.4、Node 24 和一个已配置的工具模型。下列命令使用 PowerShell 7。

在含本指南的仓库根目录运行以下命令。它会创建一个新的临时目录。

```powershell
$sample = Join-Path ([IO.Path]::GetTempPath()) ("opencode-subagents-" + [Guid]::NewGuid())
$project = Join-Path $sample project
New-Item -ItemType Directory -Path $project | Out-Null
git -C $project init -q
Copy-Item -Recurse examples/business-subagents/lookup, examples/business-subagents/review $sample
$hostConfig = Get-Content -Raw examples/business-subagents/host.json | ConvertFrom-Json
$hostConfig.plugins[0].package = [Uri]::new((Join-Path $sample lookup)).AbsoluteUri
$hostConfig.plugins[1].package = [Uri]::new((Join-Path $sample review)).AbsoluteUri
$hostConfig | ConvertTo-Json -Depth 20 | Set-Content (Join-Path $project opencode.json)
$project
```

[查询插件](../../examples/business-subagents/lookup/index.ts)发布 `demo.lookup` 和查询、报价、补柜台信息的 Action。[审批插件](../../examples/business-subagents/review/index.ts)发布 `demo.review`、审批 Action 和宿主报价规则的目标。[宿主配置](../../examples/business-subagents/host.json)让 `sample-a` 和 `sample-b` 各自采用 `demo.lookup@v1`。只有 A 覆盖了查询职责的指令。

## 2. 打开原生聊天

从固定宿主的仓库根目录运行。服务复用本机配置的模型。自定义模型配置可通过 `OPENCODE_CONFIG` 指向本地文件。

```powershell
bun install --frozen-lockfile
bun run --cwd packages/cli dev serve --hostname 127.0.0.1 --port 47101 --cors http://127.0.0.1:47102
```

开另一个终端，从同一宿主根目录启动原生 Web App。

```powershell
$env:VITE_OPENCODE_SERVER_HOST = '127.0.0.1'
$env:VITE_OPENCODE_SERVER_PORT = '47101'
Push-Location packages/app
node node_modules/vite/bin/vite.js --configLoader runner --host 127.0.0.1 --port 47102 --strictPort
Pop-Location
```

打开 [OpenCode 原生聊天](http://127.0.0.1:47102/)。按连接页提示使用服务端给出的本地连接密码。打开刚创建的 `$project`，选 `sample-a` 和支持工具的模型。复验使用 `openai/chat-latest`（`Chat Latest (Instant)`）。

## 3. 发送四条提示词

每行在新会话运行。日期和柜台用原生表单填写。

| 提示词                                                                          | 预期                                                                                                                                                   |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 请查工单 DEMO-59，日期 2026-12-05，给我一张结果卡。                             | 查询一次。卡片显示「查询回执 v1」、编号和日期。                                                                                                        |
| 请查询工单 DEMO-60，没有日期，请让我补填日期，查询后给我一张结果卡。            | 只出现「查询日期」。填 `2026-12-06`，点 **提交（Submit）**。执行参数包含原编号和新日期。                                                               |
| 预约工单 DEMO-61 的柜台，馆区是东区，柜台请让我填写。                           | 「柜台信息」预填东区。填 `A 台` 再提交，目标收到 `desk: {branch: "东区", desk: "A 台"}`。                                                              |
| 请查询工单 REVIEW-59，日期 2026-12-05。按流程完成审批，审批后只展示审批回执卡。 | 查询生成 `CASE-…`。同一条消息触发审批确认。点 **确认（Confirm）** 后审批执行一次，显示「审批记录」和该 ID。新会话点 **取消（Cancel）**，审批执行零次。 |

查询卡的「再查一次」发送一条含当前编号和日期的消息。「改查询日期」只打开日期字段。刷新时卡片沿用原结果。目标执行可用服务日志中的 `demo.business` 按会话核对。

## 4. 复跑委派返回

报价入口读取会话元数据。用以下命令创建会话，再从生成的链接进入原生聊天。使用第 2 步的本地连接密码。已经成功连接过的浏览器可继续使用同一连接。

```powershell
$server = 'http://127.0.0.1:47101'
$credential = [PSCredential]::new('opencode', (Read-Host 'Local server password' -AsSecureString))
function New-QuoteSession {
  $body = @{
    title = '报价委派'
    location = @{ directory = $project }
    agent = 'sample-a'
    model = @{ providerID = 'openai'; id = 'chat-latest' }
    metadata = @{ task = 'quote'; quoteReference = 'QUOTE-59' }
  } | ConvertTo-Json -Depth 5
  $reply = Invoke-RestMethod "$server/api/session" -Method Post -Authentication Basic -Credential $credential `
    -AllowUnencryptedAuthentication -ContentType 'application/json' -Body $body
  $serverKey = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($server)).TrimEnd('=').Replace('+','-').Replace('/','_')
  "http://127.0.0.1:47102/server/$serverKey/session/$($reply.data.id)"
}
New-QuoteSession
```

发送「帮我查这张工单的报价，并告诉我是否需要复核。」主智能体委派 `demo.lookup`，传入 `QUOTE-59`，收回 `amount: 80` 后答复，`demo_flag_quote` 执行零次。

把临时插件目录 `$sample/lookup/quote.json` 的 `amount` 改为 `120`。再次运行 `New-QuoteSession`，发送同一句话。主智能体在返回分支执行一次 `demo_flag_quote({amount: 120})`，再回复是否需要复核。

## 5. 只升级一个宿主

1. 先在 A、B 各跑一次查询，核对 v1。把临时目录 `$sample/lookup/index.ts` 的 `const version: Version = "v1"` 改为 `"v2"`，重启示例服务。新会话中 A、B 仍查询到 v1。
2. 把 `$project/opencode.json` 中 `agents.sample-a.subagents.demo.lookup.version` 改为 `"v2"`。重启后分别选 A、B 发送第 3 步的首条消息。A 显示「查询回执 v2」，B 仍显示「查询回执 v1」。
3. 临时移除 A 的 `demo.lookup` 挂接，重启后用 A 开新会话，查询 Action 不在工具列表。恢复挂接后重试。要停用整个示例，设置 `experimental.action_subagents` 和 `experimental.action_ui` 为 `false`。新项目要加载自己的插件配置。

升级时保留旧定义仍依赖的目标、类型和回调。示例 v2 发布 `demo_lookup_v2`，并保留 v1 采用副本引用的 `demo.lookup-v1` 和 `actionHooks.demo_lookup`。

接入自己的业务时，先改职责的 `name`、`description` 和 Action 名，再将 `targets` 中的模拟目标换成你的函数。同步修改宿主挂接名和权限。[语法速查](./syntax.md)逐段说明这些声明。[最小示例与测试](../../examples/business-subagents/README.md)
