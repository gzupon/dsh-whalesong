# 鲸歌 · DSH-WHALESONG

读大肥鱼（`dsh-fish`）的数据，建三张卡，写版本链，注入。

```
读取 dsh-fish 的数据
   ↓
人设解析（SURFCORE 式）
   ↓
记忆卡  [长期记忆] [遗忘曲线] [记忆事件] [人格基质]
   ↓
记忆卡封装（SEALED）
   ↓
人格卡  [身份认知] [价值体系] [认知模式] [行为模式]
   ↓
性格卡  [性格特征] [情绪倾向] [交流习惯] [决策倾向]
```

零依赖、不 spawn；对 `dsh-fish` 的状态目录**只读**。默认不联网；`subagent.driver=openai-http` 是显式打开的可选直连，`driver=agent-loop` 是显式打开的自建 Agent（默认关，见下）。

> 0.4.0 起由 `dsh-fish-memory` 改名为 **鲸歌 · `dsh-whalesong`**；旧数据目录 `~/.dsh/fish-memory` 已迁移到 `~/.dsh/whalesong`，旧目录留作备份。

## 安装

包名 `dsh-whalesong`，作为 bundle 装进 profile：

```
plugin_manager install_bundle  →  <插件目录>
```

本机是开发态：profile 里 `link:` 到工作区 `fish-memory/`，改完代码热载即可。

## 第一次用

1. 在 profile 的 `cordis.patch.yml` 里把 `fishDir` 指到大肥鱼的状态目录（例如 `<dsh-fish 目录>`）。
   **包内默认留空**——绝对路径不该进发布包。
2. 调 `fish_build` 建卡；返回 `ok:true` + 三张卡版本。
3. 调 `fish_status` 看四段结构、基质六维和 `verified`。

之后每轮对话，三卡摘要会自动进提示段；要重建就 `fish_build({force:true})`。

> 0.5.0 起删除 sha256 封条：版本链只查结构，payload 手改不再可检测；页面仍然只读。

## 记忆分层

- **L0 INDEX**：`index.json`，每条只有 `id + ≤60 字 + 标签 + 权重 + 来源`，注入只带 8 条线索。
- **L1 FACTS**：三张卡里的身份/价值/性格/长期记忆，只读，全文。
- **L2 EVENTS**：最近事件窗口，只读，注入 12 条。
- **L3 ARCHIVE**：dsh-fish 原始文件与 `*.versions.json`，**永不注入**，要原文用 `fish_recall`。

索引是派生文件：丢了、旧了，会按当前三卡重算，不影响版本链校验。
`cards/*.json` 是视图文件：手改会被 `fish_verify` 报 `head-mismatch` 并停止注入；删掉能按 `*.versions.json` 重建。

## 权重 · 强化 · 遗忘

- 权重 = 钉住加成 + 清晰度 + 「命中次数 × 增益 × 半衰」；`fish_recall` 命中一次就记进 `access.json`。
- 低于 `injectMinWeight` 的条目不再进 L0，但**卡不改、条目删不删**；调小阈值或再命中一次，它又回来。
- 配置：`weightHalfLifeDays`（30）、`reinforceGain`（0.25）、`pinnedBoost`（0.5）、`injectMinWeight`（0，不过滤）。

- **硬资格过滤**：被撤回、被替代、过期、有未裁定冲突、来源不明或插件派生的记录，在注入前就被淘汰（`fish_status.eligibility` 可看原因）。

- **五层预算原语**：`lib/plan.js` 固定 22/38/20/10/10 配额与原子装入（尚未接运行时注入）。

- **记录契约（v2）**：每条记录带 `kind/title/status/scope/sharePolicy/evidence/confidence/trustTier`；未知来源进隔离。

## 工具

