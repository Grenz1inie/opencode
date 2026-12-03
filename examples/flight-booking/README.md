# 模拟航班预订

在 OpenCode 原生聊天中输入出发地和目的地，在消息内补齐日期。每班航班显示一张报价卡，点击预订会先显示所选航班的确认信息，确认后出具回执。报价和预订只保存在模拟 MCP 进程的内存中，重启进程后须重新查询才能再次办理。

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

从 `flight.booking@v1` 升级时，在原项目目录更新 `extension` 和 `booking-mcp.ts`，并在 `opencode.json` 中将 `agents.flight-desk.subagents` 下的 `flight.booking` 改为 `v2`。保留原会话数据库。重新打开项目后仍可查看已保存的回执，重新查询即可取得新版报价卡。

## 走一遍预订

1. 输入「查杭州到成都的航班」。在该消息的「出发日期」表单中填 `2027-03-12`。提交后显示 FB101（08:10–10:25，¥680）、FB205（15:30–17:55，¥920）和 FB312（18:50–21:05，¥760）。
2. 点「更改出发日期」，改到 `2027-03-14`。报价顺序变为 FB312、FB101、FB205。刷新后仍可查看改期前后的报价。点「预订 FB101」，核对确认信息后取消。再点「预订 FB205」并确认。核对回执上的 FB205、日期、¥920 和以 `SIM-` 开头的预订号。刷新会话后回执号保持一致。[刷新后恢复的改期报价](./screenshots/record-actions-date-reloaded.png)
3. 验证失败重试时，在独立项目的 `opencode.json` 中为 `mcp.servers.ticketdesk` 加上 `"environment": { "FLIGHT_FAIL_ONCE_DATE": "2027-03-13" }`。在新会话成功查询其他日期，再改到 13 日。该路线和日期的第一次查询失败，点「重试查询」应显示 13 日的报价。
4. 同一查询用 `2027-03-10` 检查空态，用 `2027-03-11` 检查单卡。要核对调用，给同一 MCP 配置的 `environment` 加上 `FLIGHT_MCP_CALL_LOG`，值为独立项目中的 JSONL 文件绝对路径。每次收到工具调用写一条记录，含实参、状态和成功返回的样例数据。

## 比较已保存的报价

- 「查 2027-03-12 杭州到成都的航班，按默认顺序展示报价。」首次理解会请求模型，查询一次后自动出卡。
- 「查杭州到成都的航班，结果出来后推荐最早到达的一班。」首次工具调用使用 `analyzeResult: true`。缺日期时先补日期，查询一次，出卡后再请求模型从 `schedule` 比较到达时间。
- 看完报价后发「用刚才的报价比较，哪班最便宜？」模型读取已保存的 `schedule` 并回答，查询和预订均为零。需要再展示指定结果时，沿用 `show_action_result` 一次提交有序结果 ID。

## 回看和重填

查完 3 月 12 日的航班，再发「聊聊上海到北京」。回到最早的出发日期表单，点「重新填写」，选 3 月 13 日。新报价仍是杭州到成都。两份提交都留在聊天里，可从结果回到提交和原表单。

点「从此表单分叉」会打开一段新聊天，停在日期尚未填写的位置。另选 3 月 14 日，只有新聊天会收到这次查询的报价。取消预订会留下取消记录，确认后才会出现成功回执。[子会话中比较三班报价的实测画面](./chat-fork.png)

## 给每条记录加按钮

在查询 Action 中指定每条报价的键，在按钮操作中绑定目标 Action 的输入。这里两处都用接口返回的 `offerId`。

```yaml
renderer:
  output: offers
  widget: flightOffer
  bindings: { route: offers.route, date: offers.date }
  collection:
    path: offers.records
    key: offerId
    bindings: { offerId: offerId, flight: flight, times: times, fare: fare }
followups:
  book:
    kind: invoke
    action: flight_book
    label: 预订
    inputs: { offerId: offerId }
    record: { confirmation: { 航班: flight, 票价: fare } }
```

