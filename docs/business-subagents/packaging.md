# 用业务包接入 OpenCode

已有宿主入口和卡片时，日常接入改 **4 个文件**。第一次做可移植的主 Agent 和新卡片时，完整定制改 **7 个文件**。两例都修改一份共用配置，用借展查询演示。

## 准备两份项目

使用包含本指南的同一 OpenCode 提交和已配置的模型。记录 `git rev-parse HEAD`，两例都从同一构建启动。在仓库外建 `four/` 和 `seven/`，分别把下面的配置保存为项目根的 `opencode.json`。已有 `opencode.jsonc` 的项目也只合并到这一份。

```json file=opencode.json example=baseline
{
  "experimental": { "action_ui": true, "action_subagents": true },
  "plugins": ["../shared-card"],
  "default_agent": "loan-host",
  "agents": { "loan-host": { "mode": "primary" } }
}
```

保存初始配置后，从包含 `four/` 和 `seven/` 的上一级目录运行下面的命令。两次 `git status --short` 都应为空。接着再按各自的文件清单修改。

```powershell
foreach ($project in @('four', 'seven')) {
  git -C $project init -q
  git -C $project add -- opencode.json
  git -C $project -c 'user.name=OpenCode Guide' -c 'user.email=guide@example.invalid' -c commit.gpgSign=false commit -qm '记录初始配置'
  git -C $project status --short
}
```

把下面三个文件放在两个项目目录旁。它们是预装依赖，单独记录文件与哈希。验收脚本同样放在这两个项目之外。

| 预装路径 | 谁维护 | 用途 |
| --- | --- | --- |
| `shared-card/uiWidgets/receiptCard/schema.json` | UI 作者 | 声明共享卡片接收的属性 |
| `shared-card/uiWidgets/receiptCard/receiptCard.json` | UI 作者 | 发布通用查询回执 |
| `support/loan-http.ts` | 测试者 | 记录实参，返回当次回执 |

```json file=shared-card/uiWidgets/receiptCard/schema.json example=dependency
{
  "title": "查询回执",
  "type": "object",
  "properties": {
    "attributes": {
      "lightning:type": "lightning__objectType",
      "required": ["label", "reference", "date"],
      "properties": {
        "label": { "lightning:type": "lightning__textType" },
        "reference": { "lightning:type": "lightning__textType" },
        "date": { "lightning:type": "lightning__dateType" }
      }
    }
  }
}
```

```json file=shared-card/uiWidgets/receiptCard/receiptCard.json example=dependency
{
  "type": "lightning__agentforceWidget",
  "contentBody": {
    "widgetBody": {
      "definition": "tile/widget",
      "children": [
        { "definition": "tile/text", "attributes": { "text": "查询回执", "variant": "h2" } },
        { "definition": "tile/text", "attributes": { "text": "{!$attrs.label}" } },
        { "definition": "tile/text", "attributes": { "text": "{!$attrs.reference} · {!$attrs.date}" } }
      ]
    }
  }
}
```

```ts file=support/loan-http.ts example=dependency
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.LOAN_HTTP_PORT ?? 45976),
  fetch(request) {
    const url = new URL(request.url)
    const reference = url.searchParams.get("reference")
    const date = url.searchParams.get("date")
    if (url.pathname !== "/loans") return new Response("Not found", { status: 404 })
    if (!reference || !date) return new Response("Missing input", { status: 400 })
    const input = { reference, date }
    const output = { caption: "回执-" + crypto.randomUUID(), loanNumber: reference, asOf: date, status: "found" }
    console.log("loan-http " + JSON.stringify({ input, output }))
    return Response.json(output)
  },
})
console.log("loan-http-ready " + server.port)
```

从上一级目录运行 `bun run support/loan-http.ts`。默认监听 `127.0.0.1:45976`。改了 `LOAN_HTTP_PORT` 时，在 OpenCode 服务进程中把 `LOAN_HTTP_ORIGIN` 指到同一端口。

## 日常接入（4 个文件）

以下路径相对于 `four/`。改 1 份配置，新增 3 个文件。沿用已有宿主的入口，在配置里启用业务包、挂接职责版本并授予两个工具的权限。

