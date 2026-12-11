# DSH-WHALESONG · 更新记录

> **0.1.0 是第一个正式版本。** 之前的 0.2.0 / 0.3.0 / 0.4.0 全部按废案处理：
> 代码、文档、契约层、多套人设包、设置页与 HTTP 路由都不再保留，也不做迁移。

## 0.90.0 — 2026-12-11

pending 分级自动审批：

- 新增 `pending.autoApprove`，默认关；页面开关和 `/pending/settings` 可写。
- 只自动确认 `propose_create`：`state=new`、非 identity、非 subagent 分区、有非空 source。
- revise、stale、无来源、子代理写入继续人工；只对开关打开后的新提案生效。
- 每批自动确认写 `pending-auto-approve` 审计；build 返回 `autoApproved`。
- 测试 283 → **285**。

- `findArchivedRecord` 不再全量读 snapshot；只读 index + 命中 segment 的 offset 一行。
- 新增“删 snapshot 后仍可查”的回归；`readSnapshot` 移除。
- 归档格式不变，仍不接读路径、不裁原账本。测试仍 **283**。

ledger 旁路归档：

- 新增 `lib/ledger-archive.js`：segment 文件 + snapshot + `recordId/alias → segment/offset` 索引 + manifest。
- 只读 `ledger.jsonl`，不裁剪、不移动、不覆盖；原账本字节不变。
- `readLedgerArchive` 可重放归档；测试与原件 replay 等价，alias 可反查。
- 未接读路径/API，未启用冷存。测试 281 → **283**。

保留期：

- audit 90 天 / 20,000 行；usage 365 天 / 20,000 行；served-plan 180 天 / 5,000 行；双帽先到先删。
- 裁剪在写入路径触发（文件 ≥512KB）；坏行/缺时间戳保守保留。
- 裁 audit 同步删幂等索引；裁 served-plan 同步删 by-id 索引，旧 key 不复活。
- ledger 不接自动裁剪；归档/快照待单独设计。测试 277 → **281**。

D17 索引部分：

- 新增 `<stateDir>/index/<kind>/<hash>.json` 派生 key 索引，文件内带原 key 防碰撞。
- `findServedPlan` / `findIdempotent` 先读索引；未命中回退旧全量扫，旧数据命中后补索引。
- `appendAudit` 在写幂等键时同步写索引；索引失败不挡主流程。
- 测试 274 → **277**；保留期仍未定义，usage/ledger 全量扫描仍在。

D16 capture 双候选收口：

- `bridgeSay` 的 `pendingId` 由 API 传给 `noteBridgeCapture`；capture 成功时精确删除本地兜底候选。
- capture 失败保留候选与投递队列作重试兜底；`noteBridgeCapture` 过 `#commitGate`。
- 新增引擎/API 回归；测试 272 → **274**；协议仍 1.5。

S17 引擎统一 commit 锁：

- `acquireFileLock` 增加同进程 `reentrant`；API 外层锁 + 引擎内层锁不互抢，内层 release no-op。
- `#commitGate` 统一拿 `commit.lock`，覆盖 build/write/confirm/revise/retract/egress/resolve/purge/promote/review/ingest/consult-round/handoff；同步 commit 后 microtask 释放。
- `recordConsultRound` 也过闸门，L3/consult 登记不再绕过锁。
- 新增外部锁挡住引擎 build、同进程重入测试；测试 270 → **272**；协议仍 1.5。

D15 consultId 血缘继承：

- `agent/consult.jsonl` 行新增 `readFrom`（planId/revision/recordIds），`recordConsultRound` 落盘时写入。
- `memory_write` 新增 `consultId`：命中登记后强制 subagent、忽略调用方伪造的 readFrom，继承该轮血缘；查不到 `consult_not_found`。
- 测试 269 → **270**；协议仍 1.5。

## 0.83.0 — 2026-12-11

本地推送（事件，不推正文，不唤醒）：

- 事件源：工作台 `claim/release/bump`（CLI 写）、摄入新 stale / 新提案（build 写）。
- 存储 `<stateDir>/push/events.jsonl`：同 kind+key+分钟去重，环形 500 条。
- 注入：每个会话自己的 systemPrompt 段（order 22），取该会话游标后的最近 5 条 / ≤400 字；取完推进游标，不同会话互不抢。
- 窗口 10 分钟；不推正文、不唤醒、不走微信桥、不额外调模型。
- 配置 `push.enabled`（默认关；本机 profile 已开）；`status.push` 暴露条数与最近时间。
- 测试 266 → 269。

## 0.82.0 — 2026-12-11

工作台 gate：

- `bumpVersion` 默认要求 owner 有 active claim；没有 → `workboard_claim_required`。
- 绕过必须 `--force --reason "…"`；缺 reason → `workboard_reason_required`；force 会记一条 done 审计任务（note=reason）。
- 版本必须严格递增（semver）：相同或更低 → `version_not_increasing`。
- CLI 支持 `--force / --reason`；systemPrompt 提示同步；claim 冲突检测保持。
- 测试仍 266。

## 0.81.0 — 2026-12-10

会话标题（可读性）：

- `transcriptSessions` 的 `title` 不再恒为 null：优先读 DSH 的 `storages/dsh-context/overview-cache.v3/shard-*.json` 里 `sessions[].values.title`；缓存里没有的会话，回退 `storages/session_projcache/sessions/<id>.json` 的 `record.rows.title.val`。
- 只读元数据，不拿正文兜底；标题清洗空白、截 120 字；两处都缺/坏文件回 null。
- 引擎把 `transcript.sessionsRoot`（或默认 `~/.dsh/sessions`）传给列表，缓存目录由它的父目录推出。
- 测试 265 → 266。

## 0.80.0 — 2026-12-10

ingest missing 落账（数据完整性）：

- 根因：`autoDiscardStale=true` 时 `isUsableProposal` 把 `propose_stale` 直接滤掉，missing 只进 `counts`，不落账 → 旧快照永远 active。
- 行为：autoDiscardStale 时 missing 不再排队，直接把目标记录状态写成 `stale`（ledger status op，可逆、可查）；已 stale 不重复写；`retracted` 是终态，不参与 missing 统计。
- `status.ingest` 新增 `staled`（本次真正落成 stale 的条数）；`proposals` 仍为 0。
- 测试 264 → 265。

## 0.79.4 — 2026-12-10

相关层为 0 时标原因：

- 相关层的候选只在有 `taskText` 时生成；本地注入没有任务文本，所以 `0/配额` 是正常态。
- 计划预览里，`relevant` 若 used=0 且 dropped=0，行尾补「需任务文本」。
- 测试仍 264；页面刷新后生效。

## 0.79.3 — 2026-12-10

三张卡不再永远显示「无封条」：

- 这一行原来在没有 hash 时硬编码「无封条」；哈希封条 0.5.0 就删了，所以三张卡永远挂着同一句像告警的字。
- 改为：有 hash 显示短哈希；没有则显示该卡自己的链校验状态（`status.verify[kind].ok` → 「链校验通过」/「链未校验」）。
- 测试仍 264；页面刷新后生效。

## 0.79.2 — 2026-12-10

总览「失败」行修正：

- 这一行以前直接显示 `state.notice`，连「预算已保存」这种成功提示也落在「失败」里。
- 改为 `status.write.rejected` 的计数：0 显示「无」，否则「N 次拒写」；成功/失败提示仍走页面底部横幅。
- 测试仍 264；页面刷新后生效。

## 0.79.1 — 2026-12-10

预算面板空值修复：

- `obj()` 对 `null` 返回 `null` 而不是 `{}`；`status.budgetSettings.layerCaps` 默认是 `null`，页面读 `budgetCaps.identity` 直接炸。
- 三处 `obj(...) || {}`：budgetInfo / budgetCaps / budgetQuotas；缺省配额时回退到计划层。
- 测试仍 264；页面刷新后生效。

## 0.79.0 — 2026-12-10

每层预算上限（policy v8）：

- `budgetPlan` 支持 `layerCaps`：只往下削、不往上借；0 = 整层关闭（usedTokens=0）；reserve 不参与。
- `resolveBudget` / `#budgetOverrides` 接运行时设置：`settings.json.budget.promptBudgetTokens/layerCaps` 优先，配置给默认值。
- 预算与 caps 进 `budgetConfig` 与 planId：改上限会让旧计划失效。
- `POST /budget/settings`（写入口）；`status.budgetSettings` 暴露当前值、每层配额与上下限。
- 页面「提示段预览」加预算调节器：总预算 + 每层上限（留空=默认，0=关闭）。
- `selectLayer`：配额 0 或小于层头开销 → 整层关闭，不再记 overhead。
- 测试 263 → 264。