| 工具 | 权限 | 说明 |
|---|---|---|
| `fish_build` | 写 | 读数据 → 解析 → 三卡 → 版本链；已建过要 `force` |
| `fish_status` | 读 | 卡版本/版本链校验/四段计数/基质/数据源清单/计划与账本摘要 |
| `fish_verify` | 读 | 复算三条卡片链 |
| `fish_recall` | 读 | 长期记忆与事件的字面检索 |
| `memory_recall` | 读 | 按 id 回查原文；越权统一 not_found |
| `memory_write` | 写 | 写入校验；`apply` 只进 pending；子代理写入进 subagent 分区（readFrom + evidenceHints） |
| `memory_confirm` | 写 | 裁定 ingest 提案与子代理写候选（批准/驳回，含血缘闸门） |
| `memory_resolve` | 写 | 冲突裁定：赢家留 active、输家 superseded/retracted |
| `memory_review` | 写 | 生命周期复核：按证据复核期标 stale，不删记录 |
| `memory_transcript_ingest` | 读 | 原文字段指针化摄入；默认关 |
| `memory_transcript_sessions` | 读 | 当前 timeline 的会话发现；只回元数据，不进 MCP/子代理 |
| `memory_transcript_tail` | 读 | 当前 timeline 的原文按需回查；默认排除当前会话，双帽；不进 MCP/子代理 |
| `memory_handoff` | 写 | 交接笔记；timeline 必填、≤400 token、不进 identity、默认不出境 |
| `whale_consult` | 写 | 一轮咨询：宿主子代理（默认）或 OpenAI-compatible 直连；下发出境投影计划、回收产出、落 L3/usage；默认关 |

## 页面

设置 → **鲸歌 · 记忆**（order 49）：顶部一条注意力条（未建卡 / 链断 / 提示段为空 / 正常），
下面三卡状态（版本 / 版本数 / 校验）、记忆卡四段、人格卡四段、性格卡四段；
数据源、工具与边界的细节折在「总览 · 数据源 · 工具与边界」里，默认收起。

操作只有两个：**刷新**、**建卡 / 重建**（重建会二次确认，往版本链尾追加新版本）。
有候选待裁定时多出一张「待裁定」卡：子代理写入可以批准进子代理分区或驳回；摄入提案可以确认入账或丢弃。空 create/未知 op 会自动清掉；`propose_stale` 本来就没有正文，默认保留并显示「确认标 stale」。卡片上有「自动清掉 stale 提案」开关，写 `settings.json`，优先于配置里的 `pending.autoDiscardStale`。
已批准的 subagent 记录在「子代理记录」卡里，可以手动「晋升核心」（服务端仍校验显式确认 + 核验证据），也可以「删除」：确认后调 `/retract`，记录转 retracted、从卡片消失，账本仍可追溯。重建（force）不会把已 retracted 的同 id 记录重新 upsert 回 active。默认只显示前 3 条（堆叠），展开后可勾选/全选批量删除；测试数据可跑 `node scripts/seed-subagent.mjs --count 10`。

「出境授权」卡按记录 id 开关 `egress.allow`（S15）；只对 owner_private 生效，conversation_private 永远拒绝。tail 读过的原文进内存指纹环，被 egress 拒掉的记录指纹从账本重算；`agent_composed` 任务复述任一命中都会被 `assertEgressPayload` 拒。
「原文回查」卡可以按 sessionId 看最近原文（留空按 timeline 聚合）；需要 `transcript.enabled`。
页面最下面还有一块**提示段预览**：原样显示下一轮注入 `systemPrompt` 的文本、字数与预算，
带复制按钮——卡片到底怎么影响说话，看这一段最直接。

数据来自同源接口。前缀是一张候选表（`/whalesong/api` → `/v2/api` → `/v3/api`）：
注册侧撞名自动换下一个，页面侧按同一张表探测，响应里 `api` 字段对得上才用。

```
GET  <prefix>/status
GET  <prefix>/cards
GET  <prefix>/prompt
POST <prefix>/build   { "force": false }
```

只读服务骨架（whalesong-memory/1.5，兼容 1.3/1.4）：

