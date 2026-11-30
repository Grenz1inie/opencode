# 业务子智能体最小示例

[中文快速入门](../../docs/business-subagents/README.md) · [语法速查](../../docs/business-subagents/syntax.md) · [验收记录](../../docs/business-subagents/acceptance.md)

- [lookup](./lookup/index.ts) 提供查询、报价、输入 Editor 和同请求移交。升级到 v2 后继续提供 v1 采用副本的目标。
- [review](./review/index.ts) 提供需确认的审批、审批 Widget 和主智能体的报价规则目标。
- [host.json](./host.json) 是宿主配置样例。更新其中两个文件 URL 后放到仓库外的聊天项目。

在仓库根目录完成宿主依赖安装后，进入本目录运行：

```sh
bun install --frozen-lockfile --ignore-scripts
bun test example.test.ts
```