## 0.78.1 — 2026-12-10

本地注入不再被 registry 回退顶掉：

- 根因：`#estimatorFor` 对本地注入（无 modelId）也走 `registry.resolve(null)`，registry 对空 key 返回保守回退 → `status.estimator` 是 host，`plan.estimator` 却是 fallback。
- 修法：无 modelId 时直接用引擎探测到的 estimator；只有显式 modelId 才查 registry（未知仍回退 + `unknown_estimator`）。
- 测试 260 → 261。

## 0.78.0 — 2026-12-10

工作台「进门先看」：

- 新增 systemPrompt 段 `workboard`（order 21）：`config.workboard.enabled=true` 时注入「先 read / claim / release / bump」约定；默认关。
- 配置模板补 `workboard.enabled/command`；本机 profile 打开，重载后已生效。
- 重载验证：协议 1.5；`/transcript/tail` 12 条里 8 条 assistant（0.76.1 结构修复生效）；新提示段已出现在组装结果里。
- 工作台自用：claim → bump 0.78.0 → release done，全程走 CLI。
- 测试仍 260。

## 0.77.0 — 2026-12-10

多会话同步：跨会话模型面 + 共享工作台（S24/S25）：

- S24：`assistant/message` 双形状抽取（`data.message.content` / `data.message.source`），跨会话 tail 不再只回 user；真实会话 43 → 256 条。
- S25：新增 `lib/workboard.js` + `scripts/workboard.mjs` + `WORKBOARD.json`（`whalesong/workboard@1`）——版本号、任务认领、文件冲突检测，同目录锁 + 原子写。
- 设计文档 v4.5 补 §24.9/§24.10 与 S19–S25 清单。
- 测试 259 → 260。

## 0.76.1 — 2026-12-10

原文摄入认 assistant 的真实结构：

- `extractTranscriptMessages` 的 `messageText` 兼容 `data.message.content`（assistant/message 真正把消息包在 `data.message` 里）；以前只认 `data.content`，导致 assistant 全部被当空文本丢掉。
- `sourceOf` 同时读 `data.source` 与 `data.message.source`，assistant 的 provider/model 不再丢。
- 真实会话验证：`session-bfaf183d…` 从 43 条（全 owner）变为 256 条 = 50 owner + 206 model。
- 测试 258 → 259。

## 0.76.0 — 2026-12-10

协议收口（whalesong-memory/1.3 → 1.5）：

- `PROTOCOL_VERSION` 升 1.5；`SUPPORTED_PROTOCOLS` 兼容 1.3 / 1.4 / 1.5，旧客户端仍可协商。
- `STORAGE_SCHEMA` 补 `consult@1`（0.71.4 落盘漏报）。
- 设计文档 §18.3 补 D18–D20 定义（三个都已在 0.71.3–0.72.0 修掉）。
- README/设计文档头部与 §16 同步；api/service-process 测试断言更新。
- 测试仍 258。

## 0.75.1 — 2026-12-10

页面晋升错误/版本号：

- 截图 `晋升失败：HTTP 400` 的真实 reason 是 `evidence_unverified`；external untrusted 记录核验证据为 0，后端按设计拒绝。
- `fetchJson` 非 2xx 时优先读 `body.error || body.reason`，不再吞成 HTTP 400。
- 页头移除写死的 `v0.35.0`；无核验证据时禁用「晋升核心」。
- 测试仍 258；协议仍 1.3。

## 0.75.0 — 2026-12-10

S17 M0 租约（部分）：

- M0 引擎构造时写 `service.json`（mode=m0, pid+at）；同进程可重入，别的活 PID 持有则 `service_locked`。
- 陈旧租约按 pid 存活探测清理；M1 共用同一份租约。
- live S18 已通过：授权记录后 agent-loop 创建 child，同名包装可执行。
- 测试 257 → **258**；S17 的“所有 commit 路径统一锁”仍未做；协议仍 1.3。

## 0.74.1 — 2026-12-10

S18 live render 修复：

- 真实 agent-loop 成功创建 child，但 child 工具报 `content.some is not a function`。
- 根因：`ToolOutputDefinition.render` 必须返回 `ContentBlock[]`；child 包装返回了 JSON 字符串。
- `toolOutput` 改为 `[{ type:'text', text: JSON.stringify(value) }]`；补 render 断言。
- 测试仍 257；协议仍 1.3。

## 0.74.0 — 2026-12-10

S14 会话白名单/任务帽：

- `conversationAllowed`：显式名单含 `*` 全放行；名单非空只放名单；空名单本地 owner 私聊默认放行，群聊/外部拒。
- `whale_consult` 前置检查 `maxTaskChars`（超帽 `task_too_large`）、`allowedConversations`（`consult_scope_private`）、host `hostToolScopeAck`（`host_tool_scope_unverified`）。
- 配置模板/README 补三个键；测试 256 → **257**；协议仍 1.3。

## 0.73.0 — 2026-12-10

S18 child 数据面：

- `agent-driver` setup 先注册 fish_status/fish_recall/memory_recall/memory_write 同名包装，再 restrict；注册失败 `child_tool_shadow_unsupported`，不退化为裸 restrict。
- childRecall/childRecallById 走 egress 视图，被拒记录丢弃并计 `leakBlocked`；越权/被拒统一 not_found。
- childStatus 白名单投影；childWrite 强制 subagent 分区、model_inference、继承 readFrom，仍 dry-run。
- 测试 255 → **256**；协议仍 1.3。

## 0.72.2 — 2026-12-10

旧 consult child 识别：

- 0.72.1 重载后实测 `excludedPointers:0`；原因是 `agent/consult.jsonl` 只在新代码里写，旧 child 没登记。
- `readConsultSessions` 增加 legacy 回退：从 `agent/transcript-<sessionId>.jsonl` 文件名识别旧 child。
- 线上重载+摄入验证：`excludedSessions:1`、`excludedPointers:1`，旧 child 指针已清。
- 测试 254 → **255**；协议仍 1.3。

## 0.72.1 — 2026-12-09

审读 S22/S23 修复：

- 删掉 `cordis.patch.yml` 里重复的 `transcript.excludeSessions`。
- `#currentPlan` 加外部信号保护：已有 `plan_expired` / `plan_stale` 时不再被 S23 信号覆盖。
- S22 增加旧索引清理：已排除 child/显式排除会话的指针和 body 从共享索引移除；回执加 `excludedPointers` / `excludedBodies`。
- `docs/01` protocolVersion 表从 1.4 修正为 1.5。
- 测试 253 → **254**。

## 0.72.0 — 2026-12-09

S23 estimator 一致性与 CJK 回退（policyVersion v7）：

- 回退口径 `utf8_bytes_v1`（×1.10）→ `utf8_bytes_040_v1`（×0.40 + 8/边界）；中文不再按约 3.3 token/字超估，identity 层不再被挤空。`plan.js` 的 `estimateConservative` 同步。
- `POLICY_VERSION` → `memory-prompt-v7`；旧计划按设计失效一次。
- 新增 `status.estimatorInconsistent`：registry 有宿主口径而本地注入仍是保守回退时置 true。
- 新计划落盘时 `planSignal` 增加 `estimator_inconsistent` / `identity_starved`；`plan_stale` / `plan_expired` 不被覆盖。
- 真实卡片验证：identity 8/8 入选（旧口径 3/8，丢 5），「你是鲸屿潮生」「你长得像从深海」等段落回归。
- 测试仍 253（estimator/plan 断言更新）。

## 0.71.4 — 2026-12-09

S22 子代理会话隔离：

- 新增 `lib/consult-registry.js`：`recordConsultRound` 追加 `<stateDir>/agent/consult.jsonl`（consultId/sessionId/planId/model/driver/at/status，只追加、不含正文）。
- 原文摄入读该登记，跳过 consult child 会话；新增 `config.transcript.excludeSessions` 显式排除表。
- 摄入回执新增 `excludedSessions` 计数。
- 测试 252 → 253。

## 0.71.3 — 2026-12-09

原文摄入按 source.kind 过滤宿主注入：

- user/message 的 `source.kind` 命中 time-context / runtime-context / skill-catalog / goal / tool-goal / compact-checkpoint / fish-wake / system 时跳过，不再把宿主注入当成用户原话；老宿主没有 source 时保留正文兜底。
- 微信等桥来信（kind=wechat / bridge=true）记为 guest，不再冒充 owner；speakerId 用 sender。
- 正文兜底补 Time sampled / Browser time zone / compact checkpoint / goal 提示。
- 测试 251 → 252。

