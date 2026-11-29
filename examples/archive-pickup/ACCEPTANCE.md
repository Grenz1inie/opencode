# #35 验收记录

宿主固定为 `a1d16fdbf0e172b4a1d4c6e27bdaeb07894a7b81`，即 PR #44 合入后的 `dev`。所有交互都在该提交构建的 OpenCode 原生聊天里完成，浏览器和服务各自使用临时数据目录。会话和调用 ID 用于对应同一次运行中的表单、模型工具数据、目标记录与卡片。[结构化证据](./acceptance.json) · [接入说明](./README.md)

另用接入说明中的独立服务与原生 Web App 启动配置，在干净浏览器里走通 `Use password`、补日期、出卡、改日期和刷新。两次提交各执行一次，刷新新增目标调用 **0** 次。记录位于验收数据的 `guide`。

## 接入范围

| 阶段 | 涉及的变更 |
| --- | --- |
| 建设扩展点 | Location 级 Action 和目标注册、输入校验、具名 Editor 与确认。[注册 #36](https://github.com/Grenz1inie/opencode/pull/36) · [输入 #37](https://github.com/Grenz1inie/opencode/pull/37) · [确认 #38](https://github.com/Grenz1inie/opencode/pull/38) |
| 建设扩展点 | 输出投影、组件和 Widget 绑定、消息及链接分派。[输出 #39](https://github.com/Grenz1inie/opencode/pull/39) · [组件 #40](https://github.com/Grenz1inie/opencode/pull/40) · [按钮 #41](https://github.com/Grenz1inie/opencode/pull/41) |
| 建设扩展点 | 确定性操作、配置内 MCP 目标和保存卡片恢复。[后续操作 #42](https://github.com/Grenz1inie/opencode/pull/42) · [MCP #43](https://github.com/Grenz1inie/opencode/pull/43) · [回放 #44](https://github.com/Grenz1inie/opencode/pull/44) |
| 接入档案业务 | 加载 `index.ts` 里的 Action、目标、类型和视图，临时项目的 `opencode.json` 指向该目录并启用开关。分支文件均位于 `examples/archive-pickup/`。宿主核心、聊天渲染器和公共分派器的新增业务分支、中央业务名单条目均为 **0**。 |

通过 `git diff --name-only a1d16fdbf0...HEAD` 可以核对交付范围。原始、改名和换目标的实例都使用同一宿主构建，实例之间只替换扩展代码和加载配置。禁用 `action_ui` 的临时项目仍可查到空调用记录，模型请求中没有该 Action。

## 固定宿主逐项验收

| #25 验收项 | 同一聊天入口的观察 | 可复查证据 |
| --- | --- | --- |
| 1. 接入未知业务 | `schedule_archive_pickup` 补日期并显示 `ARCHIVE-A`，改成 `book_archive_collection` 后使用原有具名 Editor 仍显示回执。将声明从 A 改到 B，以 `ARC-3503`、`2026-12-19`、`East Archive`、`Desk B` 提交，模型参数、目标记录和卡片一致，A **0**、B **1**。 | `extension` 保留了提示词、草稿、模型工具结果、实参、计数和会话。 [示例](./index.ts) · [验收数据](./acceptance.json) |
| 2. 补参、确认和计数 | 补参只打开日期，保留仪器编号与站点。具名 Editor 保留完整对象中未编辑的部分。表单、执行确认、宿主权限等待期间目标调用均为 **0**，完成所需步骤后为 **1**。取消、拒绝、缺少不可采集字段、状态变化均为 **0**。 | `inputAndConfirmation` 按次记录表单字段、Editor、模型工具数据、实参与各检查点的调用数。 [输入测试扩展](../../packages/core/test/fixture/action-input/index.ts) · [确认测试扩展](../../packages/core/test/fixture/action-confirmation/index.ts) · [验收数据](./acceptance.json) |
| 3. 组件独立复用 | 原版 Pronto 门店菜单和独立检查视图共用一次注册的 `tile/badge`，价格与状态颜色分别随各自的输出变化。两种视图使用同一组件定义，错误节点和属性都能定位。读取原件前后 SHA-256 均为 `63c1893b9bdd16bc5df046da6602f3aa91eae0de3dddbffcba7a6877226c1f83`。 | `componentReuse` 记录两种视图绑定值、模型调用及运行前后哈希。原件来自固定提交 `688614e240ce6f30740539ef0b438b4b724b0fba`。 [原版资源](https://github.com/trailheadapps/pronto/blob/688614e240ce6f30740539ef0b438b4b724b0fba/src-base/main/default/uiWidgets/storefrontMenu/storefrontMenu.json) · [组件扩展](../../packages/core/test/fixture/action-components/index.ts) · [验收数据](./acceptance.json) |
| 4. 三类交互 | 原版无节点 ID 的按钮点击只加入 **1** 条绑定对象的消息。模型只回复的用例目标调用 **0**，选择工具的用例 **1**。允许链接打开声明地址，目标调用 **0**。确定性改期与主动重试仅各调用 **1** 次，改按钮文字后仍按操作 ID 执行。条件为假时工具退出模型候选，过期、跨会话或重复事件增量均为 **0**，并发两次送达合计 **1** 次。 | `interactions` 包含绑定文字、链接、模型选择、操作 ID、参数和目标计数。 [按钮测试扩展](../../packages/core/test/fixture/widget-action-dispatch/index.ts) · [后续操作扩展](../../packages/core/test/fixture/action-followups/index.ts) · [验收数据](./acceptance.json) |
| 5. 输出可见性与错误 | `ARCHIVE_SHARED_NORMAL` 同时进入卡片和模型工具结果，`ARCHIVE_USER_NORMAL` 进入用户卡片及详情，`ARCHIVE_MODEL_NORMAL` 只进模型，`ARCHIVE_NEITHER_NORMAL` 两边均没有。重开保留用户投影，失败路径保留目标、字段、类型或资源诊断。空列表、执行错误、结构错误、缺少 Renderer、缺少 Widget 和错误属性分别核对。 | `visibility` 保留时间线文本、实际模型工具结果与回放文本，`replay` 记录重连和失效事件后的投影检查。 [输出测试扩展](../../packages/core/test/fixture/action-output-contract/index.ts) · [验收数据](./acceptance.json) |
| 6. 兼容已有业务 | 航班保留杭州、成都，只补日期并出卡。改期到 12 月 6 日，另一张 12 月 8 日失败卡经手动重试恢复。Case 用 `c/caseInputEditor` 提交含标题、优先级和描述的完整对象。Pronto 的直接、Invocable 包装与旧配置入口均返回相同的两条评价。恢复历史航班卡的目标调用增量为 **0**。 | `compatibility` 保存参数、计数和结果，三种 MCP 入口各有会话、调用、模型结果和界面投影。`replay.historic` 保留 #1 验收的原始卡片标识和改期后的投影。 [MCP 评价扩展](../../packages/core/test/fixture/action-mcp-reviews/index.ts) · [旧航班回放测试](../../packages/core/test/plugin/flight-reschedule.test.ts) · [历史卡片截图](https://github.com/user-attachments/assets/69777905-22ba-4554-8f26-37175dca406a) · [验收数据](./acceptance.json) |
| 7. 真实模型抽验 | 在单独会话发送自然语言预约 `ARC-3527`。浏览器显示 **OpenAI / Chat Latest (Instant)**，会话助理工具记录为 `openai/chat-latest`、`default` 变体。模型选择 `schedule_archive_pickup`，A 实际收到档案编号、`2026-12-17`、`River Archive`、`Desk C` 一次，卡片显示相同数据和 `ARCHIVE-A`。 | `realModel` 保留原始提示词、模型和模式、实际工具选择、执行记录与用户卡数据。 [验收数据](./acceptance.json) |
