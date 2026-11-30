# 模拟航班预订

在 OpenCode 原生聊天中输入出发地、目的地和日期，查看两班航班的时间和票价。点击某行的预订按钮后，OpenCode 会要求确认，确认后显示该航班的预订回执。报价和预订仅保存在本地 MCP 进程的内存中，重启后须重新查询。示例不连接航空公司或支付服务。

## 启动

使用当前分支的 OpenCode 服务和 Web App、Bun 1.4.4，以及宿主中已配置的工具调用模型。仓库根目录安装开发依赖后，运行以下 PowerShell 命令，将示例复制到独立的聊天项目。项目根的相对路径同时用于加载业务包和启动 MCP。

```powershell
$project = Join-Path ([IO.Path]::GetTempPath()) ("flight-booking-" + [Guid]::NewGuid())
New-Item -ItemType Directory $project | Out-Null
Copy-Item -Recurse examples/flight-booking/extension $project
foreach ($name in 'opencode.json','booking-mcp.ts','package.json','bun.lock') {
  Copy-Item (Join-Path examples/flight-booking $name) $project
}
bun install --cwd $project --frozen-lockfile --production --ignore-scripts
$project
```

按仓库的[原生聊天启动步骤](../../docs/business-subagents/README.md#2-打开原生聊天)运行当前分支的服务和 Web App。在页面打开上面输出的项目目录，新建会话，选 `flight-desk`。服务进程的 PATH 需要包含 Bun。OpenCode 会通过 stdio 启动 `ticketdesk`。

## 走一遍预订

1. 输入「帮我查上海到成都的航班，给我看报价」。在日期表单中填 `2027-03-12`。
2. 报价卡显示 FB101（08:10–10:25，¥680）和 FB205（15:30–17:55，¥920）。点「更改出发日期」，提交新日期，检查路线和两行报价。
3. 点击「预订 FB205」，在确认框中取消。报价卡仍可选。再次点击并确认，核对回执上的 FB205、日期、¥920 和以 `SIM-` 开头的预订号。
4. 要验证失败重试，在独立项目的 `opencode.json` 中为 `mcp.servers.ticketdesk` 增加 `"environment": { "FLIGHT_FAIL_ONCE_DATE": "2027-03-13" }`。先成功查询其他日期，再用「更改出发日期」改到 13 日。该路线和日期的第一次查询失败，点「重试查询」应显示 13 日的报价。

## 业务包

[宿主配置](./opencode.json)挂接 [主 Agent](./extension/main.agent.yaml) 和 [flight.booking@v1](./extension/booking.subagent.yaml)，分别授权 Action 和 MCP 目标。[查询声明](./extension/search.action.yaml)负责表单、卡片、改期和重试。[报价卡](./extension/uiWidgets/flightOffers/flightOffers.json)使用 A2UI `Button`。两行分别用 `action.event.name` 声明 `book-first` 和 `book-second`。服务端从已保存的输出读取 `offers.first.offerId` 或 `offers.second.offerId`，交给[预订声明](./extension/book.action.yaml)中的 `flight_book`。该 Action 使用 `invocation: widget` 和原生确认框。

[模拟 MCP](./booking-mcp.ts)按报价编号查回航线、日期、班次和票价。同一报价重复预订会得到相同预订号。预订 Action 按名称选中 [A2UI 回执卡](./extension/uiWidgets/flightReceipt/flightReceipt.json)，再用[已声明的属性](./extension/uiWidgets/flightReceipt/schema.json)填充模板的数据模型。模板声明 v1.0 Basic Catalog，用 `/reference` 等数据路径显示本次预订的结果。确认完成后，回执会替换原报价卡。

## 只读回执预览

在示例目录安装依赖并启动预览。页面用 A2UI SDK 加载原回执模板和脱敏样例数据。[回执模板](./extension/uiWidgets/flightReceipt/flightReceipt.json) · [脱敏数据](./receipt-preview/receipt.json)

```sh
cd examples/flight-booking
bun install --frozen-lockfile --ignore-scripts
bun run receipt-preview/serve.ts
```

在浏览器打开本地预览地址。[A2UI 回执预览](http://127.0.0.1:4370/)

预览保持运行时，在 `packages/app` 运行原生聊天的回执回归。把 `e2e/test-results` 中生成的 `opencode-receipt.json` 路径传给第二条命令。

```sh
bun run test:e2e:built regression/flight-action.spec.ts --project chromium -g 'replays the published A2UI receipt'
bun run e2e/utils/check-receipt-preview.ts http://127.0.0.1:4370/ path/to/opencode-receipt.json e2e/test-results/receipt-preview
```

两端从实际挂载的 Surface 读取模板、Catalog 和数据，并逐项核对卡片文字。检查结果含哈希、请求计数和截图。

## 测试

从仓库内的示例目录运行。测试读取生产 YAML 和 Widget 加载器，通过标准 MCP 客户端启动本地服务，检查两行按钮绑定、回执、重复预订、无效报价、日期和失败重试。

```sh
cd examples/flight-booking
bun install --frozen-lockfile --ignore-scripts
bun test example.test.ts
```
