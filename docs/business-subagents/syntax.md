# 语法速查

[先跑一次最小示例](./README.md)。以下 Agent Script 片段放在 Salesforce 的 `.agent` 文件。OpenCode 用 TypeScript 插件和 `opencode.json` 表达同类规则。HXL 一节列出可直接复用的 Widget 写法。

## Salesforce Agent Script

### 入口、指令和流程

块以缩进分层。`start_agent` 是每条新请求的入口，`subagent` 定义职责。在推理指令中，`->` 开始规则块，`|` 加入模型提示文本。测试「你好」，入口整理出一条关于付款的指令。

```text
start_agent dispatch:
    description: "Handle billing questions"
    reasoning:
        instructions: ->
            | Ask which invoice the customer means.
```

需要换到付款职责时，把下段加到入口的 `reasoning`。模型选择 `visit_billing` 后，由 `billing` 接手当前请求。

```text
        actions:
            visit_billing: @utils.transition to @subagent.billing
                description: "Hand off an invoice question"

subagent billing:
    description: "Explain an invoice total"
    reasoning:
        instructions: ->
            | Explain the invoice amount in plain language.
```

如果入口还要继续组织最终答案，把 `actions` 中的绑定换成下面这一项。模型调用 `consult_billing`，子方结束后返回入口。用「问一下付款职责，再用一句话答复」验证返回路径。

```text
            consult_billing: @subagent.billing
                description: "Get an explanation, then continue here"
```