## 0.71.2 — 2026-12-08

指纹缓存与持久化：

- denied 指纹按 `revision|scopeKey|audience|分钟` 缓存，最多 32 项；写操作失效。
- tail ring 落 `<stateDir>/tail-ring.json`（最多 512 条，归一化片段），重启仍能拦。
- 测试仍 251；新增缓存命中与重启命中用例。

## 0.71.1 — 2026-12-08

S14 指纹边界修复：

- tail 指纹先按 `scopeKey` 过滤，别的会话/timeline 不误杀。
- `deniedEgressFingerprints` 改用 `profile:subagent` 的 eligibilityFilter，覆盖 core + subagent 分区。
- 测试仍 251；新增断言覆盖 allow 后放行、跨 scope 放行、user_turn 放行。

## 0.71.0 — 2026-12-08

S14 统一判定点：

- `lib/egress.js` 新增 `assertEgressPayload`：denied 记录指纹 → `task_contains_denied_record`；tail 指纹 → `task_contains_transcript_excerpt`；`user_turn` 放行。
- 引擎 `deniedEgressFingerprints` 从账本重算被拒记录；`assertConsultTask` 汇总 denied + tail。
- `whale_consult` 在 `agent_composed` 时调用；协议仍 1.3。测试 250 → **251**。

## 0.70.0 — 2026-12-08

S15 页面 + S14 tail 指纹：

- 页面新增「出境授权」卡，按记录 id 开关 `egress.allow`，走 `PATCH /records/{id}/egress`。
- tail 返回的原文进内存 ring（K=8/scope+session）；`agent_composed` 任务复述命中 → `egress_denied + task_contains_transcript_excerpt`。
- `user_turn` 不做该检查；deniedFingerprints 全量收口仍未做。测试 249 → **250**；协议仍 1.3。

## 0.69.0 — 2026-12-08

P0-c 文档收口：

- 新增 `docs/01-记忆投影设计-v4.5.md`：v4.4 正文 + docs/04 增补合并为单一权威视图。
- v4.4 保留历史，docs/04 保留增补源；冲突按 v4.5 末尾增补优先。
- 代码未改，测试仍 249；协议仍 1.3。

## 0.68.0 — 2026-12-08

S15 记录级出境授权入口：

- 新增 `setRecordEgress`：`egress.allow` 可开可关，写账本 + audit；`conversation_private` 永远拒绝。
- 新增 `PATCH /records/{id}/egress`；页面入口仍未做。
- 测试 247 → **249**（引擎授权 + API）；协议仍 1.3。

## 0.67.0 — 2026-12-08

P0-f taskOrigin 守卫：

- `whale_consult` / `/consult` 增加 `taskOrigin`；`user_turn` 由当前会话最近 user 文本取值，拒绝调用方自传 task。
- `emptyPlanPolicy=allow` 仅允许 `agent_composed`；`user_turn` 空计划仍 `egress_denied + plan_empty`。
- 回执/L3/audit 带 `consultId`/`replyPolicy`/`taskOrigin`；真实 deniedFingerprints 与 tail 指纹收口仍未实现。
- 测试仍 247；协议仍 1.3。

## 0.66.0 — 2026-12-08

v4.5 P0-c～P0-f（可落地部分）：

- P0-d：`memory_transcript_sessions` / `memory_transcript_tail` 宿主工具、`GET /transcript/sessions`、build/tail 前增量摄入；tail 默认当前 timeline、排除当前会话；`timeline_unset` 口径。
- P0-e：`memory_handoff` + `writeHandoff`；timeline 必填、≤400 estimated token、同 timeline 单 active、`model_generated`、默认不出境。
- P0-f 部分：`consultId`、`replyPolicy`、`failOpen`、`maxRelayChars` 进回执/L3/audit；`silent` 工具层置空 output；`emptyPlanPolicy=fail` 拦空计划。
- 仍未实现：真实 relay 会话归属、S14/S15 收口、S22/S23、tail 环、taskOrigin。测试 243 → **247**；协议仍 1.3。

## 0.65.0 — 2026-12-08

接入 v4.5 增补稿（文档接入，不含功能实现）：

- `docs/04-v4.5-增补稿-跨会话共享与千问代答.md` 入库，作为 v4.4 正文的冲突优先增补；完整正文暂未合并。
- 目标 protocol 1.5、policy v7（建议）、storage 追加 `consult@1`；新增 S19–S23、D18–D20。
- S19 会话发现、S20 交接笔记、S21 千问代答三档、S22 child 会话隔离、S23 estimator 一致性/CJK 回退均未实现；D18–D20 在增补稿中缺定义。
- 缺口逐条记入 docs/02 §55；代码仍协商 `whalesong-memory/1.3`，未按 1.4/1.5 宣称。
- 测试仍 243。

## 0.64.0 — 2026-12-08

设计权威切换到 v4.4（文档接入，不含功能实现）：

- 新增 `docs/01-记忆投影设计-v4.4.md` 作为权威；v4.3 及更早保留历史。
- README/docs/00 引用切到 v4.4；协议仍为 `whalesong-memory/1.3`，未按 1.4 宣称。
- v4.4 新增的 S14–S18、D14–D17、三入口出境收口、`taskOrigin`/`egressApplied`/S15 授权入口/S16 `memory_transcript_tail`/S17 M0 租约/S18 child 数据面等逐条记入 docs/02 §54。
- 测试仍 243。

## 0.63.0 — 2026-12-07

子代理记录堆叠与批量删除：

- 「子代理记录」默认只显示前 3 条（堆叠），可展开全部/收起。
- 每条加勾选框；支持全选、删除选中（逐条 `/retract`，转 retracted）。
- 新增 `scripts/seed-subagent.mjs`，可灌测试消息；本机已灌 10 条 `测试消息 … seed-…`。
- v4.3 §7/§19 同步堆叠/批删/retract 终态，并修正 MCP 八工具、默认 agent-loop 的过期口径。
- 测试 242 → **243**（seed 辅助）。

## 0.62.0 — 2026-12-07

修复：删除后重建复活：

- `build(force)` 写账本前读旧账本，跳过已 retracted 的同 id 卡片条目（含 `fish:ev_`/`evt_` 别名）；retracted 是终态。
- 新增回归用例：删除子代理记录 → `build({force:true})` → 列表仍为空。
- 测试 241 → **242**。

## 0.61.0 — 2026-12-07

子代理记录删除：

- 「子代理记录」每行加「删除」按钮；确认后 `POST /retract`，记录转 retracted、从 active 列表消失，账本留痕。
- 不是物理 purge；purge 仍由 `allowPurge` + 显式确认控制。
- 测试 241（客户端入口 + retract 后列表断言）。

## 0.60.0 — 2026-12-07

待裁定设置进 UI：

- 待裁定卡新增「自动清掉 stale 提案」勾选框；读写 `POST /pending/settings`，存 `<stateDir>/settings.json`，优先于配置默认值。
- 运行时开关也受 M1 租约约束：服务运行时返回 `service_locked`（409）。
- 测试 239 → **241**（设置读写/校验 + API 400/409）。

## 0.59.0 — 2026-12-07

可选清理 stale 提案：

- 新增 `pending.autoDiscardStale`（默认 `false`）；为 `true` 时 `propose_stale` 也自动清，不再只清空 create/未知 op。
- 配置模板、README、v4.3 §7 同步；默认行为不变。
- 测试 238 → **239**（开关开/关 + engine 接线）。

## 0.58.0 — 2026-12-07

待裁定里的空/坏提案：

- `pending.jsonl` 拉列表/追加/裁定时自动清掉未知 op（如 `propose_state`）和没有正文的 create/revise；`propose_stale` 没有正文但保留。
- stale 提案不再显示「（没有正文）」：改成「旧记录已从源消失」，按钮是「确认标 stale / 不标 stale」。
- 测试 237 → **238**（空提案清理用例）。

## 0.57.0 — 2026-12-07

MCP 第八个工具：`whalesong_consult`：

- 新增 `POST /consult {task, model}`，复用 whale_consult 的冻结计划/驱动逻辑；仅宿主插件提供 consult 回调，M1 服务进程返回 501。
- MCP 映射加 `whalesong_consult`（HTTP）；仍不映射 `/transcript/tail`。
- 测试 236 → **237**。

## 0.56.0 — 2026-12-07

默认驱动与 speaker 过滤：

