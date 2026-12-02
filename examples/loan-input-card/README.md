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

提交完成后，可以在原卡点击「重新填写」，改日期再按「提交给模型」。聊天会保留各次提交的日期和对应结果。

也可以点「从这张卡分叉」。新会话包含原卡和它之前的聊天，可以在那里提交另一个日期。

![原生聊天中从同一张 EX-17 旧卡提交两个日期并保留各自的查询结果](native-date-history.png)
