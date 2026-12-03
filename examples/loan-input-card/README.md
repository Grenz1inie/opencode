# 在聊天中查询借展费用和可借藏品

在 OpenCode 原生聊天中，`loan_search` 通过日期卡收集借展日期，再调用 `museum.search`。每张费用摘要和可借清单都显示本次查询的申请编号和日期。三张卡使用 `action_ui` 加载随示例发布的 A2UI v1.0 模板。

如需修改模板，在 `examples/flight-booking` 安装锁定的示例依赖，生成 Skill，编译三份 Express 源稿。最后一条命令预览日期卡。

```powershell
bun install --frozen-lockfile --ignore-scripts
bun run express-authoring/compile.ts --skill
bun run express-authoring/compile.ts ../loan-input-card/loanDate.express ../loan-input-card/uiWidgets/loanDate
bun run express-authoring/compile.ts ../loan-input-card/loanFees.express ../loan-input-card/uiWidgets/loanFees
bun run express-authoring/compile.ts ../loan-input-card/loanItems.express ../loan-input-card/uiWidgets/loanItems
bun run express-authoring/serve.ts ../loan-input-card/uiWidgets/loanDate ../loan-input-card/preview.json
```

用 Skill 编辑 [Express 源稿](loanDate.express)。编译产物保存在 [loanDate.json](uiWidgets/loanDate/loanDate.json)。打开预览地址，核对申请编号 EX-17、日期控件和「查询借展」按钮。