| 路径 | 变更 | 谁维护 | 写什么 |
| --- | --- | --- | --- |
| `opencode.json` | 修改 | 宿主维护者 | 启用包、采用版本、授权 |
| `loan/lookup.subagent.yaml` | 新增 | 职责作者 | 职责、指令和可用 Action |
| `loan/lookup.action.yaml` | 新增 | Action 作者 | 参数、目标、输出可见性和卡片绑定 |
| `loan/lookup.ts` | 新增 | 接口开发者 | 调 HTTP，保留接口字段名 |

```json file=opencode.json example=four
{
  "experimental": { "action_ui": true, "action_subagents": true },
  "plugins": ["../shared-card", "./loan"],
  "default_agent": "loan-host",
  "agents": {
    "loan-host": { "mode": "primary", "subagents": { "loan.lookup": "v1" } }
  },
  "permissions": [
    { "action": "*", "resource": "*", "effect": "deny" },
    { "action": "loan_lookup", "resource": "*", "effect": "allow" },
    { "action": "show_action_result", "resource": "*", "effect": "allow" }
  ]
}
```

```yaml file=loan/lookup.subagent.yaml example=both
name: loan.lookup
version: v1
description: 查询借展件的状态和回执。
instructions: >
  查借展状态时调用 loan_lookup，保留用户给出的编号。
  日期缺失时省略 date，由原生表单收集。
  用户要求回执卡时，用 loan_lookup 返回的 resultId 调用
  show_action_result，只传 resultId。用户只要文字时直接答复。
actions: [loan_lookup]
```

```yaml file=loan/lookup.action.yaml example=both
name: loan_lookup
description: 查询借展件的状态。用户未给日期时省略 date。
scope: subagent
target: { kind: typescript, file: lookup.ts, export: lookup }
inputs:
  reference: { type: text, title: 借展编号, is_required: true }
  date: { type: date, title: 查询日期, is_required: true, is_user_input: true }
outputs:
  receipt:
    type: { caption: text, loanNumber: text, asOf: date }
    is_displayable: true
    filter_from_agent: true
  status: { type: text }
renderer:
  output: receipt
  widget: receiptCard
  bindings:
    label: receipt.caption
    reference: receipt.loanNumber
    date: receipt.asOf
```

```ts file=loan/lookup.ts example=both
export async function lookup({ reference, date }: { reference: string; date: string }) {
  console.log("loan-target " + JSON.stringify({ reference, date }))
  const url = new URL("/loans", process.env.LOAN_HTTP_ORIGIN ?? "http://127.0.0.1:45976")
  url.search = new URLSearchParams({ reference, date }).toString()
  const response = await fetch(url)
  if (!response.ok) throw new Error("查询失败 " + response.status)
  const receipt = await response.json()
  return { receipt, status: receipt.status }
}
```

`is_user_input` 让原生表单补齐缺失的日期。`receipt` 给用户看，模型只收到 `status` 和结果引用。Renderer 把 `caption`、`loanNumber`、`asOf` 映射为卡片的 `label`、`reference`、`date`。共享包 `shared-card` 只发布卡片资源。

## 从零完整定制（7 个文件）

以下路径相对于 `seven/`。复制上面职责、Action、目标三个片段，使用本节配置，把 Action 的 `widget` 指向新卡片。改 1 份配置，新增 6 个文件。

| 路径 | 变更 | 谁维护 | 写什么 |
| --- | --- | --- | --- |
| `opencode.json` | 修改 | 宿主维护者 | 启用包、引用主 Agent、采用版本、授权 |
| `loan/lookup.subagent.yaml` | 新增 | 职责作者 | 同四文件例的职责 |
| `loan/lookup.action.yaml` | 新增 | Action 作者 | 同四文件例，调整 `widget` |
| `loan/lookup.ts` | 新增 | 接口开发者 | 同四文件例的目标 |
| `loan/main.agent.yaml` | 新增 | 主 Agent 作者 | 全局指令、变量和入口规则 |
| `loan/uiWidgets/loanReceipt/schema.json` | 新增 | UI 作者 | 新卡片的属性名和类型 |
| `loan/uiWidgets/loanReceipt/loanReceipt.json` | 新增 | UI 作者 | 同名 HXL 组合和显示内容 |