```
GET  <prefix>/project?taskText=…&clientKind=local|subagent|external&conversation=…
GET  <prefix>/plan/<planId>
GET  <prefix>/served/<planId>
GET  <prefix>/recall?id=mem_…
GET  <prefix>/search?q=…&limit=6
GET  <prefix>/pending
GET  <prefix>/usage
GET  <prefix>/capture/status
GET  <prefix>/subagent/records
POST <prefix>/pending/settings { "autoDiscardStale": true }
POST <prefix>/pending/adjudicate   { "queue": "write|ingest", "id": "…", "action": "approve|reject|confirm" }
POST <prefix>/propose   { "text": "…", "kind": "memory", "evidenceHints": [], "readFrom": {} }
POST <prefix>/revise    { "id": "mem_…", "text": "…" }
POST <prefix>/retract   { "id": "mem_…", "reason": "…" }
POST <prefix>/resolve   { "winnerId": "mem_…", "loserIds": ["mem_…"], "decision": "supersede|retract" }
POST <prefix>/purge     { "id": "mem_…" }
POST <prefix>/promote   { "id": "mem_…", "confirmation": true }
PATCH <prefix>/records/<id>/egress { "allow": true, "reason": "owner" }   # S15 记录级出境授权
POST <prefix>/ingest    { "source": "session-transcript", "cursor": { "sessions": { "<sessionId>": 123 } } }
POST <prefix>/consult   { "task": "…", "model": "qwen-max" }   # 仅宿主插件；M1 pipe 501
POST <prefix>/transcript { "planId": "sha256:…", "childId": "…", "transport": "agent-loop", "tokens": 2216, "readFrom": {} }
POST <prefix>/bridge/say { "guest": "小灰", "speakerId": "…", "text": "…", "readFrom": {} }
POST <prefix>/budget/settings { "promptBudgetTokens": 5500, "layerCaps": { "recent": 0 } }  # 0=关闭该层；null/省略=默认
GET  <prefix>/transcript/sessions?timeline=…&limit=20
GET  <prefix>/transcript/tail?sessionId=…&limit=20&maxChars=4000&includeEcho=false&speaker=owner
```

`/ingest` 的 `cursor` 是「已读 offset 下限」，只能向前推进；服务端游标更高时以服务端为准，不会回退重扫。返回里带新的 `cursor.sessions`。`/transcript/sessions` 只返回当前 timeline 的会话元数据；timeline 为 null 时只列当前会话。`/transcript/tail` 默认按当前 timeline、排除当前会话，双帽截断；`speaker` 只匹配索引里实际存在的说话人（当前是 `owner`/`model`）；群聊/外客 speaker 字段不在本地 DSH 日志里，暂时过滤不到。

写入侧 conversation 由宿主会话提供：`/propose` 自报一个与宿主不一致的 `conversation` 会返回 403 `unauthorized_scope`；HTTP 客户端没有宿主会话，所以不要带 `conversation`（要会话级写入请走宿主工具）。commit 阶段意外异常返回 500 `commit_failed`，不伪装成业务拒绝。

桥 `/say` 默认关；开启后必须带 `Authorization: Bearer <token>`（或浏览器同源）。guest 内容只落 subagent 分区的 external_untrusted 候选与 `<stateDir>/bridge/say.jsonl` 投递队列，不写 dsh-fish 的 events.jsonl；批准也进不了 core/identity。

**接 dsh-fish capture**：把 dsh-fish 自己的 `config.bridge.port` 打开（例如 17322，需重载 dsh-fish），再把 `bridge.captureUrl` 配成 `http://127.0.0.1:17322`；之后 `/bridge/say` 会把 guest 原文转投它的 `/say`（`guest:true`），本地下次 `fish_build` 读回时 `voice` 事件按 subagent/external 处理。转投失败只记审计，本地队列与候选仍保留。

- 协议版本用 `?protocolVersion=` 或 `x-whalesong-protocol` 传；不认识就 400 `protocol_unsupported`（`/status` 例外，仍报可用版本）。
- 写接口（propose/confirm/revise/…）已上线；`/project` 会冻结计划并把指纹写进 `served/served-plan.jsonl` 与 `served/injected-ring.json`（每 scope K=20，只存头尾与哈希，不存正文）。
- `audit.jsonl` 记 actor/action/revision/原因码；幂等键同 key 再来一次只回放摘要，不重做。

改了 `client.js` 要刷新一次页面才会载入新 bundle。
改了 Host 侧（`index.js` / `lib/*`）要把 `host.js` 里的 `?rev=N` 加一，再关开插件——
宿主热载只重跑入口外壳，ESM 缓存按 URL 记账，不升版本会拿到旧模块。

## 读哪些文件

