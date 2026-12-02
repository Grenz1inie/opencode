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
- `fields: [date]` 允许手动补填 Action 的必填日期。使用日期控件修改卡片数据模型中的 `/date`。所缺字段都由卡片覆盖时，工具返回并结束本次运行，之后仍可从聊天历史打开这张卡。
- 「提交给模型」声明 `Event("submitDate", {date: $/date})`。A2UI 解析绑定后将日期放入 `action.context.date`。OpenCode 保存原卡的工具来源、模板版本和原用户消息。旧卡提交接入见 [#120](https://github.com/Grenz1inie/opencode/issues/120)。[A2UI 事件规范](https://a2ui.org/concepts/actions-and-functions/#events)