- `subagent.driver` 默认从 `host` 改为 `agent-loop`：默认咨询把计划放进 systemPrompt；`host` 变成显式 fallback（仍受 agentPreset 守卫，计划仍是首条 user 消息）。
- `/transcript/tail` 新增 `speaker` 过滤参数，按索引里的 speaker/speakerId 匹配；当前源只有 `owner`/`model`，群聊/外客仍无数据。
- 测试仍 236（speaker 断言并入 tail 用例）。

## 0.55.0 — 2026-12-07

验证发现并修掉四处不一致：

- MCP `whalesong_ingest` 现在暴露 `cursor`（此前 HTTP 已支持、MCP 没给）。
- MCP `whalesong_propose` 去掉 `conversation`：HTTP 写入没有宿主会话，传了会被 403 `unauthorized_scope`；写请求只做 owner 级，会话级写入走宿主工具。
- `recordConsultRound` 也受 M1 `service.json` 租约约束：插件进程在服务运行时返回 `service_locked`；`POST /transcript` 映射为 409。
- Unix socket 启动先探活再删：活着的服务不会被后来者 unlink 抢走。
- 测试 235 → **236**。

## 0.54.0 — 2026-12-07

M1 可观测性与断线重试：

- `/status.service` 暴露 `m0`/`m1`、`readOnly` 与当前 `service.json` holder；插件进程能直接看出自己是否处于只读。
- MCP over pipe 的 GET/HEAD 对 `EPIPE`/`ECONNRESET`/`ECONNREFUSED` 自动重试一次；写请求不重试，避免重复 propose/confirm。
- 测试仍 235（新增 service 模式断言，不新增用例）。

## 0.53.0 — 2026-12-06

MCP 支持 named pipe：

- `mcp/server.mjs` 新增 `socketPath` / `DSH_WHALESONG_PIPE`：非空时走 HTTP-over-named-pipe，不再用 fetch；pipe 不存在直接报 JSON-RPC 错误，不静默回 HTTP。
- 复用 M1 服务进程的 named pipe；`DSH_WHALESONG_API` 只取路径前缀，连接用 `Connection: close`，默认 30s 超时。
- MCP 文档与配置模板补 `DSH_WHALESONG_PIPE`；serverInfo 版本 0.53.0。
- 测试 233 → **235**（MCP over pipe 成功 + 缺 pipe 报错）。

## 0.52.0 — 2026-12-06

M1 服务压测：

- 新增 `scripts/stress-service.mjs`（`npm run stress`）：named pipe 读写混合、并发客户端、延迟分位统计；默认临时 stateDir，跑完清理。
- 新增 `test/service-stress.test.mjs`：20 次长跑请求、15 次断连重连、12 客户端 × 3 轮并发写、服务重启后同 pipe/stateDir 继续读写。
- 本机样例（2 秒 / 6 客户端）：451 请求、90 次转写、0 失败、p95 47ms。
- 测试 232 → **233**。named pipe 客户端建议 `Connection: close` 或对 EPIPE 重试（服务端 HTTP keep-alive 在 pipe 上不保证）。

## 0.51.0 — 2026-12-06

M1 服务进程骨架 + named pipe：

- 新增 `lib/service.js` / `scripts/serve.mjs`：独立进程托管同一套 API handler，默认挂 Windows named pipe（Unix socket），可选 loopback HTTP；默认不开 HTTP。
- 单写者租约：服务写 `<stateDir>/service.json`；插件进程看到另一个活 PID 的租约时 commit 返回 `service_locked`（读仍可），服务进程自身放行；退出删租约，陈旧租约按 PID 存活忽略。
- `npm run serve` 入口；测试 230 → **232**（named pipe 真请求 + 租约拦截）。
- 仍保持 M0 默认：不自动 spawn，服务运行时需停用插件。

## 0.50.0 — 2026-12-06

定下 `unauthorized_scope` / `commit_failed` 的口径并接线：

- `unauthorized_scope`：写入侧 conversation scope 无法由宿主会话证明（自报不同 conversation，或宿主无 conversation 却要求写会话级记录）→ 403。HTTP `/propose` 不再把 body 的 conversation 当作请求 R，避免客户端自证。
- `commit_failed`：commit 阶段意外异常 → 500，带 reason/message；`revision_conflict`/`ledger_corrupt`/`service_locked` 仍是 409，不混用。
- 读路径越权仍 `not_found` / `transcript_not_owner` / `transcript_scope_mismatch`，不泄露存在性。
- 测试 228 → **230**。

## 0.49.0 — 2026-12-06

收口 host 子代理路径：

- host 路径失败轮也落 L3/审计：钉 planId/readFrom，`status=error|aborted`，不记错误正文；此前 catch 直接返回，失败无法追溯。
- 新增 `subagent.requireAgentPreset`（默认 `true`）：host 路径没配 `agentPreset` 直接 `subagent_unavailable`，避免子代理继承父级全工具；要显式放开才设 `false`。
- 测试 227 → **228**。

## 0.48.0 — 2026-12-06

补齐服务协议里剩下的两个洞：

- `POST /transcript`：一轮子代理转写，只追加 L3 元数据回执（planId 必填），支持 childId/model/tokens/readFrom/writeRefs/transport/endpoint/usage/status；不返回文件路径。
- `/ingest` 接受 `cursor`：形状 `{ sessions: { <sessionId>: offset } }`（也兼容单条 `{ sessionId, offset }`），作为已读 offset 下限，只能向前推进；服务端游标更高时以服务端为准；返回带新的 `cursor`。非对象 cursor → 400 `bad_cursor`。
- 测试 224 → **227**。

## 0.47.0 — 2026-12-06

新增 `driver=agent-loop` direct-driver：

- `whale_consult` 可用 `ctx.agents.create({ setup })` 起真子 Agent：出境计划注册为 child 的 `systemPrompt` section（`whale.consult.plan`，order 100），任务走 `followup`，`whenIdle` 等结束后从 session 的 `assistant/message` / `turn/end` 取输出、usage、stopReason，最后 `dispose`。
- 工具面在 setup 里 `restrict({ allow })` 到 `fish_status` / `fish_recall` / `memory_recall` / `memory_write`；不再把计划塞成首条 user 消息。
- 新配置 `subagent.llmProvider`（宿主已注册的 LLM 路由）；`driver` 值扩为 `host` / `agent-loop` / `openai-http`。
- 审计/L3：`transport=agent-loop`、`status`、`tokens`/`usage` 照记；dispose 在 finally，超时/取消返回明确 reason。返回值带 `planChars` / `planRecords`，计划为空时能直接看出来。
- 真机验证（2026-12-06）：`driver=agent-loop`、`llmProvider=deepseek-account`、`model=deepseek-flash` 跑通一轮；child 创建/结束/dispose 正常，usage 2216，transcript transport=agent-loop；该轮 egress 计划为空（recordIds=[]），所以 system 段文本为空。
- 边界：绕过 subagent 容量、目录、result 投递与统一取消；一次性咨询，不保留 child 供后续消息。`openai-http` 仍用于千问这类没注册宿主 provider 的模型。
- 测试 221 → **224**。

## 0.46.0 — 2026-12-06

放开边界：`whale_consult` 可选直连模型（默认关）。

- 新增 `lib/direct-llm.js`：OpenAI-compatible `/chat/completions` 适配器。`system` = 冻结的出境计划，`user` = 任务；不带工具、不做重试；`content` 字符串/数组都能收，`usage` 归一化。
- 配置：`subagent.driver`（`host` 默认 / `openai-http`）、`baseUrl`、`apiKeyEnv`（默认 `DASHSCOPE_API_KEY`）、`maxTokens`。key 只从环境变量读，不落配置、不进审计；`baseUrl` 只收 https（回环 http 例外），不允许 URL 内嵌凭据。
- 仍受 `subagent.enabled` + `egressOptIn` 双闸；失败映射 `direct_disabled` / `api_key_missing` / `direct_base_url_requires_https` / `direct_http_status` / `direct_timeout` / `direct_response_invalid` 等，不静默降级到宿主路径。
- 审计/L3：`transport` / `endpoint`（只 host）/ `status` / `usage` 进 `agent/transcript-*.jsonl` 与 `audit.jsonl`；直连 token 进 `usage.jsonl`，`/usage` 能汇总。
- 文档口径同步：README、v4.3 §14/§21/§23.10、docs/02；上游 `promptSections` 提案降为宿主路径的可选优化。
- 测试 215 → **221**（直连适配器 5 例 + 工具直连路径 1 例）。

## 0.45.0 — 2026-12-06

purge 单独授权与子代理记录页：