| 文件 | 用在哪 |
|---|---|
| `events.jsonl` | seed（最初人设）+ 说过/听到/评论 → 记忆事件 |
| `home/她的身份.md` | 身份档（seed 缺失时用「你是谁」小节） |
| `home/她认识的人.md` | 长期记忆的人与话 |
| `diary/*.md` / `out/*.md` | 长期记忆的经历与作品 |
| `talk-recent.json` | 交流习惯与基质词频 |
| `notes.json` | 长期记忆的便条 |

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `stateDir` | `''` | 留空 = `$DSH_HOME/whalesong` |
| `fishDir` | `''` | dsh-fish 状态目录（本机在 profile 配） |
| `maxEvents` | `500` | 进卡的事件上限 |
| `injectMaxChars` | `6000` | 提示段预算 |
| `decayIntervalDays` | `7` | 遗忘曲线步长 |
| `archiveAfterDays` | `180` | 归档标记阈值 |
| `promptBudgetTokens` | `5500` | 投影预算 B_config |
| `hostContextWindow` | 无 | 拿不到宿主窗口时的回退值 |
| `hostOverheadTokens` | `0` | 宿主包装开销 W |
| `egressOptIn` | `false` | 出境总闸；默认关，未 opt-in 不产生任何出境计划 |
| `apiToken` | `''` | 配了之后写端点要求浏览器同源或 `Authorization: Bearer …` |
| `allowPurge` | `false` | 是否开放 `POST /purge`（还要求 body `confirmation:true`） |
| `pending.autoDiscardStale` | `false` | 配置默认值；页面「自动清掉 stale 提案」开关写 `settings.json`，优先于此值 |
| `estimatorModels` | `[]` | 把宿主 tokenizer 口径注册到这些 modelId 上；未知 model 回退并标 `unknown_estimator` |
| `principalTimelines` | `{}` | 服务侧 principal→timeline 映射（`{ "main": "t1" }`）；跨会话共享只靠它 |
| `transcript.enabled` | `false` | 原文只读接入总开关 |
| `transcript.sessionsRoot` | `~/.dsh/sessions` | 宿主会话目录（只读） |
| `transcript.keepDays` | `30` | 指针索引保留天数（最小 7） |
| `transcript.includeAssistant` | `true` | 摄入 assistant 原文；只回查，永不作证 |
| `transcript.cacheText` | `false` | 开启才在 `<stateDir>/transcripts/<sessionId>.body.jsonl` 落正文副本；清理=删这些文件并关掉开关 |
| `transcript.excludeSessions` | `[]` | 这些会话 id 不进入共享原文索引（child/MCP/bridge 兜底） |
| `handoff.keepDays` | `30` | 交接笔记有效期；到期 eligible 按 expired 过滤 |
| `sessionTimelines` | `{}` | 按会话覆盖 timeline：`{ "<sessionId>": "t1" }` |
| `subagent.enabled` | `false` | `whale_consult` 总开关 |
| `subagent.driver` | `agent-loop` | `agent-loop` = 自建真 Agent（计划进 systemPrompt）；`host` = 经宿主子代理；`openai-http` = 直连 `/chat/completions` |
| `subagent.replyPolicy` | `draft` | `draft` / `relay` / `silent`；工具层只回执策略与 `relayAllowed`，会话归属仍由主代理 |
| `subagent.emptyPlanPolicy` | `fail` | 出境计划为空时默认 `egress_denied + plan_empty`；`allow` 是显式临时代码径 |
| `subagent.failOpen` | `true` | consult 失败时主代理可独立作答；工具回执带 `failOpen` |
| `subagent.maxRelayChars` | `4000` | relay 允许的最大字符数；超出只标 `relayOversized`，不静默截断 |
| `subagent.allowedConversations` | `[]` | 任务来源会话白名单；空数组=本地 owner 私聊默认放行；`'*'` 放行全部 |
| `subagent.maxTaskChars` | `8000` | 任务字符帽；超帽 `task_too_large`，不静默截断 |
| `subagent.hostToolScopeAck` | `false` | host 路径不可包装工具面；未显式 ack 返回 `host_tool_scope_unverified` |
| `subagent.provider` | `''` | 宿主路径的 provider 名；留空时 `whale_consult` 返回 `subagent_unavailable` |
| `subagent.llmProvider` | `''` | `agent-loop` 的 LLM provider id（宿主已注册，如 `deepseek-account`） |
| `subagent.baseUrl` | `''` | 直连 base URL（https；回环 http 也收）；自动补 `/chat/completions` |
| `subagent.apiKeyEnv` | `DASHSCOPE_API_KEY` | 直连 key 的环境变量名；key 不写配置、不进审计 |
| `subagent.maxTokens` | `2048` | 直连单次输出上限 |
| `subagent.model` | `''` | 子代理或直连模型 id（以供应商实际为准） |
| `subagent.agentPreset` | `''` | 受限预设（只含读工具 + memory_write）；host 路径默认必填 |
| `subagent.requireAgentPreset` | `true` | host 路径没配 `agentPreset` 时直接拒绝（避免继承父级全工具）；`false` 才放行 |
| `subagent.maxDepth` | `0` | 最大委派深度；0 = 不传 |
| `subagent.reasoningEffort` | `''` | 推理强度；留空不传 |
| `subagent.timeoutMs` | `120000` | 一次编排的超时 |
| `bridge.enabled` | `false` | 桥 `/say` 总开关（默认关） |
| `bridge.token` | `''` | 开启后外部进程必须带的 Bearer token |
| `bridge.captureUrl` | `''` | dsh-fish 回环 `/say` 地址（只认 127.0.0.1/localhost） |
| `bridge.captureTimeoutMs` | `30000` | 转投超时 |
| `lock.ttlMs` | `30000` | 跨进程提交锁的陈旧判定 |

