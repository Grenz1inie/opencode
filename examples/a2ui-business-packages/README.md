# 四文件与七文件 A2UI 接入

两个项目都查询合作方已有的模拟机票订单。`four` 复用预装包发布的 `flightReceipt`，`seven` 发布自己的 `partnerReceipt`。项目使用相同的基线版本。

## 准备项目

在仓库根目录运行。`prepare.ts` 先保存两个 Git 基线，再写入接入者的文件。提供方业务包提前装入基线。测试接口和提供方依赖位于项目目录之外。

```powershell
$sample = Join-Path ([IO.Path]::GetTempPath()) ("opencode-a2ui-package-" + [Guid]::NewGuid())
bun examples/a2ui-business-packages/prepare.ts $sample
bun install --cwd $sample --frozen-lockfile --production --ignore-scripts
git -C (Join-Path $sample four) status --porcelain=v1 --untracked-files=all
git -C (Join-Path $sample seven) status --porcelain=v1 --untracked-files=all
$sample
```

文件清单和基线 SHA-256 在 `$sample/manifest.json`。复用现有卡共 4 个文件（1 改 3 增），发布自定义卡共 7 个文件（1 改 6 增）。两例均无删除，共用的 `opencode.json` 在每个项目各计一次。

| 路径 | 四文件 | 七文件 | 内容 |
| --- | --- | --- | --- |
| `opencode.json` | 修改 | 修改 | 启用包、挂接版本、授权 |
| `partner/lookup.subagent.yaml` | 新增 | 新增 | `partner.lookup@v1` 的职责和 Action |
| `partner/lookup.action.yaml` | 新增 | 新增 | 表单、目标和 Widget 字段映射 |
| `partner/lookup.ts` | 新增 | 新增 | 调用合作方接口 |
| `partner/main.agent.yaml` | | 新增 | 可移植入口 `partner-main` |
| `partner/uiWidgets/partnerReceipt/schema.json` | | 新增 | 新卡公开属性 |
| `partner/uiWidgets/partnerReceipt/partnerReceipt.json` | | 新增 | A2UI 模板和数据路径 |

## 原生聊天验收

在单独的终端启动模拟接口。每次收到查询，它会打印实际实参和回执。

```powershell
bun examples/a2ui-business-packages/fixture-api.ts
```

启动 OpenCode 服务前，在服务所在终端把 `PARTNER_PROVIDER_LOG` 设为 `$sample` 下的绝对路径，例如 `$sample/provider-calls.jsonl`。这个日志只记录预装提供方收到的 `tools/call`。用当前分支启动服务和原生 Web App。[原生聊天启动步骤](../../docs/business-subagents/README.md#2-打开原生聊天)

1. 打开 `four`，选 `partner-host`，发送「查合作方订单 OTA-17，给我回执。」
2. 在日期表单填 `2027-03-12`。模拟接口收到 `GET /bookings?reference=OTA-17&date=2027-03-12`，共享回执显示 `PARTNER-OTA-17`。提供方入站日志为空。
3. 打开 `seven`，分别用 `partner-host` 和 `partner-host-alt` 新建会话，用 `OTA-23` 和 `OTA-29` 重复查询。两个宿主分别挂接 `partner.lookup@v1`，共用 `partner-main`，各显示自己的「合作方查询回执」。

| 方案 | 接口字段 | Action 输出路径 | Widget 属性 | A2UI 路径 | 卡片值 |
| --- | --- | --- | --- | --- | --- | --- |
| 四文件 | `confirmation` | `booking.confirmation` | `reference` | `/reference` | `PARTNER-OTA-17` |
| 七文件 | `confirmation` | `booking.confirmation` | `receiptCode` | `/receiptCode` | `PARTNER-OTA-23` |

提交日期后，合作方接口应收到 1 次查询，刷新回执后仍为 1 次。四文件例使用提供方发布的卡，实际查询由当前项目发给合作方，提供方业务调用为 0 次。

## 文件清单回归

```sh
cd examples/a2ui-business-packages
bun test files.test.ts
```