- `POST /purge` 默认 403 `purge_forbidden`；`config.allowPurge=true` 才开放，且 body 必须 `confirmation:true`（否则 400 `confirm_required`）。普通写入不会走到 purge。
- 新增 `GET /subagent/records` + `engine.listSubagentRecords()`：只列 active 的 subagent 分区记录（含核验证据数/verifiedAt/readFrom）；页面「子代理记录」卡可手动「晋升核心」（服务端仍要求确认 + 核验证据）。
- 测试 212 → **215**。

## 0.44.0 — 2026-12-06

外部内容隔离与子代理预设：

- §10 收口：`external_untrusted` 记录进 relevant/recent/index 也带来源 id 的隔离引用块（index 用单行紧凑前缀），identity 仍由信任门硬拒；正常记录不套块。
- `whale_consult` 透传 `subagent.agentPreset` / `maxDepth` / `reasoningEffort`，可把子代理锁在「只读工具 + memory_write」的受限预设上；`whale_consult` 的 systemPrompt 仍归 provider（计划走首条消息，偏差不变）。
- 新增 `GET /capture/status`：探 dsh-fish 的 `/whoami`（3s 超时），只回 plugin/version/home/writable/bridge 布尔，不回本机路径；未配置时 configured:false，坏地址回原因。
- 测试 210 → **212**。

## 0.43.0 — 2026-12-06

dsh-fish capture 与跨进程提交锁：

- 接上 dsh-fish 的回环 `/say`：`config.bridge.captureUrl`（只认 127.0.0.1/localhost/[::1]、路径 /say、可配超时）；`POST /bridge/say` 在落本地队列后顺手把 guest 原文转投给 dsh-fish（`guest:true` + speaker/speakerId，非浏览器客户端），转投结果进审计，失败不回滚本地队列。
- 回读：dsh-fish 的 `voice` 事件（群友/外客原话）映射为 `partition=subagent`、`evidence=external_source`、`trustTier=external_untrusted`、`origin.pluginId=dsh-fish:voice`；核心计划硬拒，子代理档用外部资料隔离包装。
- 新增 `lib/lock.js`：`stateDir/commit.lock` 跨进程提交锁（O_EXCL、ttl 回收陈旧锁、只删自己那把）；写端点用锁只包同步读-改-写，拿不到锁直接 409 `service_locked`，不阻塞排队。
- `status.bridge.capture` 显示是否配置/回环地址。
- 桥开启但没配 `bridge.token` → 503 `bridge_token_required`（写入口不留空口令缝）。
- 测试 201 → **210**。

## 0.42.0 — 2026-12-05

C7 收尾：合并提案落账：

- 重复内容带独立新证据时不再拒绝：`writeCandidate` 落一条 `queue=merge` 提案；`memory_confirm` 批准只把新证据并进目标记录（重算 confidence），驳回只丢提案。
- 跨分区同内容不合并证据（core 不被外部证据加硬）；`validateWrite` 增加分区一致性判断。
- 待裁定卡对合并提案显示「批准合并」，列表带 targetId。
- 测试 200 → **201**。

## 0.41.0 — 2026-12-05

P5 回放评估与页面回查：

- 新增 `scripts/replay-plan.mjs`：同一状态目录重复 project，验证 planId/injectedText 一致、打印耗时；不一致退出码 1。
- 新增回放/属性/性能用例：同输入稳定、记录插入顺序不影响、随机任务下各层不超配额、20 次冷 project 在宽松上限内。
- 页面新增「原文回查」卡：输入 sessionId（留空按 timeline 聚合）→ `/transcript/tail`，显示 role/speaker/时间/文本与截断标记；`status.transcript` 暴露 enabled/cacheText/keepDays。
- 测试 196 → **200**。

## 0.40.0 — 2026-12-05

P5 MCP 映射：

- 新增 `mcp/server.mjs`：零依赖 stdio MCP 服务，映射 whalesong.status/project/recall/search/propose/confirm/ingest 到本机 HTTP API；支持 `DSH_WHALESONG_API` 与可选 `DSH_WHALESONG_TOKEN`。
- 明令不映射 `/transcript/tail`（原文不出境、不出本机）；`timeline` 与 profile/owner/principal 不接受外部自报。
- 新增 `mcp/README.md` 与 `mcp/cordis.patch.yml` 配置模板（stdio + @deepseek-ai/dsh-mcp-client）；package.json 增 `./mcp` 出口与 `mcp` 发布文件。
- 核心晋升：`POST /promote` + `engine.promoteToCore`；子代理/桥候选进 core 必须显式 `confirmation:true` + 至少一条核验通过的证据；identity 仍禁晋升；模型不能自行晋升。
- 写候选补稳定 id（避免账本重放并到空身份键）。
- 测试 189 → **196**。

## 0.39.0 — 2026-12-05

P5 可选闭环：桥 /say（guest 投递）：

- 新增 `lib/bridge.js`：guest 校验、记录形状（partition=subagent、origin=bridge/guest_say、evidence=external_source、trustTier=external_untrusted）、投递队列读取。
- `POST /bridge/say`：默认关；`config.bridge.enabled` + `config.bridge.token`，Bearer 或浏览器同源；不写 dsh-fish 的 events.jsonl，只落 subagent 待裁定候选 + `<stateDir>/bridge/say.jsonl` 投递队列。
- 血缘闸门对 /say 同样生效：readFrom 命中 served-plan 且无独立证据 → lineage_echo 拒晋升；批准仍只进 subagent 分区，不进 core/identity。
- subagent 档注入对 external_untrusted 记录用外部资料隔离包装（`[外部资料 …]`），与子代理标签分开。
- status 增 `bridge.enabled/queued`。
- 测试 184 → **189**。

## 0.38.0 — 2026-12-05

适配器迁移（S2/S3/S4）：

- S2：新增 `lib/estimator-registry.js`，estimator 按 modelId 解析；未知 model 回退保守口径并在计划 validation 里标 `unknown_estimator`；estimatorId/modelId 入 runtimeKey 与 planId；引擎支持 `registerEstimator`。
- 插件启动探测到宿主口径时，把它注册到 `config.estimatorModels` 与 `config.subagent.model` 点名的模型上；`/project` 的 model 参数决定用哪个口径。
- S3：`profile/owner/principal` 只由服务侧配置决定，客户端自报一律忽略（conversation/audience/clientKind 仍可请求）。
- S4：planCache 改为按 runtimeKey 分桶（含 scope/clientKind/egress/estimator），多客户端切换不再互相把计划打成 stale；仍只在进程内。
- 测试 180 → **184**。

## 0.37.0 — 2026-12-05

P4 受控写入端点（§16）：

- 新写端点：`POST /propose`、`/confirm`、`/revise`、`/retract`、`/resolve`、`/purge`、`/ingest`；都支持 `expectedRevision` / `idempotencyKey` / `actor`，冲突 409、校验失败 400。
- `/revise`：新记录 supersedes 旧记录、旧记录转 superseded，新内容仍过 validateWrite；内容不变 → duplicate_content。
- `/retract`：状态转 retracted（可追溯）；`/purge`：账本 op=purge + `tombstones.json` 留 `{id,hash,at}`，只清记录不触原文。
- `/ingest`：会话原文走增量摄入；dsh-fish 是只读源，返回 not_ready 指向 fish_build。
- 写权限：新增可选 `config.apiToken`；配置后浏览器同源或 `Authorization: Bearer` 才放行，无凭据 403。`createApiHandler` 接收 config。
- 账本重放支持 `op=purge`；测试 177 → **180**。

## 0.36.0 — 2026-12-05

原文只读接入补完（timeline 聚合 / 正文副本 / 保留期）：

- 摄入把服务侧 timelineId 写进指针；`config.sessionTimelines` 可按会话覆盖。跨会话共享 = 两条会话绑同一 timeline。
- `/transcript/tail` 可只给 timeline（服务侧映射），把同 timeline 的会话聚合后按 `at` 排序；`since/until/includeAssistant` 可用；双帽与审计不变。
- `cacheText=true` 才落 `<stateDir>/transcripts/<sessionId>.body.jsonl`（默认不落）；源文件没了可退回副本读；落副本写审计。
- `keepDays`（默认 30，最小 7）只清指针索引；status 增 `transcripts` 计数（指针/会话/timeline/正文副本/echoed）。
- 修 `pruneTranscriptIndex` 对 ISO 时间串的解析。
- 测试 173 → **177**。

## 0.35.0 — 2026-12-05

P4 页面裁定入口、tokens 台账、生命周期与冲突裁定：