## 咨询驱动（可选）

默认 `driver: agent-loop`，计划进子 Agent 的 systemPrompt。`driver: host` 是显式 fallback：经宿主子代理，默认要求 `subagent.agentPreset`（没配就拒绝，避免继承父级全工具）；失败轮也会落 L3/审计。注意：host 路径的计划仍是**首条 user 消息**，不是 systemPrompt；要 system 段用 `agent-loop`（或 `openai-http` 的 system message，但无工具）。

`driver: agent-loop` 用 `ctx.agents.create({ setup })` 起一个真子 Agent：计划注册成 child 的 **systemPrompt section**，工具面收到 `fish_status / fish_recall / memory_recall / memory_write`，`followup` 任务、`whenIdle` 等结果、结束后 `dispose`。保留 DSH 的工具/会话，但绕过 subagent 容量与目录，是一次性咨询，不保留 child 供后续消息。宿主必须有 LLM provider（返回值带 `planChars` / `planRecords`；后者为 0 说明这次出境计划是空的）：

```yaml
egressOptIn: true
subagent:
  enabled: true
  driver: agent-loop
  llmProvider: 'deepseek-account'
  model: 'deepseek-flash'
```

`driver: openai-http` 直接调 OpenAI-compatible 端点，适合千问这类宿主还没注册 provider 的模型：

```yaml
egressOptIn: true
subagent:
  enabled: true
  driver: openai-http
  baseUrl: 'https://<你控制台给的兼容模式地址>/compatible-mode/v1'
  model: 'qwen-max'
  apiKeyEnv: 'DASHSCOPE_API_KEY'
  maxTokens: 2048
```

然后把 key 放进环境变量再启动 DSH（不要把 key 写进 profile）：

```powershell
$env:DASHSCOPE_API_KEY = 'sk-...'
```

直连时：`system` 消息 = 冻结的出境计划，`user` 消息 = 任务；不带工具、不做重试；`host`/`model`/`tokens` 进审计与 L3 转写，key 不进任何落盘。`baseUrl` 只收 https（回环 http 例外），URL 里不许带凭据。模型、endpoint 或网络失败都返回明确 reason，不静默降级到宿主路径。

## M1 服务进程（可选）

默认仍是 M0：DSH 插件进程内内核。要独立进程共享同一 `stateDir`：

```powershell
# 先停用 DSH 里的鲸歌插件，保证单写者
node scripts/serve.mjs --state-dir "$env:USERPROFILE\.dsh\whalesong" --fish-dir "F:/Jing/dsh-fish"
```

- 默认只开 **named pipe**：Windows `\\.\pipe\whalesong-<hash>`，Unix 是 `<stateDir>/whalesong.sock`；`--port 0` 不开 HTTP。
- 要 loopback HTTP 才传 `--port <port>`；写入口建议配 `--token`。
- 服务进程会写 `<stateDir>/service.json` 租约。插件进程看到另一个活 PID 的租约时，commit 返回 `service_locked`（读仍可）；服务进程自己放行。服务退出会删租约；崩溃留下的陈旧租约按 PID 是否存活忽略。`/status.service` 显示 `m0`/`m1`、`readOnly` 与当前 holder。
- 客户端可以直接对 named pipe 发 HTTP（Node：`http.request({ socketPath })`），端点和 HTTP 版一致。MCP 客户端设 `DSH_WHALESONG_PIPE` 即可走 pipe。
- 压测：`npm run stress -- --seconds 10 --clients 16`。样例（本机 2 秒 / 6 客户端）：451 请求、90 次转写、0 失败、p95 47ms。named pipe 客户端建议 `Connection: close` 或对 EPIPE 重试。

