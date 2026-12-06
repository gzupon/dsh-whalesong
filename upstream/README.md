# 上游提案：子代理 per-call system-prompt sections

状态：**draft，未提交**（2026-12-06）。详细设计见 `docs/01-记忆投影设计-v4.3.md` §23；可直接提交的 issue 正文见 [issue-subagent-prompt-sections.md](issue-subagent-prompt-sections.md)。

## 为什么需要

鲸歌的 `whale_consult` 要把每次调用冻结的「出境投影计划」放进子代理的 **systemPrompt**。当前公开的 `SubagentStartRequest` 没有这个入口，只能把计划拼进首条 `prompt`，计划于是变成会话历史里的 user 消息（可能被压缩、回声，也像一条用户授权）。这是 docs/02 记录在案的 §14 偏差。

## 上游现状（2026-12-06 复核）

- master 的 `packages/subagent/subagent/src/types.ts`：`SubagentStartRequest` 仍只有 `cwd / agentPreset / label / prompt / parent / signal / agentOptions / outputSchema / maxDepth`，没有 `setup`、`systemPrompt`、`promptSections`。
- 本地子代理的 system 段由 manager 内部的 child `setup` 注册（persona 等）；公开 `startActivation` 不暴露 setup。
- 上游设计把 persona / 工具组合归 **agent preset**；subagent 工具已移除 per-call `persona` / `toolFilter`，要求用预设组合。因此「每次调用注入 system 段」不是现成方向，提案的接受面需上游判断。
- GitHub issue 搜索无同名提案（`promptSections` / `subagent system prompt` 均为 0 条）。

参考：
- https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/packages/subagent/subagent/src/types.ts
- https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/docs/subsystems/subagent.md
- https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/.agents/notes/implemented/feature/2026-07-12-subagent-persona-tool-filter-and-depth.md

## 本目录文件

- `issue-subagent-prompt-sections.md`：GitHub issue 正文草稿（英文，含 API 提案、语义、验收、备选方案）。
- 提交方式：复制正文到 https://github.com/deepseek-ai/deepseek-harness/issues/new（需要 GitHub 账号；本机没有 `gh` CLI，未代发）。

## 提案落地后的鲸歌改动

1. `whale_consult` 调 `startActivation` 时加：
   ```js
   promptSections: [{ name: 'whale.plan', order: 100, text: plan.text }]
   ```
2. 删掉 `【鲸歌 · 出境投影计划】` 包装；`prompt` 只留任务。
3. docs/02 的 §14 偏差改「已闭合」；加断言：activation 收到 `promptSections`，子代理首次 systemPrompt 含计划文本，首条 user 消息只含任务。
4. 若上游选择 `capabilities.promptSections`，在 `whale_consult` 里检查 `subagents.getProvider(provider).capabilities`，不支持就明确报错，不静默降级。

## 如果上游不接

不要空等。两条路：

- 维持现状（计划当首条 user 消息），偏差继续记录；
- 鲸歌自己做 direct driver：`ctx.agentLoop.createAgent({ setup })` + `followup()` + `whenIdle()` + `dispose()`，在 setup 里注册 system 段。它能拿到 per-call system 段，但绕过 subagent seam 的容量、目录、取消和清理，需额外测试并发、取消、卸载。
