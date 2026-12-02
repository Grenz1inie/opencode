# 在聊天中发出借展日期卡

同一份 A2UI v1.0 模板用于 Skill 预览和 OpenCode 原生聊天。示例把 `loan_search` 接到已经配置的 `museum.search`，并通过实验功能 `action_ui` 启用已注册的 Widget。

在 `examples/flight-booking` 安装锁定的示例依赖，生成 Skill，编译并预览日期卡。

```powershell
bun install --frozen-lockfile --ignore-scripts
bun run express-authoring/compile.ts --skill
bun run express-authoring/compile.ts ../loan-input-card/loanDate.express ../loan-input-card/uiWidgets/loanDate
bun run express-authoring/serve.ts ../loan-input-card/uiWidgets/loanDate ../loan-input-card/preview.json
```

用 Skill 编辑 [Express 源稿](loanDate.express)。编译产物保存在 [loanDate.json](uiWidgets/loanDate/loanDate.json)。打开预览地址，核对申请编号 EX-17、日期控件和「提交给模型」按钮。

接入原生聊天时，将 [Action 声明](lookup.action.yaml)和 `uiWidgets/loanDate` 放入扩展，给现有业务子智能体挂载 `loan_search`，授权调用该 Action 及其 MCP 目标。启动服务和 Web App 后，发送「查询借展申请 EX-17，先看费用」。[原生聊天启动步骤](../../docs/business-subagents/README.md#2-打开原生聊天)

![原生聊天里的 EX-17 借展日期卡和可用的聊天输入框](native-date-card.png)

- `inputCard.widget` 按名称查找模板。 `bindings.reference` 把 Action 已知的申请编号传入卡片的 `/reference`。
- `fields: [date]` 允许手动补填 Action 的必填日期。使用日期控件修改卡片数据模型中的 `/date`。所缺字段都由卡片覆盖时，工具保存本次仍需补填的字段并结束当前运行。之后仍可从聊天历史打开这张卡。
- 「提交给模型」声明 `Event("submitDate", {date: $/date})`。A2UI 解析绑定后将日期放入 `action.context.date`。OpenCode 保存原卡的工具来源、模板版本和原用户消息。用户点击后，OpenCode 根据保存的来源重建一条用户消息，把原来的「查询借展申请 EX-17，先看费用」和校验过的 `2027-03-12` 交给模型。即使后来聊过 EX-99，也会从 EX-17 开启新一轮。[A2UI 事件规范](https://a2ui.org/concepts/actions-and-functions/#events)

只编辑日期会更新卡片草稿。快捷提问按钮可声明 `Event("opencode.draftPrompt", {text: $/comparisonPrompt})`。A2UI 解析 `context.text` 后，将文字插入当前会话的输入框，用户可编辑后发送，也可清空草稿。「提交给模型」点击即发送新消息。声明为 `action.functionCall` 直接办理的按钮执行原先配置的操作，并沿用该操作的确认要求。

![在借展结果卡点击「比较这些结果」后，当前会话的输入框显示青瓷执壶的比较草稿](native-widget-draft.png)

![在讨论 EX-99 后回到 EX-17 日期卡提交，时间线保留所选日期和查询回复](native-date-submission.png)

提交完成后，在原卡改日期，再按「提交给模型」。刷新会话后，原卡显示最近一次提交的日期。日期为空、与最近一次提交相同或正在提交时，按钮禁用。聊天保留各次提交的日期和对应结果。

![原生聊天中从同一张 EX-17 旧卡提交两个日期并保留各自的查询结果](native-date-history.png)

## 在 #117 验收项目启用模拟查询

[museum-mcp.ts](museum-mcp.ts) 实现 `museum.search`。费用和清单沿用 #117 验收项目的输出契约。该项目的 `loanFees` 和 `loanItems` 分别读取 `loan.fees` 和 `loan.names`。本目录的 `lookup.action.yaml` 用于前面的日期卡示例，声明的是另一组输出 `listing` 和 `comparison`。复验两张结果卡时，保留 #117 项目已经注册的 Action、子智能体和结果模板。

在仓库根目录用 Bun 1.4.4 安装示例依赖，验证 stdio 接口，再输出本机的 MCP 配置：

```powershell
Push-Location examples/loan-input-card
bun install --frozen-lockfile --ignore-scripts
bun test ./museum-mcp.test.ts
$museum = @{
  type = 'local'
  protocol = 'legacy'
  command = @((Get-Command bun).Source, '--no-env-file', 'run', (Resolve-Path museum-mcp.ts).Path)
  environment = @{ LOAN_MCP_CALL_LOG = (Join-Path ([IO.Path]::GetTempPath()) ("museum-" + [guid]::NewGuid() + ".jsonl")) }
}
$museum | ConvertTo-Json -Depth 4
Pop-Location
```

在 #117 聊天项目的 `opencode.json` 中，将 `mcp.servers.museum` 替换为输出的 JSON 对象。启动读取该配置的新服务进程，在 Web App 中打开该项目并选择 `loan-host`。第一次查询后，用 `Get-Content $museum.environment.LOAN_MCP_CALL_LOG` 查看每次工具调用的名称、实际参数和状态。

## 验收日期和原生消息分叉

1. 在父会话发送「我想查询借展申请 EX-17。请先显示费用摘要，再显示可借清单。」出现日期卡后，再发一条普通消息「记一下 EX-99，无需查询」。这条消息可用作分叉位置。
2. 回到日期卡提交 `2026-12-11`。核对费用「1700 元」和清单「鎏金铜镜 / 青瓷执壶 / 竹刻笔筒」，以及日志中的 `{"tool":"search","args":{"reference":"EX-17","date":"2026-12-11"},"status":"ok"}`。
3. 打开刚提交的日期消息的「更多操作」。复制后核对申请编号和日期，再选「从此消息创建新会话」。子会话保留该消息之前的历史，输入框中是同一份可编辑的业务文字。打开分叉时日志行数保持不变。

   ![日期提交消息的原生操作菜单](native-submission-menu.png)
4. 在子会话的 EX-17 日期卡提交 `2027-03-12`。核对两张结果卡，并确认日志只新增一次该日期的 EX-17 查询。切回父会话，核对原提交和结果仍在，并发送一条普通消息确认可以继续聊天。

模拟接口接受四位正年份的真实日历日期，包括 `2028-02-29`。stdio 测试直接传入 `2027-02-29`、`2026-04-31` 和未知编号 `EX-99`，核对错误结果及日志中的原始参数。