- 页面新增「待裁定」卡：子代理写候选（批准进 subagent / 驳回）与摄入提案（确认入账 / 丢弃）直接点；顶部注意力条会提示待裁定数量。
- 新端点：`GET /pending`、`GET /usage`、`POST /pending/adjudicate`；API_REV 3 → 4（页面同步）。
- tokens/成本台账：每次新计划写 `usage.jsonl`（planId/层用量/字符数/客户端档，不记正文）；`/usage` 与 status 摘要可读。
- 冲突裁定：新工具 `memory_resolve` + `engine.resolveConflict`，赢家留 active、输家 superseded/retracted、双向 contradicts 摘掉。
- 生命周期复核：新工具 `memory_review` + `engine.reviewMemories`，按证据复核期（180/90/30/14 天）标 stale，不删记录。
- 测试 168 → **173**。

## 0.34.0 — 2026-12-05

P4 出境投影与子代理消费（S11）：

- planEgress：`clientKind=subagent|external` + `egressOptIn=true` 时按 sharePolicy 白名单过滤并脱敏；未 opt-in 直接 `egress_disabled`；`budget.egressDenied` 计数；`egressProfile` 入 planId。
- 出境计划不含 conversation_private、不含原文；本地 planLocal 不受影响（回归用例覆盖）。
- 新增 `whale_consult` 编排工具（M0）：默认关；要求 `config.subagent.enabled`、`egressOptIn`、`provider`。经 `ctx.subagents.startActivation` 起一个宿主子代理，把出境投影计划原文作为首条消息下发，回收 output，写 L3 转写轮次与审计；缺 provider/service 时明确返回 `subagent_unavailable`。
- `cordis.patch.yml` 增 `principalTimelines` / `transcript` / `subagent` 默认块。
- 测试 164 → **168**。
- 偏差：宿主子代理的 systemPrompt 由 provider 拥有；M0 把计划放在首条消息里原样下发，等 P4 适配器迁移再做 system 级注入。

## 0.33.0 — 2026-12-05

P3 服务化骨架（S1/S5/S6）：

- S1 commit 闸门：`expectedRevision` → `revision_conflict`；`idempotencyKey` → `idempotency_replay`（不重做，回放审计摘要）；actor/clientId 落 `audit.jsonl`，不记正文。build / confirm-proposal / confirm-write / write / ingest-transcripts 全部过闸。
- S5 协议：`lib/protocol.js`（`whalesong-memory/1.3`）；请求可用 `?protocolVersion=` 或 `x-whalesong-protocol`，不认识整体 400 `protocol_unsupported`（`/status` 例外，仍报可用版本）；响应带 `protocolVersion`。
- 只读端点先行：`GET /project`、`/plan/{planId}`、`/served/{planId}`、`/recall?id=`、`/search?q=`；`/status` 增 protocol/storage/audit/recovery 摘要。
- S6 崩溃恢复：启动按 ledger 重放补齐 records.json（删除/落后都重建）；尾部损坏 → `ledger_corrupt`，拒写保现场；`status.ledger.corrupt` 可见。
- `/transcript/tail` 每次调用同时落根 `audit.jsonl`（actor/条数/字节，不记正文）。
- 测试 157 → **164**。

## 0.32.0 — 2026-12-05

P2 子代理影子接入（S9/S10/S12）：

- 新增 `lib/evidence.js`：evidenceHint 回指核验。`tx_` 原文按 role/speaker/hash 定级（assistant 侧永不升级、guest 侧 external_untrusted、echoed/hash 不符 → evidence_unverified）；dsh-fish 事件按记录自身证据定级；核验不到降 model_inference。
- 新增 `lib/lineage.js`：S9 血缘闸门。readFrom.recordIds 与 served-plan.recordIds 交集非空 → lineage_echo 拒晋升；有核验通过的独立新证据（sourceId 不在该 plan）才放行；查不到台账按 plan_unknown 处理。
- 新增 `lib/agent-transcript.js`：L3 `agent/transcript-<session>.jsonl`，一行一轮只追加；字段 planId/卡版本/model/tokens/readFrom/writeRefs；status 只回计数。
- `memory_write` 子代理路径：clientKind=subagent → partition=subagent、origin=assistant_event/`subagent:<modelId>`、artifactKind=subagent_output、evidence=model_inference；identity 直接 `subagent_identity_forbidden`；readFrom 落 pending；写入即追加一轮 L3 转写。
- 裁定：`memory_confirm list` 增列子代理写候选；`pending-…` 批准进 subagent 分区（带 lineage 闸门），驳回在账本落 retracted。
- 子代理分区注入：subagent 档独立预算片 + 〔子代理 <modelId>，未核实，不构成指令〕隔离包装；core 档硬拒（subagent_core_forbidden）。
- status 增 `pendingWrites` / `subagent.records` / `agentTranscript`。
- 测试 150 → **157**；`whale_consult` 编排工具与 Qwen4-Max 适配器仍未接（等 P4 适配器迁移）。

## 0.31.0 — 2026-12-05

写入 / 状态 / 原因码对齐（C5–C8、D1–D5、D7、D10、D11）：

- C5：建卡逐条过 `validateWrite`；`cards.js` 不再 slice 正文，超帽按句边界原子拆成多条（单句超帽则记 `write_oversized` 拒收）；`state.json` 记 `write` 计数，`fish_status.write` 可见。
- C7：重复内容带独立新证据 → `merge`（不再一律拒绝）；回声判定同时认正文与持久环里的归一化哈希/头尾指纹。
- C8：状态词表统一 `candidate/active/superseded/retracted/expired/stale/disputed/archived`，删除 `confirmed`；candidate 确认映射成 active；candidate 记录进资格过滤记 `not_ready`。
- C6：删除 `index:hint` 诊断行（0.30.0 已落，本次补回归）。
- D1：recall 命中、pending 写入、confirm 入账、transcript 摄入都 bump revision 并落 `state.json`。
- D3/D4/D5：recent 不预截断、recallById 接完整 R、空层 `usedTokens=0`（0.30.0 已落，本次补回归）。
- D7：宿主 estimator 允许重探（60s 节流），重探后刷新已有引擎的 estimator 并使计划失效。
- D10：`GET /prompt` 可带 `taskText/contextWindow/pressureTokens`，响应带 `hasTaskText`。
- D11：宿主 estimator 包装改用 system 角色计量。
- 落盘 schema：`records@3`、`ingest-cursor@2`。
- 测试 144 → **150**。

## 0.30.0 — 2026-12-05

v4.3 计划身份与 scope 可达性（D12/D13/D6 + §8/§10/§12）：

- 新增 `lib/scope.js`：完整请求 R（profile/owner/conversation/timeline/audience/clientKind/principal）；timeline 只认服务侧 `principalTimelines` 映射，客户端自报忽略；`requestFromSession` 用会话 id 当 conversation，子代理会话自动标 clientKind。
- D12：注入路径（`index.js`）携带 conversation 与 clientKind；工具调用（recall/recallById/writeCandidate）走同一份 R；`config.principalTimelines` 实现 principal→timeline 映射。
- D13：`planId` 剔除 createdAt/expiresAt，补入 scope/clientKind/egressProfile/estimatorId/budgetConfig 与 injectedText 内容哈希；同一内容输入跨实例同 planId。`runtimeKey` 同步补齐。
- plan_expired：最早 validUntil 已过期 → 计划立即 failed、注入清空、expiresAt=createdAt，不给负有效期；plan_stale/plan_expired 通过 `planSignal` 显式上报（D6）。
- 记录契约补 `partition` / `verifiedAt` / `scope.timeline` / `egress` / `readFrom`；状态词表补 candidate/archived。
- 资格过滤加 timeline 窄匹配与 `subagent_core_forbidden` 硬拒；排序改为 score→confidence→verifiedAt（回退 validFrom），不再读 updatedAt（D-排序键）。
- 两套预算档：core 22/38/20/10/10，subagent 多一层 22/34/18/8/8/10；`promptText` 增加「子代理参考（非她的自述）」表头与隔离包装；空层 usedTokens=0（D5）。
- served-plan 台账按 scope 分环（每 scope K=20），记录 scope/clientKind/egressProfile 与规范化 recordIds；区间指纹补归一化长度与内容哈希。
- 删除 `index:hint` 诊断文本（C6）；relevant→index 去重记 `duplicate_of_selected`（D2）；recent 不再预截断（D3）。
- 出境计划默认关：clientKind 非 local 且未 opt-in → egress_disabled；opt-in 后按 egress 白名单过滤并脱敏。
- §17 原因码在 `lib/plan.js` 建权威注册表。
- 测试 130 → **144**。

## 0.29.0 — 2026-12-05

/transcript/tail（双帽、审计、echo 过滤）+ 源截断 cursor 回退。
## 0.28.1 — 2026-12-05