接入原生聊天时，将 `lookup.action.yaml` 和整个 `uiWidgets` 目录放入扩展。给现有业务子智能体挂载 `loan_search`，授权调用该 Action、MCP 目标和选卡工具 `show_action_result`。启动服务和 Web App 后，发送「查询借展申请 EX-17，先看费用」。[Action 声明](lookup.action.yaml) · [三张卡的发布文件](uiWidgets) · [原生聊天启动步骤](../../docs/business-subagents/README.md#2-打开原生聊天)

![原生聊天里的 EX-17 借展日期卡和可用的聊天输入框](native-date-card.png)

- `inputCard.widget` 按名称查找模板。 `bindings.reference` 把 Action 已知的申请编号传入卡片的 `/reference`。
- `fields: [date]` 允许手动补填 Action 的必填日期。使用日期控件修改卡片数据模型中的 `/date`。所缺字段都由卡片覆盖时，工具保存本次仍需补填的字段并结束当前运行。之后仍可从聊天历史打开这张卡。
- 「查询借展」声明 `Event("submitDate", {date: $/date})`。A2UI 解析绑定后将日期放入 `action.context.date`。OpenCode 保存原卡的工具来源、模板版本和原用户消息。用户点击后，OpenCode 根据保存的来源重建一条用户消息，把原来的「查询借展申请 EX-17，先看费用」和校验过的 `2027-03-12` 交给模型。即使后来聊过 EX-99，也会从 EX-17 开启新一轮。[A2UI 事件规范](https://a2ui.org/concepts/actions-and-functions/#events)

只编辑日期会更新卡片草稿。快捷提问按钮可声明 `Event("opencode.draftPrompt", {text: $/comparisonPrompt})`。A2UI 解析 `context.text` 后，将文字插入当前会话的输入框，用户可编辑后发送，也可清空草稿。「查询借展」点击即发送新消息。声明为 `action.functionCall` 直接办理的按钮执行原先配置的操作，并沿用该操作的确认要求。

![在借展结果卡点击「比较这些结果」后，当前会话的输入框显示青瓷执壶的比较草稿](native-widget-draft.png)

![在讨论 EX-99 后回到 EX-17 日期卡提交，时间线保留所选日期和查询回复](native-date-submission.png)

提交完成后，在原卡改日期，再按「查询借展」。刷新会话后，原卡显示最近一次提交的日期。日期为空、与最近一次提交相同或正在提交时，按钮禁用。聊天保留各次提交的日期和对应结果。

![原生聊天中从同一张 EX-17 旧卡提交两个日期并保留各自的查询结果](native-date-history.png)

## 选择日期卡的提交方式

现有示例省略 `inputCard.submit`，默认等同于 `resume_agent`。提交会带着原申请、所填日期和原展示要求开启一轮智能体处理。已经保存的旧卡也沿用这个默认值。这个模式可以把日期卡按钮标成「提交给智能体」。

要让按钮「查询借展」直接调用 `museum.search`，在同一份 `lookup.action.yaml` 的 `inputCard` 下添加 `submit: execute_action`，保留现有 `presentations` 和 `defaultPresentations`。示例默认先展示费用摘要，再展示可借清单。

```yaml
inputCard:
  widget: loanDate
  fields: [date]
  bindings: { reference: reference }
  event: submitDate
  submit: execute_action
defaultPresentations: [fees, items]
```

使用插件注册时，沿用同样的输入卡和两个展示。为 `catalog.renderers.fees` 和 `catalog.renderers.items` 分别声明 `type`、`output`、`widget` 和 `bindings`，并注册三个发布模板。

```ts
yield* context.experimental.action.register({
  ...catalog,
  actions: [{
    ...lookupAction,
    presentations: {
      fees: { renderer: "fees", description: "费用摘要" },
      items: { renderer: "items", description: "可借清单" },
    },
    defaultPresentations: ["fees", "items"],
    inputCard: {
      widget: "loanDate",
      fields: ["date"],
      bindings: { reference: "reference" },
      event: "submitDate",
      submit: "execute_action",
    },
  }],
})
```

两种接法都沿用 `action_ui`。多项自动展示需要在同一 Action 中配置 `defaultPresentations`，只有一项时默认选中。单一 `renderer` 和按条展示继续使用原有绑定。

首次请求说「只看费用」，原有 Action 工具调用使用 `presentationNames: ["fees"]`。说「先看清单，再看费用」时使用 `["items", "fees"]`。未指定时省略该字段，宿主沿用默认顺序。仅接受已声明的名称，按首次出现去重。意图有歧义时先询问。已有入口规则可把确定的名称列表经 `run.inputs` 绑定到 `presentationNames`。

日期卡保存名称和顺序，MCP 只收到申请编号和日期。首次提供完整参数时直接查询。查询返回后生成本次 `resultId`，绑定对应的 Widget。回旧卡改期会沿用原申请和展示顺序，新的查询生成新的结果引用。配置了 `confirmation` 时，经用户确认后才调用目标。

如果一项展示绑定失败，界面会指出该项并保留已出卡。修正扩展绑定后，点击「重试展示」从保存的结果恢复该项。刷新可回看恢复后的展示。[原生聊天中的清单绑定失败和重试展示按钮](native-presentation-recovery.png)

### 查询失败后的操作

可在同一份直接执行的 Action 声明上添加现有重试操作。

```yaml
followups:
  retry: { kind: retry, label: 重试查询 }
```

模拟查询明确返回失败后，「重试查询」沿用原申请和日期，并保留失败及新结果。重投同一重试不会再查一次。连接在接口回包前中断时，结果显示「结果待核实」。刷新只读取已保存的提交和结果。核实是否已办理后，再决定下一步。

## 在现有项目启用模拟查询

`museum.search` 把收到的申请编号和日期写入每次成功回包的 `loan.reference` 和 `loan.date`。Action 将这两个字段绑定到两张结果卡的 `reference` 和 `date`。费用摘要的 `value` 取 `loan.fees`，可借清单的 `value` 取 `loan.names`。所有有效日期返回相同的金额和藏品，按卡上显示的日期即可区分各次查询。[模拟 MCP](museum-mcp.ts) · [费用摘要模板](uiWidgets/loanFees/loanFees.json) · [可借清单模板](uiWidgets/loanItems/loanItems.json)

从仓库根目录用 Bun 1.4.4 运行以下命令，验证 stdio 接口和发布声明，并输出本机可用的 MCP 配置。

```powershell
Push-Location examples/loan-input-card
bun install --frozen-lockfile --ignore-scripts
bun test ./museum-mcp.test.ts ./lookup.test.ts
$museum = @{
  type = 'local'
  protocol = 'legacy'
  command = @((Get-Command bun).Source, '--no-env-file', 'run', (Resolve-Path museum-mcp.ts).Path)
  environment = @{ LOAN_MCP_CALL_LOG = (Join-Path ([IO.Path]::GetTempPath()) ("museum-" + [guid]::NewGuid() + ".jsonl")) }
}
$museum | ConvertTo-Json -Depth 4
Pop-Location
```

将输出的 JSON 对象写入聊天项目 `opencode.json` 的 `mcp.servers.museum`，启动读取该配置的服务。在 Web App 中打开项目，选择挂载了借展业务子智能体的主智能体（#117 项目中为 `loan-host`）。用 `Get-Content $museum.environment.LOAN_MCP_CALL_LOG` 查看每次调用的名称、实际参数和状态。

## 验收日期和原生消息分叉

用户说「先看清单，再看费用」时，模型从查询返回的 `presentations` 取出这两个 `resultId`，按清单、费用的顺序放进一次 `show_action_result` 的 `resultIds` 数组。只看费用时，数组里只放费用的 ID。客户端按数组顺序显示卡片。

1. 在父会话发送「我想查询借展申请 EX-17。请先显示费用摘要，再显示可借清单。」出现日期卡后，再发一条普通消息「记一下 EX-99，无需查询」。这条消息可用作分叉位置。
2. 回到日期卡提交 `2026-12-11`。核对费用「1700 元」和清单「鎏金铜镜 / 青瓷执壶 / 竹刻笔筒」，以及日志中的 `{"tool":"search","args":{"reference":"EX-17","date":"2026-12-11"},"status":"ok"}`。
3. 在同一张日期卡改为 `2027-03-12` 再提交。日志应只增加一条该日期的成功查询。两组费用和清单相同，第一组的两张卡都应显示 `EX-17` 和 `2026-12-11`，第二组都应显示 `EX-17` 和 `2027-03-12`。记下模型请求数和 MCP 调用数，刷新并回看这四张卡，核对各卡日期以及两项计数均保持原值。
4. 打开第一条日期提交消息的「更多操作」。复制后核对申请编号和日期，再选「从此消息创建新会话」。子会话保留该消息之前的历史，输入框中是同一份可编辑的业务文字。打开分叉时日志行数保持不变。

   ![日期提交消息的原生操作菜单](native-submission-menu.png)
5. 在子会话的 EX-17 日期卡提交 `2027-03-12`。核对两张结果卡，并确认日志只新增一次该日期的 EX-17 查询。切回父会话，核对原提交和结果仍在，并发送一条普通消息确认可以继续聊天。

模拟接口接受四位正年份的真实日历日期，包括 `2028-02-29`。stdio 测试直接传入 `2027-02-29`、`2026-04-31` 和未知编号 `EX-99`，核对错误结果及日志中的原始参数。