这是[完整查询声明](./extension/search.action.yaml)中的关键字段。[Express 模板](./express-authoring/sample/flight-offer.express)用 `book = Button(bookLabel, "primary", runAction("book"))` 绑定该操作。用户点击 FB205 时，宿主从该行的已保存报价取出 `offerId`，确认后交给订票接口。用户另发「帮我选最便宜的一班」时，模型能读取 `schedule` 中的班次、时段和票价。`offers` 的 `filter_from_agent: true` 会从模型上下文中排除内部报价编号。

## 业务包

[宿主配置](./opencode.json)挂接 [主 Agent](./extension/main.agent.yaml) 和 [flight.booking@v2](./extension/booking.subagent.yaml)，分别授权 Action 和 MCP 目标。[查询声明](./extension/search.action.yaml)负责表单、改期和重试，并把 `offers.records` 绑定到[报价卡](./extension/uiWidgets/flightOffer/flightOffer.json)。报价卡由[同一份 Express 模板](./express-authoring/sample/flight-offer.express)生成，按钮调用 `runAction(operation="book")`。宿主从该按钮所属的已保存记录读取报价编号和确认信息，再把报价编号交给[预订声明](./extension/book.action.yaml)中的 `flight_book`。

[模拟 MCP](./booking-mcp.ts)按报价编号查回航线、日期、班次和票价。预订 Action 声明了 [A2UI 回执卡](./extension/uiWidgets/flightReceipt/flightReceipt.json)和[属性绑定](./extension/uiWidgets/flightReceipt/schema.json)。确认后，聊天里追加一张回执，显示接口返回的预订号。原报价和两次选班记录仍可回看。

报价卡的 [schema.json](./extension/uiWidgets/flightOffer/schema.json) 在 `properties.attributes` 声明公开属性。旧 HXL 模板在 `contentBody.widgetBody` 中用 `{!$attrs.route}` 读属性。A2UI 模板用 `format: a2ui`、`version: "1.0"` 和 Basic Catalog 的 `catalogId` 声明格式，在 `body` 中用数据路径取值。例如，查询声明以 `offerId` 为键，将 `offers.records` 每行的整数 `fare` 绑定到该卡的 `/fare`。FB205 的接口票价为 920，模板中的 `票价 ¥${/fare}` 显示为「票价 ¥920」，改序后仍跟随 FB205。

普通查询成功后，宿主按声明自动展示各行报价。需要主动展示某个已保存结果时，模型也可向 `show_action_result` 传入该结果的 `resultId`。打开确认框和取消时，预订接口调用均为 0。确认框显示所选航班、时段和票价。宿主在确认后复核授权，获准时只提交该条报价。确认请求重投、刷新或重开会话时，接口调用次数保持原值，可核对同一回执号。

## 只读回执预览

在示例目录安装依赖并启动预览。页面用 A2UI SDK 加载原回执模板和脱敏样例数据。[回执模板](./extension/uiWidgets/flightReceipt/flightReceipt.json) · [脱敏数据](./receipt-preview/receipt.json)

```sh
cd examples/flight-booking
bun install --frozen-lockfile --ignore-scripts
bun run receipt-preview/serve.ts
```

在浏览器打开本地预览地址。[A2UI 回执预览](http://127.0.0.1:4370/) · [第三方许可](http://127.0.0.1:4370/third-party-a2ui-licenses.txt)

预览保持运行时，在 `packages/app` 运行原生聊天的回执回归。把 `e2e/test-results` 中生成的 `opencode-receipt.json` 路径传给第二条命令。

```sh
bun run test:e2e:built regression/flight-action.spec.ts --project chromium -g 'replays the published A2UI receipt'
bun run e2e/utils/check-receipt-preview.ts http://127.0.0.1:4370/ path/to/opencode-receipt.json e2e/test-results/receipt-preview
```

两端从实际挂载的 Surface 读取模板、Catalog 和数据，并逐项核对卡片文字。检查结果含哈希、请求计数和截图。

## 测试

从仓库内的示例目录运行。测试使用示例的 Action 声明、Express 编译器和 Widget 加载器，通过标准 MCP 客户端核对改序、非首项预订、回执和日期查询失败后的重试。

```sh
cd examples/flight-booking
bun install --frozen-lockfile --ignore-scripts
bun test example.test.ts notices.test.ts
```