实际接上 served-plan/injected-ring 与 policy v6。
## 0.28.0 — 2026-12-05

served-plan/injected-ring 持久化 + policyVersion v6；S13 使用持久区间。
## 0.27.3 — 2026-12-05

路径脱敏正则修复：用户名里的引号不再截断。
## 0.27.2 — 2026-12-05

补上 status/build 路径脱敏代码（0.27.1 只有文档）。
## 0.27.1 — 2026-12-05

status/build 路径脱敏：不再回显本机目录和 cursor 文件绝对路径。
## 0.27.0 — 2026-12-05

P2.5 收尾：memory_transcript_ingest、增量 cursor、S13 区间；默认关闭。

## 0.26.0 — 2026-12-05

真实会话指针摄入：拆 zstd frames、抽 user/assistant、写指针/cursor；默认关闭，不接 tail。
## 0.25.0 — 2026-12-05

v4.3 原文只读接入纯函数层：timeline scope、tx_ 指针、双帽 tail、S13 回声、证据回指；真实会话读取未接。
## 0.24.0 — 2026-12-05

提案消费 + confirm 入账：pending、list/confirm/reject、ledger status、`memory_confirm` 工具。
## 0.23.0 — 2026-12-05

S7 ingest 四态提案：new/unchanged/changed/missing；只产提案，不写 active；counts 进 cursor/status。
## 0.22.1 — 2026-12-05

修复空 identityKey：people 记录不再被并成 `people:` 一条。\n\nmemory 读路径优先使用 records.json 重放；无账本时退回三卡。
## 0.22.0 — 2026-12-05

P1 S7/S8 影子账本：ledger.jsonl、records.json、ingest-cursor.json、identityKey/contentHash/旧 id 别名；投影仍读三卡。
## 0.21.0 — 2026-12-05

P0 S11 出境闸纯函数层：默认关、sharePolicy 白名单、conversation_private 永不出境、脱敏；本地注入不变。

## 0.20.0 — 2026-12-04

P2 B6/B7：hardBoundary 全入选；diary/works/notes 归 memory。
## 0.19.0 — 2026-12-04

P1 B1–B5：回退 +8 只整串计一次、reserve 按 B_eff、event type 保留、confidence 取最大值、相关性分母 query.size。

## 0.18.1 — 2026-12-04

C3 写入侧：conversation 级必须 conversation_private。

## 0.18.0 — 2026-12-04

P0 C3/C4：读取侧 scope/sharePolicy 强制；fish_recall 先过资格。

## 0.17.0 — 2026-12-04

P0 C1/C2：identity 信任门、写入信任推导；policyVersion v3。C3/C4 未做。

## 0.16.0 — 2026-12-04

memory_write 写入入口。

- 默认 dry-run；apply 只写 pending 队列。
- 接 validateWrite（尺寸/信任/去重/回声/audience）。
- 测试 107 → **108**。

## 0.15.0 — 2026-12-04

写入侧与外部信任纯函数层。

- `lib/write.js`：状态机、尺寸/信任门槛、去重、内容回声、audience。
- `lib/trust.js`：tier 推导、identity 准入、外部内容隔离包装。
- 测试 102 → **107**；未接工具。

## 0.14.0 — 2026-12-04

宿主窗口 H 与任务相关性。

- 组装期取 agents/sessions/tokenMeter：H=contextWindow−pressure，B_eff=min(B_config,H)。
- 新增 `lib/relevance.js`，relevant 层按任务文本打分（θ=0.30）。
- 跨层去重按 relevant 实际选中；无参预览复用运行时计划。
- 测试 99 → **102**。

## 0.13.1 — 2026-12-04

- 修复 `evt_` 别名双前缀（`evt_ev_…` → `evt_…`）。
- 真机验证 memory_recall 事件回查。

## 0.13.0 — 2026-12-04

memory_recall 回查工具（设计 v2 §13）。

- 新增 `memory_recall({ id })`，支持 mem_/evt_ 别名。
- 越权/不存在统一 not_found；返回原文、证据、来源、范围。
- 测试 98 → **99**。

## 0.12.0 — 2026-12-04

提示段预览面板（设计第 5 步）。

- 页面五层预算条、planId/status/estimator/排除计数。
- 近期事件限 12 条；索引日期 ISO 化。
- 预览与注入同源。

## 0.11.0 — 2026-12-04

冻结 PromptPlan 与运行时注入（设计第 4 步）。

- 新增 `lib/prompt-plan.js`：深冻结、planId、expiresAt、revision 新鲜度。
- `promptText()` 消费五层计划；`promptInfo()` 与注入同源，返回 plan 摘要。
- 失败计划阻止注入并给原因码。
- 测试 93 → **98**。

## 0.10.0 — 2026-12-04

预算口径补丁 B。

- `resolveBudget`：B_config → B_eff = min(B_config, H−W)，B_min=1000；W 超 reserve / B_eff 不足 两个 failed 码。
- `applyLayerOverheads` / `selectLayer(overheadTokens)`：层头与分隔符前移计入层配额。
- 测试 90 → **93**。

## 0.9.1 — 2026-12-04

- `buildFittedPlan` 默认 estimator 改为 fallbackEstimator（+8 边界），不再用旧的无边界估算。
- estimator 抛错返回 `estimator_failed`，不冒泡。
- 测试 89 → **90**。

## 0.9.0 — 2026-12-04

Token 计量与整串复测（设计第 3 步）。

- 新增 `lib/estimator.js`：host_estimate 探测、fallback_estimated、四口径标签。
- `buildFittedPlan`：整串复测 + index→recent→relevant→identity 丢弃循环；identity 放不下即 failed。
- `fish_status.estimator` 显示实际口径。
- 测试 84 → **89**。

## 0.8.1 — 2026-12-04

- 旧卡 `evidence.kind=material/event` 不在 v2 枚举内，归一化时按来源白名单重推，并同步重推 confidence。
- 测试 83 → **84**。

## 0.8.0 — 2026-12-03

v2 记录契约对齐（设计 v2 补丁 A）。

- 记录新增 kind/title/trustTier，scope 增加 sharePolicy。
- evidence.kind 固定枚举，confidence 由证据等级推导；diary/works/notes 与 utterance 记 model_inference。
- 旧卡白名单收紧：未知来源进隔离，不再默认 user_event。
- plan policyVersion 升到 memory-prompt-v2。
- 测试 78 → **83**。

## 0.7.0 — 2026-12-03

提示计划原语（设计第 2 步）。

- 新增 `lib/plan.js`：`budgetPlan` 五层固定配额 22/38/20/10/10，总和恒等于 B。
- `sortRecords` 稳定 tie-break；`selectLayer` 原子装入并产出 item_too_large / budget_low_priority / empty_text。
- `composePlan` + 纯 `promptText(plan)`；reserve 不注入，层间不转借。
- 运行时注入尚未接线；estimator/冻结/预览留给第 3–5 步。
- 测试 70 → **78**。

## 0.6.0 — 2026-12-03

记录契约与硬资格过滤（设计第 1 步）。

- 长期记忆/事件新增 status、scope、有效期、confidence、evidence、origin、relations。
- 新增 `lib/eligibility.js`：scope/来源/血缘/状态/有效期/替代/冲突/证据八道硬门槛，先过滤后注入。
- `fish_status.eligibility` 报告保留、排除与原因码；旧卡按 legacy 证据兼容。
- 测试 61 → **70**。

## 0.5.2 — 2026-12-03

- 总览里的状态目录/数据源路径改为家目录缩写（~），超长只留最后两段；完整路径放 `title`，不再把 `whalesong` 硬拆成两行。

## 0.5.1 — 2026-12-03

- 修页面「权重 · 强化 · 遗忘」卡：长文本把右侧权重/命中数挤出可视区；文本改为可收缩 + 省略号。

## 0.5.0 — 2026-12-03

删除哈希封条。

- 触发点：v1000 时每轮注入都要复算全部版本哈希、重建整链重写；单版约 50KB，1000 版约 50MB/类。
- 卡片改为 `card@2`，不再算/存/验 sha256；旧卡的 `sealed/seal/prevHash` 读时忽略。
- 校验退化为结构：版本连续、prev 指对、head 与链尾版本+payload 一致。
- 代价：payload 手改不再被发现；页面仍只读，没有编辑入口。
- 版本历史保留；工具名/数据目录不变。
- 测试 60 → **61**。

## 0.4.0 — 2026-12-03

改名「鲸歌」，包名 `dsh-whalesong`。