以上两种写法用于 Agentforce 同一 Agent 内的职责。`connected_subagent` 用于另一个已部署 Agent。[Agent Script 块](https://developer.salesforce.com/docs/ai/agentforce/guide/ascript-blocks.html) · [委派和移交](https://developer.salesforce.com/docs/ai/agentforce/guide/ascript-ref-tools.html)

### 变量、Action 和执行时机

在 Salesforce 新建一个输入 `reference`、返回文本 `status` 的 `Read_Invoice` 流。把 `variables` 放在顶层，把其余块放在 `billing` 下。`actions` 声明执行目标。`reasoning.actions` 声明模型可调用的绑定。下面用固定编号 `INV-01` 验证两种入口。

```text
variables:
    reference: mutable string = "INV-01"
    status: mutable string = ""
    turns: mutable number = 0
```

```text
    actions:
        Read_Invoice:
            description: "Read the invoice status"
            inputs:
                reference: string
                    is_required: True
            outputs:
                status: string
            target: "flow://Read_Invoice"
```

- **模型选择。** 把下一段放在 `reasoning.actions`。编号非空时提供 `lookup`。`with` 传编号，`set` 把返回状态存进变量。将编号设为空，工具从模型清单移除。

  ```text
          lookup: @actions.Read_Invoice
              available when @variables.reference != ""
              with reference=@variables.reference
              set @variables.status = @outputs.status
  ```

- **规则执行。** 把下一段放在 `billing`。推理前 `if` 匹配 `INV-01` 就直接 `run`。推理结束后计数加一。这两个块只写规则。中途移交时，来源职责的 `after_reasoning` 跳过。

  ```text
      before_reasoning:
          if @variables.reference == "INV-01":
              run @actions.Read_Invoice
                  with reference=@variables.reference
                  set @variables.status = @outputs.status
      after_reasoning:
          set @variables.turns = @variables.turns + 1
  ```

OpenCode 的入口条件、已知值绑定、工具可用条件和返回分支分别写成 `subagent_routes`、`bind`、`available` 和 `delegate.then`。Agent Script 的 `before_reasoning` 和 `after_reasoning` 是 Salesforce 执行块。OpenCode 在入口匹配、Action 返回、委派完成这几个明确位置执行声明。[动作](https://developer.salesforce.com/docs/ai/agentforce/guide/ascript-ref-actions.html) · [推理前后](https://developer.salesforce.com/docs/ai/agentforce/guide/ascript-ref-before-after-reasoning.html) · [语法参考](https://developer.salesforce.com/docs/ai/agentforce/guide/ascript-reference.html)

## OpenCode 插件

### 作者注册，宿主采用

[查询插件](../../examples/business-subagents/lookup/index.ts)的 `Plugin.define` 中有两次注册。分别传入包含 `actions`、`targets`、`types` 的 catalog 和职责声明。两个函数由 `@opencode/plugin/effect` 的插件上下文提供。

```ts
yield * context.experimental.action.register(lookupCatalog(version))
yield * context.experimental.subagent.register(lookupRole(version))
```

在 [host.json](../../examples/business-subagents/host.json) 的 `agents.sample-a.subagents` 下，用版本字符串继承作者声明。改成对象就可以只在 A 覆盖 `description`、`instructions` 或 `actions`。未填写的字段沿用作者声明。

```json
{
  "demo.lookup": { "version": "v1", "instructions": "Use the supplied date and show the requested card." },
  "demo.review": "v1"
}
```

安装与升级见[快速入门](./README.md)。发布 v2 后，A 与 B 各自保存采用的职责和 Action 定义。宿主升级靠改 `version`；v1 的实际执行仍需要可解析的目标和类型。

### 参数、条件和确认

| 用法         | 放在插件何处                                                                                                  | 输入和结果                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 执行目标     | 查询 Action 的 `target: "demo.lookup-v1"`，同名键放进 `targets`。                                             | 输入编号和日期，目标返回 `id`、`needsApproval`、`receipt`。           |
| 只给当前职责 | Action 声明 `scope: "subagent"`，职责的 `actions` 列出名字。                                                  | 查询职责可见 `demo_lookup`。审批职责的清单由它自己的 `actions` 决定。 |
| 条件式可用   | 查询 Action 的 `available: ({ sessionMetadata }) => Effect.succeed(sessionMetadata?.lookupPaused !== true)`。 | 元数据含 `lookupPaused: true` 时，目标调用为零。                      |
| 作者绑定输入 | 查询插件 `demo_schedule.inputs.site.bind`。                                                                   | 读取会话的 `site`，缺省填 `demo-site`。`site` 从模型参数中省去。      |
| 规则专用目标 | 审批插件 `demo_flag_quote` 声明 `invocation: "rule"`。                                                        | 模型工具清单无此项；主智能体从规则以 `{ "amount": 120 }` 调用。       |
| 执行前确认   | 审批 Action 的 `confirmation: { title: "确认审批", message: "批准这条模拟记录？" }`。                         | 点 Confirm 前调用零次，确认后一次，Cancel 后零次。                    |

普通输入用 `{ type: "lightning__dateType", is_required: true, is_user_input: true }`。给查询工具 `{"reference":"DEMO-60"}`，只提示补日期。复杂输入和供 Renderer 使用的输出类型在 `types` 注册，如 `demoDesk` 和 `demoApprovalReceipt`。可注册文本、数字、布尔类型的编码，例如 `demoAmount: Schema.Number`，并在 `outputs.amount.type` 引用 `demoAmount`。

### 宿主规则入口和委派返回

把下面一项放入 `agents.sample-a.subagent_routes`。命中会话元数据 `task: "quote"` 后，入口从 `quoteReference` 绑定 `reference`。子方只需调用 `demo_quote({})`。

```json
{
  "target": "demo.lookup",
  "when": { "field": "task", "equals": "quote" },
  "bind": { "reference": "quoteReference" },
  "delegate": {
    "returns": { "action": "demo_quote", "fields": { "amount": "number" } },
    "then": [
      {
        "when": { "field": "amount", "gte": 100 },
        "run": { "action": "demo_flag_quote", "inputs": { "amount": "amount" } }
      }
    ]
  }
}
```

宿主接回通过校验的 `amount`，按本例阈值执行后续 Action。也可用 `when.equals` 判断相等，或用 `delegate.actions: ["action_name"]` 列出返回后宿主可提供给模型的额外 Action。

若入口需要在推理前运行规则 Action，把其 `run` 写成 `{"action":"demo_quote","inputs":{"reference":"quoteReference"},"bind":{"lastAmount":"amount"}}`。传会话元数据 `quoteReference: "QUOTE-59"`，入口执行查询报价，并把返回的 `amount` 绑定给子方的 `lastAmount`。此片段可替换示例入口的 `delegate` 单独运行。[入口实现](../../packages/core/src/session/business-routing.ts)

### 同一请求内移交

把这项写入查询职责的 `handoffs`。该职责允许的查询 Action 返回 `needsApproval: true` 时，宿主在原消息内切换到 `demo.review`。`store` 把 `id` 存入会话元数据，`bind` 把它交给审批输入 `record`。

```ts
{
  action: "demo_lookup",
  target: "demo.review",
  when: { field: "needsApproval", equals: true },
  store: { recordID: "id" },
  bind: { record: "id" },
}
```

发送 `REVIEW-59` 的查询提示。目标生成 `CASE-…`，审批用这一值，即使模型只调用 `demo_approve({})`。普通 `DEMO-59` 查询的条件为假。下一条用户消息重新走入口。

## HXL 和 Lightning Type

### 组件和动态属性

把下段放入 catalog 的 `components`，注册一次 `demo/note`。Renderer 选择已有的 `text` 渲染器。

```ts
components: { "demo/note": { renderer: "text", attributes: { text: { required: true } } } }
```

在 `widgets["demo/lookup-card"].body.children` 引用它。传入 `{ "reference": "DEMO-59" }`，显示编号。

```json
{ "definition": "demo/note", "attributes": { "text": "{!$attrs.reference}" } }
```

下面两个节点可按需加入同一个 `children`。传 `showChecks: true` 和 `checks: [{ "label": "日期已匹配" }]`，分别看到标题与一行核对结果。

```json
[
  { "definition": "tile/text", "meta": { "if": "{!$attrs.showChecks}" }, "attributes": { "text": "核对项" } },
  {
    "definition": "tile/text",
    "meta": { "forEach": "{!$attrs.checks}", "forItem": "$check" },
    "attributes": { "text": "{!$check.label}" }
  }
]
```

### 按钮

在 Widget 的 `tile/button` 写稳定 `id` 和 `attributes.actions.click`。传 `reference: "DEMO-59"` 后点击「重查」，发送「查询 DEMO-59」。链接按钮的同一位置用 `{"definition":"action/openLink","attributes":{"url":"https://developer.salesforce.com/","target":"_blank"}}`。

```json
{
  "id": "lookup-again",
  "definition": "tile/button",
  "attributes": {
    "label": "重查",
    "actions": {
      "click": [{ "definition": "action/sendMessage", "attributes": { "content": "查询 {!$attrs.reference}" } }]
    }
  }
}
```

绑定、`meta.if`、`meta.forEach` 和这两种点击动作可直接用于 OpenCode。OpenCode 接受字段路径、简单字符串拼接和已注册的节点。Salesforce 的整套 Widget bundle、完整公式和 Apex 部署流程在 Agentforce 使用。[Widget 组成](https://developer.salesforce.com/docs/platform/hxl/guide/hxl-widget-composition.html) · [Lightning 动作类型](https://developer.salesforce.com/docs/platform/hxl/references/hxl-reference-about/hxl-lightning-types.html)

### Editor、Renderer 和可见性

**输入。** `demo_schedule.inputs.desk.type` 引用 `demoDesk`。在 `editors.demoDesk.lightningDesktopGenAi` 下放 `definition: "demo/desk-editor"`、`title` 和字段列表。路径相对于 `desk`，柜台字段可写 `{ path: ["desk"], type: "lightning__textType", title: "柜台", required: true }`。用预填 `{"branch":"东区"}` 打开 Editor，补柜台后提交完整对象。Salesforce 用 `complex_data_type_name` 引用 Lightning Type 的 `editor.json`。[Salesforce 输入 Editor 示例](https://developer.salesforce.com/sample-apps/agent-script-recipes/action-configuration/custom-lightning-types)

**输出。** Action 的 `renderer` 指向 catalog 的 `renderers` 键。下列两项位于各自己的插件。`output` 表示用可展示的 `receipt` 作为 Widget 的属性对象。

```ts
"demo/lookup": { type: "demoLookupReceipt", output: "receipt", widget: "demo/lookup-card" }
"demo/review": { type: "demoApprovalReceipt", output: "receipt", widget: "demo/approval-card" }
```

`{ type: "demoLookupReceipt", is_displayable: true, filter_from_agent: true }` 允许 Renderer 和用户使用该字段，模型不接收回执内容。查询仍可把 `id` 作为模型可见字段返回。`is_displayable` 与 `filter_from_agent` 各自控制一侧，两个字段都省略时默认供模型使用。Salesforce 用自定义 Lightning Type 的编辑或渲染文件绑定实际视图。[Agentforce 输出和 Renderer](https://developer.salesforce.com/docs/platform/hxl/guide/agentforce-action-output.html)

### 按结果 ID 展示

让模型用两次查询生成 R1 和 R2。提示「只用一句话告诉我结果」，两个目标都执行，但无卡片。提示「只展示第二条的结果卡」，模型调用 `show_action_result({resultId})`，只传 R2 返回的 ID。客户端读该结果的类型与 Renderer 声明，选到绑定的 Widget。展示和刷新不会再次执行目标。

[验收记录](./acceptance.md)有本次真实模型返回的两个 ID、Widget 与字段。复跑时使用当前会话实际返回的 ID。新会话会产生新 ID。

### 为同一个结果声明可选卡片

在业务包中发布 `loanItems` 和 `loanFees` 两个 Widget，让它们各声明一个文本属性 `value`。下面是借展查询 `*.action.yaml` 的输出和展示部分。查询一次返回一个 `loan` 对象，由两种卡片读取同一个输出类型的不同字段。

```yaml
outputs:
  loan:
    type: { names: text, fees: text }
    is_displayable: true
    filter_from_agent: true
  status: { type: text }
presentations:
  items:
    description: 展示可借藏品清单
    output: loan
    widget: loanItems
    bindings: { value: loan.names }
  fees:
    description: 展示借展费用摘要
    output: loan
    widget: loanFees
    bindings: { value: loan.fees }
```

`description` 告诉模型何时选这张卡。模型收到各候选的描述和 `resultId`，以及允许模型读取的 `status`。宿主读取 Widget 的 `value` 时使用用户可见的查询数据。为宿主授予 `show_action_result` 权限，并在业务子智能体说明中写明如何选择。例如，「用户只看费用时选费用。用户要先费用后清单时依次选择两条引用。已有查询结果时直接用它。」每次工具调用传入一个 `resultId`，聊天按调用顺序显示。用户可继续在同一会话使用已保存的结果。

查询后应立即按业务返回顺序为每条记录出卡时，使用 `renderer.collection`。要由用户的本次需求决定卡片组合或顺序时，使用 `presentations`，并省略 `renderer`。两种声明各自可用于同一业务包里的不同 Action。

![原生聊天先显示费用摘要，再显示可借清单](./screenshots/saved-result-fees-then-items.png)