```json file=opencode.json example=seven
{
  "experimental": { "action_ui": true, "action_subagents": true },
  "plugins": ["./loan"],
  "default_agent": "loan-host",
  "agents": {
    "loan-host": { "mode": "primary", "main_agent": "loan-main", "subagents": { "loan.lookup": "v1" } },
    "loan-host-alt": {
      "mode": "primary",
      "main_agent": "loan-main",
      "subagents": { "loan.lookup": "v1" },
      "permissions": [{ "action": "loan_lookup", "resource": "*", "effect": "deny" }]
    }
  },
  "permissions": [
    { "action": "*", "resource": "*", "effect": "deny" },
    { "action": "loan_lookup", "resource": "*", "effect": "allow" },
    { "action": "show_action_result", "resource": "*", "effect": "allow" }
  ]
}
```

```diff file=loan/lookup.action.yaml example=seven
-  widget: receiptCard
+  widget: loanReceipt
```

```yaml file=loan/main.agent.yaml example=seven
name: loan-main
system: 处理借展查询，按用户的要求决定是否展示回执卡。
variables: { lane: loan }
subagent_routes:
  - target: loan.lookup
    when: { field: lane, equals: loan }
```

```json file=loan/uiWidgets/loanReceipt/schema.json example=seven
{
  "title": "借展回执 · 自定义",
  "type": "object",
  "properties": {
    "attributes": {
      "lightning:type": "lightning__objectType",
      "required": ["label", "reference", "date"],
      "properties": {
        "label": { "lightning:type": "lightning__textType" },
        "reference": { "lightning:type": "lightning__textType" },
        "date": { "lightning:type": "lightning__dateType" }
      }
    }
  }
}
```

```json file=loan/uiWidgets/loanReceipt/loanReceipt.json example=seven
{
  "type": "lightning__agentforceWidget",
  "contentBody": {
    "widgetBody": {
      "definition": "tile/widget",
      "children": [
        { "definition": "tile/text", "attributes": { "text": "借展回执 · 自定义", "variant": "h2" } },
        { "definition": "tile/text", "attributes": { "text": "{!$attrs.label}" } },
        { "definition": "tile/text", "attributes": { "text": "{!$attrs.reference} · {!$attrs.date}" } }
      ]
    }
  }
}
```

`main_agent` 按名称引用声明。两个宿主共用同一入口，各自选择职责版本并授权。例中的 `loan-host-alt` 拒绝查询。需要调整共同入口时改 `loan/main.agent.yaml`，已有的文件也计一次改动。只有多个 Action 要共用输出结构或默认 Renderer 时，才额外提取 `*.type.json`，并把这份文件计入。[语法速查](./syntax.md)

## 在原生聊天核对

按快速入门启动同一构建的服务和 Web App，分别打开 `four/` 和 `seven/` 作为项目，选择 `loan-host`。使用现有模型配置。两例的正向验收都选 `chat-latest` 的「立即」档。[打开原生聊天](./README.md#2-打开原生聊天)

```text
查借展件 EX-17 的状态，给我回执卡
```

每例各开一个新会话。表单只应出现「查询日期」。填 `2027-03-12`。提交前目标和 HTTP 都是 0 次，提交后各 1 次。HTTP 应收到 `GET /loans?reference=EX-17&date=2027-03-12`。把日志中当次 `caption` 和卡片上的回执核对一遍。选择结果和刷新都复用这次结果。

| 项目 | 预期卡片 |
| --- | --- |
| `four/` | `receiptCard` 显示「查询回执」、当次 `caption`、`EX-17`、`2027-03-12`。预装文件哈希一致，提供方目标调用 0 次。 |
| `seven/` | `loan-main` 的入口命中 `loan.lookup`。`loanReceipt` 显示「借展回执 · 自定义」及同一组接口字段。 |

用 `git status --short --untracked-files=all` 核对两张表。分别应为 3 增 1 改、6 增 1 改，删除均为 0。记录模型初次给出的参数、表单提交后的实参、HTTP 回执和选中的 Widget。这些数据可以和原生聊天截图对照。