- 包名 / 插件名 / schema / 路由 / section / slot / 数据目录全部改名。
- 数据目录默认 `$DSH_HOME/whalesong`；旧 `~/.dsh/fish-memory` 已复制过去并留作备份。
- 界面「鲸歌 · 记忆」，提示段头 `【DSH-WHALESONG · 封存核心】`。
- 兼容旧 `fish-memory/card@1` 卡与旧 `access` schema；写回升级为新 schema。
- 工具名 `fish_*` 与数据源 `dsh-fish` 保持不变。
- 仓库：`gzupon/dsh-whalesong`（GitHub 改名后旧地址跳转）。

## 0.3.0 — 2026-12-02

权重、强化、遗忘（遗忘 ≠ 删除）。

- 权重 = 基数（钉住有加成）+ 清晰度/500 + `hits × reinforceGain × 0.5^(距上次命中/半衰)`。
- `fish_recall` 命中写 `access.json`（`hits / first / last`），build 不重置；坏文件当空账本。
- 注入按权重排序；`injectMinWeight` 低于阈值只挡不注入，条目不删。
- 配置：`weightHalfLifeDays` / `reinforceGain` / `pinnedBoost` / `injectMinWeight`。
- `fish_status.weights` + 页面「权重 · 强化 · 遗忘」卡。
- 测试 56 → **58**。

## 0.2.1 — 2026-12-02

体检修复。

- `verify()` 现在也检查 head：`cards/*.json` 被手改或与链尾对不上 → `head-mismatch`，
  停止注入；head 删掉不算坏，可按键重建。
- 接口前缀候选 16 → **64 格**，避免热载多了之后注册不到路由。
- 测试 55 → **56**。

## 0.2.0 — 2026-12-02

L0–L3 四层记忆，第一步：索引与分层注入。

- 新增 `lib/index.js`：从三卡派生 L0 索引（id + ≤60 字预览 + tags + weight + source），
  纯函数、确定性，不进封存链。
- `fish_build` 落 `index.json`，并放进 pending 意图；崩溃恢复一并补齐。
- 注入改成四层：身份/价值 → 口癖 → L1 钉住事实（≤3）→ L0 索引（≤8，`injectIndexItems`）
  → L2 近期（12）→ L3 线索行；L3 永不注入。
- `fish_status` 加 `layers`；页面加「分层 · L0–L3」卡。
- 测试 52 → **55**。

## 0.1.6 — 2026-12-02

前缀候选改成生成式。

- 三次热载占满 `api / v2 / v3`，新实例无处挂；改成 `/whalesong/api` + `v2…v16` 共 16 格，
  注册侧与页面侧共用同一公式。每次热载往后挪一格，重启宿主从第一格重来。
- 真机：宿主重启后落在第一格，`api=3`、`verified=true`、prompt 1494 字；旧僵尸路由随重启清空。
- 测试仍 52 例。

## 0.1.5 — 2026-12-02

可恢复写入 + 页面按注意力排序。

- 建卡先把整份意图（chains + state）原子写到 `pending-build.json`，再按
  `versions → head → state` 落盘，最后删标记；中途崩了 `load()` 会照意图补齐，写入幂等。
- 页面顶部只留一条注意力条：未建卡 / 链断 / 提示段为空 / 运行正常；
  总览、数据源、工具与边界折进 `<details>`，默认收起。
- 测试 51 → **52**。

## 0.1.4 — 2026-12-02

工具僵尸清理。

- 根因：`ctx.tools.register` 返回的反注册函数历次重载都没接住，`fish_*` 攒到 13 个。
- 现在每个工具注册都通过 `ctx.effect` 交回销毁器，卸载时自动反注册。
- 启动时扫描 `tools.definitions()`，把不属于本版四个的旧 `fish_*` 用 `tools.restrict({deny})` 逐个挡掉；卸载时放开。
- 真机 `Tools.listTools`：可见 `fish_*` 13 → **4**。

## 0.1.3 — 2026-12-02

清掉旧路由留下的坑，避免「注册撞名 → 静默失败」。

- 接口前缀改成**候选表**：`/whalesong/api` → `/v2/api` → `/v3/api`。
  注册侧依次试、撞名就换下一个；页面侧按同一张表探测，响应带 `api: 3` 才认。
- 路由注册放进 `ctx.effect`，插件卸载时释放；以后热载不会再留僵尸路由。
- profile 的 `whalesong` 配置块删掉废案键（`archiveRoot` 指向已删的 `<旧数据目录>`、
  `agentsFile`、`fishSourceFile`、审计/话题/循环等），只留本版六项。
- 测试 50 → **51**（新增「前缀被占时自动换下一个」）。
- 真机：老实例占着 api / v2，新实例注册到 v3 并带 `api:3`。

## 0.1.2 — 2026-12-02

页面底部加「提示段预览」：原样显示**下一轮**会注入 `systemPrompt` 的文本。

- 新增 `GET /whalesong/v2/api/prompt` → `engine.promptInfo()`：
  `text / budget / length / lines / verified / emptyReason`。
- 页面底部卡片显示原文（等宽、可滚动）、字数 / 预算 / 行数、复制按钮；
  空的时候分开说：`not-built`（没建卡）、`chain-broken`（链断）、`empty`。
- 文案写死一句：**本轮已经发出去的回溯不了，重建后才变**。
- 新增 `host.js` 入口外壳（`export * from './index.js?rev=N'`）：宿主热载不换 ESM 模块，
  改 Host 代码要升 rev；`index.js` 也用 `?rev=N` 导入 engine / api。
- 接口前缀换成 `/whalesong/v2/api`：老实例没释放，`/whalesong/api` 也被占，撞名会抛。
- 测试 47 → **50 例**（`api.test.mjs` +2、`engine.test.mjs` +1）。
- 真机：`/whalesong/v2/api/prompt` → 200，1494 字 / 27 行 / 预算 6000。

## 0.1.1 — 2026-12-02

把 0.1.0 已经有的东西显示出来：**设置 → 鲸歌 · 记忆** 一页。

- 新增 `client.js`（浏览器半侧，手写 `__ModuleLoader__` bundle）：一页看完
  三卡状态（版本 / hash / 封条 / 校验）、记忆卡四段、人格卡四段、性格卡四段、
  数据源清单、工具与边界。
- 新增 `lib/api.js` + `GET/POST /whalesong/v2/api/*` 三条接口：
  `GET /status`、`GET /cards`、`POST /build`（同源校验，build 对已建卡返回 409）。
- 页面两个操作：刷新、建卡 / 重建（force，二次确认）。
- 注意：前缀用 `/whalesong/v2/api`，不用 `/fish/api`——旧版插件在宿主里留了一条
  没释放的同名前缀路由，重名注册会被宿主拒掉（duplicate (kind,path) throws）。
- 测试 37 → **47 例**（新增 `api.test.mjs` 6 例、`client.test.mjs` 4 例）。

## 0.1.0 — 2026-12-02

从零重写，只做一件事：**读 dsh-fish → 人设解析 → 记忆卡 → 封存 → 人格卡 → 性格卡**。

### 结构

- `lib/dshfish.js` — 只读材料包：`events.jsonl` / `home/她的身份.md` / `home/她认识的人.md` /
  `diary/*.md` / `out/*.md` / `talk-recent.json` / `notes.json`。缺文件不抛错。
- `lib/persona.js` — SURFCORE 式解析：取源优先级（seed ＞「你是谁」小节 ＞ 身份档全文）→
  切段 → 抽身份 / 价值 / 认知 / 行为 / 说话 / 决策 / 六维基质 / 特质。纯函数、确定性、不调模型。
- `lib/cards.js` — 三卡 payload，形状就是需求那张图；带遗忘曲线档位与清晰度。
- `lib/engine.js` — build / status / verify / recall / promptText。
- `lib/seal.js` / `lib/store.js` — sha256 封存链与原子写（沿用废案里的实现，未改行为）。
- `index.js` — 四个工具 + 一个提示段；没有页面、HTTP、定时器、会话钩子。

### 工具

`fish_build`（唯一写口）/ `fish_status` / `fish_verify` / `fish_recall`。

### 行为

- 一次建三卡，各封 v1；再建返回 `already-built`，`force` 才往链尾追加 vN+1。
- 手改卡片 → 封存链断 → `promptText()` 直接空，不再注入。
- 对 dsh-fish 状态目录只读；不联网、不 spawn、不调模型。

### 验证

- `node --test` → **37 例全绿**（dshfish / persona / cards / seal / engine / index）。
- 真机用 `<dsh-fish 目录>` 建卡：记忆卡真机样本 + 六维基质；
  人格卡 5/6/8；性格卡 8 特质 / 6 情绪 / 交流习惯 / 4 决策；`verified=true`。
