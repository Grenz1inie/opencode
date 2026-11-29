# 档案取阅预约 Action 示例

在 OpenCode 原生聊天里预约一条模拟的档案取阅。示例通过 Location 的插件入口加载，使用已有表单控件和 Widget 节点。执行目标只在内存里记录调用并返回回执。

验收固定的宿主是 [dev 合入 PR #44 的提交](https://github.com/Grenz1inie/opencode/commit/a1d16fdbf0e172b4a1d4c6e27bdaeb07894a7b81)。[逐项验收记录](./ACCEPTANCE.md)包含可控模型的回归和真实模型抽验。

## 加载扩展

1. 签出上述宿主提交，运行 `bun install --frozen-lockfile`。另建一个临时 Git 项目用于聊天，将 `index.ts` 复制到独立的插件目录。以下步骤以 PowerShell 7 为例。
2. 在临时项目根目录创建 `opencode.json`，把 `file:///C:/demo/archive-pickup-extension` 换成含有 `index.ts` 的插件目录的绝对文件 URL。

```json
{
  "experimental": { "action_ui": true },
  "plugins": [{ "package": "file:///C:/demo/archive-pickup-extension" }],
  "permissions": [
    { "action": "*", "resource": "*", "effect": "deny" },
    { "action": "schedule_archive_pickup", "resource": "*", "effect": "allow" }
  ]
}
```

3. 从固定宿主根目录分别启动服务与原生 Web App。服务会打印本地连接密码。

```powershell
bun run --cwd packages/cli dev serve --hostname 127.0.0.1 --port 46820 --cors http://127.0.0.1:46821
```

```powershell
$env:VITE_OPENCODE_SERVER_PORT = '46820'
bun run --cwd packages/app dev --host 127.0.0.1 --port 46821 --strictPort
```

4. 在浏览器打开 [原生 Web App](http://127.0.0.1:46821/)。在连接页面点击 `Use password`，填写服务器地址 `http://127.0.0.1:46820` 和终端打印的本地服务密码，再点击 `Connect`。打开临时项目，从聊天里选择已配置且支持工具的模型。示例沿用现有模型配置。

## 从聊天重走流程

- 发送「预约档案取阅，编号 ARC-3501，馆区 Central Archive，取阅台 Desk A」，保留编号和柜台，只补 `Pickup date`。填 `2026-12-16` 后看到 `ARCHIVE-A` 回执。
- 新开会话，发送「预约档案 ARC-3502，2026 年 12 月 18 日，馆区 South Archive」。具名 `Archive collection desk` Editor 预填馆区，填写取阅台 `Desk S` 后提交完整的 `collectionDesk` 对象。
- 在已完成的卡片点击 `Change pickup date`。表单只开放日期，可将首条预约改为 `2026-12-21`。提交后原卡显示最新保存的回执，刷新或重开会话仍能看到。
- 如需核对一次会话的调用，从会话 URL 读取 `ses_…`，将临时项目绝对路径和该 ID 填入以下命令。回执中的 `marker` 与调用记录里的 `target` 对应。

```powershell
$demoLocation = [Uri]::EscapeDataString('C:/demo/archive-pickup-project')
$demoSession = 'ses_...'
$demoCredential = [PSCredential]::new('opencode', (Read-Host 'Local server password' -AsSecureString))
$demoTrace = Invoke-RestMethod -Method Post -Authentication Basic -Credential $demoCredential `
  -AllowUnencryptedAuthentication -ContentType 'application/json' `
  -Uri "http://127.0.0.1:46820/api/rpc/example.archive-pickup/trace?location%5Bdirectory%5D=$demoLocation" `
  -Body (@{input = @{sessionID = $demoSession}} | ConvertTo-Json -Compress)
$demoTrace.output | ConvertTo-Json -Depth 8
```

## 修改声明

| 用途 | 示例 |
| --- | --- |
| 登记动作与执行目标 | `context.experimental.action.register` 接收一份 catalog。`actions[].target` 对应 `targets` 中的注册名。两个模拟执行器分别返回 `ARCHIVE-A` 与 `ARCHIVE-B`。 |
| 引用和提供类型 | 日期和编号引用标准类型。`types` 提供自定义对象 `archiveCollectionDesk` 和输出 `archivePickupReceipt`。 |
| 采集复合输入 | `editors.archiveCollectionDesk.lightningDesktopGenAi` 声明字段路径和控件，宿主提交对象时按命名类型校验。 |
| 展示输出 | `archive/pickup-renderer` 把可展示的 `receipt` 交给 `archive/pickup-receipt` Widget。节点从 `$attrs` 绑定回执字段。 |
| 后续操作 | `change-pickup-date` 声明操作 ID、编辑字段和当前条件。宿主复用已保存的其余参数，执行仍由已登记目标完成。 |

在插件源码把 `actionName` 改为 `book_archive_collection`，Action 和调用记录都引用这个常量。在项目配置同步改写 `permissions` 中的动作名称，重新加载服务后用新会话复测。随后把 `activeTarget` 从 `archive-local-a` 改为 `archive-local-b`。发送「预约档案 ARC-3503，2026 年 12 月 19 日，馆区 East Archive，取阅台 Desk B」，回执显示 `ARCHIVE-B`，该会话的调用记录应只有一条 `archive-local-b`。

把 `experimental.action_ui` 设为 `false` 并重新加载服务，新会话的模型工具列表不再提供该 Action。移除该项目的 `plugins` 条目可以卸载示例。恢复配置后用新会话再次发送提示词。
