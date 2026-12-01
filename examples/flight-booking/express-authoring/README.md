# 用 Skill 制作航班报价 Widget

先从仓库根目录运行 `bun install --frozen-lockfile`，再到 `examples/flight-booking` 安装示例依赖。下面使用 Bun 1.4.4 和 PowerShell 7。临时项目复用现有 `flight_search` 和模拟 MCP。

```powershell
bun install --frozen-lockfile --ignore-scripts
$project = Join-Path ([IO.Path]::GetTempPath()) ('opencode-offer-' + [Guid]::NewGuid())
$widget = bun run express-authoring/prepare.ts $project
bun run express-authoring/compile.ts --skill
```

1. 将输出的 `opencode-a2ui-author` Skill 和[初稿要求](sample/brief.md)交给模型。把 `<a2ui>` 标签内的文本保存为 `quote.express`。模型使用的 Skill 由 `@a2ui/agent@0.2.1` 从 Basic Catalog 生成。编译、预览和聊天使用 `@a2ui/web_core@0.16.1` 的 v1.0 Catalog，注册 `Button`、`Column`、`Row` 和 `Text`。作者侧 `Text` 可用的原生变体为 `body` 和 `caption`。[A2UI Skill](https://github.com/a2ui-project/a2ui/blob/c33d629d2a31595585d04bd059cf1d4fe93bdb85/skills/a2ui/SKILL.md) · [Express 语法](https://github.com/a2ui-project/a2ui/blob/780bb6f0803d90a237d47e9bf733d3389680968f/specification/proposals/express/a2ui_express.md)
2. 编译并启动预览。打开终端打印的地址，在「样例记录」切换 0、1、3 条。每条样例都用编译好的 `flightOffer.json` 渲染。

   ```powershell
   bun run express-authoring/compile.ts quote.express $widget
   bun run express-authoring/serve.ts $widget express-authoring/sample/quotes.json
   ```

3. 将初稿和[修改要求](sample/revision.md)交给同一 Skill，用回复更新 `quote.express`。复跑上面两条命令。也可用[修改后的源模板](sample/flight-offer.express)直接复跑。相同源和锁定依赖会生成相同的 `flightOffer.json`，可用 `Get-FileHash` 核对。

   | 样例 | 预期画面                                                                     |
   | ---- | ---------------------------------------------------------------------------- |
   | 0 条 | 显示「此样例没有记录。」                                                     |
   | 1 条 | 杭州 → 成都、2027-03-12、FB101。票价 ¥680 在左，08:10–10:25 在右，两者同排。 |
   | 3 条 | 共三张卡，依次为 FB101、FB205、FB312。                                       |

4. 在另一个临时 Widget 目录复制同一份 [`schema.json`](sample/schema.json)，分别编译 `root = VendorBadge("custom")` 和 `root = Text($/privateFare)`。前者指出 `VendorBadge`，后者指出 `root.text` 和 `/privateFare`。两次都退出 1，目录中都没有生成同名 Widget JSON。
5. 在启动服务的终端设置独立数据库和调用日志，再按项目指南启动当前分支服务与原生 Web App。用已配置的模型打开 `$project`，选 `flight-desk`，发送「查杭州到成都 2027-03-12 的模拟航班。使用 flight_search 查询，再用 show_action_result 展示这次结果。只看报价。」[`renderer.yaml`](sample/renderer.yaml) 把现有工具的第一条报价映射到同一份 `flightOffer.json`。卡片应与单条预览显示同样的值及左右布局。[原生聊天启动步骤](../../../docs/business-subagents/README.md#2-打开原生聊天)

   ```powershell
   $env:OPENCODE_DB = Join-Path $project 'sessions.db'
   $env:FLIGHT_MCP_CALL_LOG = Join-Path $project 'mcp-arrivals.jsonl'
   ```

生成、预览和校验期间，MCP 的 `tools/call` 日志应为空。发送聊天查询后应增加一条 `search` 入站记录。

实测初稿和修改各有 1 次设计时模型请求。聊天查询前 MCP 实收 0 次。两端从已挂载 Surface 读取的模板 SHA-256 均为 `9065089c8ecf80ebfa61e93dc44b80f566fe8a1f362be3bd858e366b64f96967`。[初稿](screenshots/draft.png) · [修改后](screenshots/revised.png) · [原生聊天](screenshots/native.png)

在 `examples/flight-booking` 运行 `bun test express-authoring/compile.test.ts`，复跑编译与拒绝发布的回归。