## MCP 映射

`mcp/server.mjs` 是一个零依赖的 stdio MCP 服务，把 `whalesong.status / project / recall / search / consult / propose / confirm / ingest` 接到本机 HTTP API（详见 [mcp/README.md](mcp/README.md)）。`whalesong_consult` 只在宿主插件 HTTP 上可用；M1 服务进程没有 DSH ctx，pipe 模式返回 501。
**不映射 `/transcript/tail`**：原文不出境、不出本机。配置模板在 `mcp/cordis.patch.yml`。

## 多会话协作（WORKBOARD）

同一个工作区可能同时开着几条会话，共享文件却不知道彼此在改什么。动手前先读工作台：

```powershell
node scripts/workboard.mjs read
node scripts/workboard.mjs claim --title "协议收口" --files lib/protocol.js,test/api.test.mjs
node scripts/workboard.mjs release --id wb-xxxx --status done
node scripts/workboard.mjs bump --to 0.77.0
node scripts/workboard.mjs bump --to 0.77.1 --force --reason "hotfix"
```

- 落盘 `WORKBOARD.json`（`whalesong/workboard@1`）：当前版本号 + active 认领。
- `config.workboard.enabled=true` 时会自动在 systemPrompt 注入「先读」提示（默认关）；本机 profile 已打开。
- 文件范围与别的 owner 重叠会拒 `workboard_conflict`；`*` 表示全仓。
- **bump 有 gate**：默认要求当前 owner 有 active claim（`workboard_claim_required`）；`--force --reason "…"` 是唯一绕道，且版本必须严格递增（`version_not_increasing`）。
- 并发写用同目录锁 + 临时文件改名，拿不到锁 `workboard_locked`。
- 它只是约定与检测，不阻止绕过；但至少让「谁在改什么」有地方查。

## 本地推送

`push.enabled=true` 时，工作台 `claim/release/bump` 和摄入异常（新 stale / 新提案）会写一条事件到 `<stateDir>/push/events.jsonl`；每个会话在组装 systemPrompt 时取自己没看过的最近 5 条（≤400 字），取完推进游标。窗口 10 分钟，同事件按分钟去重。不推正文、不唤醒、不额外调模型。

## 边界

- 不写 `dsh-fish` 的任何文件；默认不联网、不直接调模型。`driver=openai-http` 是显式可选直连（只发 egress 计划与任务，key 只从环境变量读，不带工具）；`driver=agent-loop` 自建真 Agent，计划进 systemPrompt、工具面收窄，绕过 subagent 容量/目录但保留 DSH 工具/会话；没有定时器、成长循环。
- 结构被改 → 版本链断 → 提示段直接空；payload 手改不再可检测（0.5.0 删了哈希封条）。
- 抽不出来的字段就是空，不编。
- 原文只读、指针化、按需回查；不进三卡、不进 identity、不产记忆候选、永不出境。
- 出境默认关：`egressOptIn=false` 时子代理/外部客户端拿到的计划是 `egress_disabled`。
- 证据只认人说的：assistant 侧原文只能证明「她说过」，永不作证；`echoed` 原文不作证据。
- 多进程共享同一 `stateDir`：写端点先抢 `commit.lock`，抢不到返回 409 `service_locked`；读不受影响。
- 桥 guest 内容回读（dsh-fish 的 `voice` 事件）只进 subagent 分区，核心计划硬拒。
- 外部不可信内容（`external_untrusted`）进任何注入层都带来源 id 的隔离引用块；identity 一律不收。

## 文档与测试

- `docs/00-开发文档-总览与目标台账.md` — 总览与变更记录
- `docs/01-记忆投影设计-v4.5.md` — 设计权威（v4.4 正文 + v4.5 增补合并视图）
- `docs/01-记忆投影设计-v4.4.md` — v4.4 历史正文
- `docs/04-v4.5-增补稿-跨会话共享与千问代答.md` — v4.5 增补源
- `docs/02-v4.2-实现对账.md` — 实现状态活台账（§54–§59 记口径与缺口）
- 代码当前协商 `whalesong-memory/1.5`（兼容 1.3/1.4）；v4.5 的 S14–S23 与 D18–D20 定义已落地。
- `node --test` — 285 例
- `node scripts/replay-plan.mjs <stateDir> [--task "…"]` — 计划回放：同输入同 planId/文本，打印耗时
