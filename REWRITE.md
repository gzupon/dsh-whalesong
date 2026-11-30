# REWRITE · 从零重写的内部契约

> 这不是给人看的文档，是并行开发的硬约定。所有模块必须严格按这里的签名和返回结构实现。
> 规格来源：`docs/01-开发文档.md`（结构/规则）+ `docs/10-工作流程.md`（走向）+ 本文件的接口。
> 旧实现在 git `f042d07` 可查，**但不要抄**：这份重写是独立的第二版。

## 0. 硬约束

- 纯 ESM、零依赖、不联网；Node ≥ 20（用 `node:` 前缀）。
- 每个文件独立可 `node --check`；不写 TypeScript、不引入构建。
- **只写分配给你的文件**。不要改别人的文件、不要动 `index.js` / `client.js` / `lib/engine.js` / `cordis.patch.yml` / `docs/`。
- 返回约定：成功 `{ ok: true, ... }`；失败 `{ ok: false, reason: '<短横线码>', message?: '人话' }`。异常只用于编程错误。
- 时间统一传 `now`（毫秒数或 Date），`at` 存 ISO 字符串；不要自己 `Date.now()`（除默认参数）。
- 所有写盘走 `lib/store.js`，不要自己 `fs.writeFileSync` 到状态目录。
- 每个模块导出纯函数/工厂；**不要**在 import 时读盘、不要有副作用。
- 中文注释；说明「为什么」，不写「做了什么」。

## 1. 状态目录（`stateDir` 默认 `$DSH_HOME/fish-memory`）

```
<stateDir>/active.json                  { schema, active: "p-xxxx", updatedAt }
<stateDir>/_trash/<packId>-<ts>/...
<stateDir>/packs/<packId>/
  pack.json        { id, name, createdAt, status: 'idle'|'archived', personaHash }
  persona.input.txt
  state.json       { schema, initializedAt, personaHash, personaChars, cycles, lastTickAt, lastEventAt, pending, firstObservationAt, lastObservationAt }
  policy.json      { schema, version, hash, rules, createdAt }
  tickets.json     [ Ticket ]
  cards/memory.json persona.json character.json          ← 当前头卡
  cards/memory.versions.json ...                          ← 数组，按 version 升序
  events.jsonl memories.jsonl audit.jsonl
  AUDIT.log
  topics.json       { members: { topic: { score, expireAt, events: [ids] } } }
  read-fish.json    { offset, imported, skipped, lastRunAt, sourceSize }
  cognitions.jsonl seals.jsonl change-requests.json
  dead.json
  backups/
  archive/verbatim/<YYYY-MM-DD>-<sessionId>.jsonl
```

包 id 规则：`/^p-[a-z0-9]{4,32}$/`；拼接前必须校验（`dirOf` 不合法 throw）。

## 2. 卡片（三张，各自一条链）

```js
{
  schema: 'fish-memory/card@1',
  kind: 'memory' | 'persona' | 'character',
  version: 1,                     // 从 1 连续
  createdAt: ISO,
  prev: null | '<kind>-v<N>',
  prevHash: null | 'sha256:hex',
  payload: {...},
  sealed: true,
  seal: { algo: 'sha256', hash: 'sha256:hex', at: ISO }
}
```

- `hash` 只算 `{schema,kind,version,createdAt,prev,prevHash,payload}` 的 canonicalJson。
- v1 的 `prev/prevHash` 必须为 null；其余必须等于前一版的 `kind-vN` 与它的 hash。

### memory.payload
```
longTerm[]  {id, text, field, key, at, source, clarity, pinned, archived, importance(1-3)}
decay       {lastRunAt, intervalDays, archiveAfterDays, tiers[{maxAgeDays, clarity, stage}]}
events[]    {id, at, source, kind, text, weight}
substrate   {curiosity,caution,warmth,independence,playfulness,persistence} (0-100)
totals      {memories, events, observations}
```
清晰度：<7 天 100 / <14 80 / <30 55 / <90 30 / <180 12 / 其余 0；pinned 恒 100、不归档。

### persona.payload
```
identity {name, age, role, summary, anchors[]}
values[]  {key, text, weight, source}
cognition[]{key, text, kind: 'judgment'|'reflection'|'verification', at}
behavior[] {key, text}
source    {personaHash, chars, createdAt}
evolution {fromVersion, firstVersion, added[], dropped[], observationCount}
```

### character.payload
```
traits[]   {key, text, strength(0-100), dim: substrate 六维之一}
emotions[] {key, trigger, response, strength}
speech     {style, sentenceLength, punctuation, catchphrases[], maxParts, rules[]}
decisions[] {key, rule, kind}
source     {personaHash, createdAt}
evolution  {fromVersion, firstVersion, added[], dropped[], observationCount}
```

## 3. `lib/store.js`（S1）

```js
export const SCHEMAS = { state:'fish-memory/state@1', card:'fish-memory/card@1', pack:'fish-memory/pack@1', policy:'fish-memory/policy@1' }
export function nowIso(now = Date.now()): string
export function canonicalJson(value): string            // 递归排序键、无空白
export function sha256Hex(text): string                 // 'sha256:<64 hex>'
export function packPaths(stateDir, packId): { root, pack, input, state, policy, tickets, cardsDir, card(kind), versions(kind), events, memories, audit, auditLog, topics, readFish, cognitions, seals, changes, dead, backups, archive }
export function rootPaths(stateDir): { root, active, trash, packs }
export function ensureDir(dir)
export function readText(file, fallback = ''): string
export function readJson(file, fallback = null): any          // 坏文件返回 fallback
export function readJsonl(file): { rows: any[], bad: number }
export function writeJson(file, value, opts?): { ok:true, file, bytes }   // 原子写：tmp→rename；opts.backup=true 时先复制 .bak-<时间>，同文件留 10 份
export function writeText(file, text, opts?): { ok:true, file, bytes }
export function appendJsonl(file, value): { ok:true, file, bytes }
export function backupFile(file): string|null
export function removeDir(dir)
export function dirSize(dir): number
export function listDir(dir): string[]
```

## 4. `lib/seal.js`（S1）

```js
export function sealableBody(card): object
export function cardHash(card): string
export function sealCard({ kind, version, prev, prevHash, payload, createdAt }): Card
export function verifyCard(card): { ok:boolean, reason?:string, expected?:string, actual?:string }
export function verifyChain(kind, versions): { ok:boolean, reason?:'chain-empty'|'chain-broken'|'hash-mismatch'|'bad-seal', version?:number, expected?:any, actual?:any }
export function deadRecord({ kind, version, reason, expected, actual, now }): object
export function loadChain(store, paths, kind): Card[]      // 读 versions 文件（数组），缺失返回 []
export function headOf(versions): Card|null
```

## 5. `lib/audit.js`（S1）

两条链都要：`audit.jsonl`（动作审计）+ `AUDIT.log`（会话动作流）。

```js
export function auditHash(record): string                  // 'sha256:<hex>'
export function chainRecord(record, prevHash): object      // { ...record, prev_hash, hash }
export function verifyAuditChain(lines: string[]|object[]): { ok:boolean, reason?:'hash-mismatch'|'chain-broken', index?:number, total:number }
export function tailHash(lines): string|null
export function createAudit({ dir, now, maxBytes = 2*1024*1024, keep = 5, enabled = true }):
  { append(record): object, tail(limit): object[], read(limit): object[], verify(): object, rotateIfNeeded(): void, chainState(): { ok, total } }
```
`append` 自动补 `at`、`prev_hash`、`hash`、`packId`（若 record 带）；超 `maxBytes` 轮转 `AUDIT.log.1..keep`。
`verify()` 读两个文件各自校验，返回 `{ ok, audit:{...}, log:{...} }`。

## 6. `lib/topics.js`（S1）

```js
export const TRANSACTION_WORDS = [...]   // 至少含：收到/好的/谢谢/嗯嗯/在吗/哈哈/转发/打卡
export function extractTopics(text, weight = 1): { topic, score }[]
export function createTopics({ file, now, ttlMs = 7*24*3600*1000, max = 40, maxPerEvent = 6 }):
  { bump(events): void, top(n): {topic,score,expireAt}[] , overview(n): {top:[{topic,score}],total:number}, remove(topic), ttl(topic): number, save(): void, load(): void }
```
- 抽取：中文 2–8 字词块 / ASCII 词（≥3）/ `#话题`；过滤事务词、纯数字、纯标点。
- 每个成员独立 `expireAt = now + ttlMs`；`bump` 时刷新；`top` 过滤过期。
- 每个话题最多保留 `maxPerEvent` 个事件 id（FIFO 淘汰）。

## 7. `lib/verbatim.js`（S1）

```js
export function createArchive({ root, quotaBytes = 120*1024*1024*1024, now }):
  { append({ packId, sessionId, at, role, text }): {ok:true,file}|{ok:false,reason}, search(query, { limit = 10, packId }): Hit[], stats(): { files, bytes, oldest, newest }, prune(): { removed, freed } }
```
- 落 `<root>/<packId>/verbatim/<YYYY-MM-DD>-<sessionId>.jsonl`；单条 > 8000 字截断并标 `truncated:true`。
- `Hit = { at, role, sessionId, text, file }`；按 `at` 倒序。
- `prune`：总量超配额时从最旧文件删，删到 90% 以下。

## 8. `lib/persona.js`（S2）

```js
export function parsePersona(text, now): {
  name, age, role,
  values: string[], boundaries: string[], behavior: string[], traits: string[],
  speech: { style, sentenceLength, punctuation, catchphrases: string[], rules: string[] },
  sections: {key,title,lines[]}[],
  identity: string[],          // 用于生成 L1 fact-identity
  rawChars, sourceHash
}
export function parseGrowthAge(text): number|null      // 只用于「不把它当生理年龄」，不参与成长
export function personaUsable(profile): boolean        // 至少能解析出一句身份/价值
export function personaSummary(profile): string        // 一句话摘要（名字+年龄+职业）
export function nameFromHeading(text): string|null
```
解析规则（按 01 §4.4）：
- 「标签：值」两行制合并（标签独占一行、下一行是值且不是标题）；
- 显式 KV 优先：`你的名字/名字/我叫` → name；`你的年龄/年龄` → age；`职业/身份` → role；
- `我叫 X` 认；`我是 X` 只在 X 短（≤12 字）且不含谓语词（是/在/没/有/会/想/要/觉/感/被/把/让/给）时认；
- 生理年龄跳过含「自传年龄/累计活跃/生成时间/封存时间」的行；
- 标题里的名字认（`# 角色卡：小鲸鱼`、`# 岚岚的前半生`）；小节标题（我是谁/底色/人味/讲话/边界…）不认。

## 9. `lib/cards.js`（S2）

```js
export const SUBSTRATE_DIMS = ['curiosity','caution','warmth','independence','playfulness','persistence']
export const SUBSTRATE_LABEL = { curiosity:'好奇', caution:'戒备', warmth:'温软', independence:'主见', playfulness:'跳脱', persistence:'较真' }
export const DECAY_TIERS = [{maxAgeDays:7,clarity:100,stage:'鲜明'},{7:'…'}]  // 按 §2 档位
export function clarityOf(at, now, pinned = false): { clarity, stage, ageDays }
export function makeMemoryCard({ profile, now }): payload
export function makePersonaCard({ profile, card, now }): payload
export function makeCharacterCard({ profile, card, now }): payload
export function appendLongTerm(payload, { text, evidence, at, source = 'revise' }): payload
export function applyDecay(payload, { now, intervalDays, archiveAfterDays }): payload
export function pushEvent(payload, event): payload
export function bumpSubstrate(payload, text): payload      // 单次 ±2，夹 0-100
export function recentMemories(payload, limit, now): {id,text,clarity,stage,pinned,at}[]
export function evolutionOf(prevPayload, nextPayload): {fromVersion, firstVersion, added, dropped, observationCount}
export function summaryOf(payload, kind): string            // 卡片一句话摘要
```

## 10. `lib/policy.js` / `lib/ticket.js`（S2）

```js
// policy
export function createPolicy(overrides, now): { schema, version, hash, createdAt, rules:{ enabled, acceptMode, distillMinEvents, maxObservationsPerDay, quietFrom, quietTo, cooldownMs, maxPendingMs, autoFallbackMs, sourceWhitelist[] } }
export function gate(policy, { now, events, lastTickAt, observationsToday }):
  { accept:true, mandate:{ policyVersion, policyHash, strength:'explicit'|'inferred', evidenceIds:string[] } }
  | { accept:false, reason:'disabled'|'quiet-hours'|'no-events'|'below-min'|'daily-quota'|'cooldown'|'pending-too-long' }
// ticket
export function openTicket({ id, now, mandate, events }): Ticket
export function startAssignment(ticket, executor, now): Ticket
export function reportAssignment(ticket, output, now): Ticket
export function endAssignment(ticket, output, now): Ticket
export function endTicket(ticket, result, now): Ticket
export function ticketId(now): string
export function ticketStats(tickets): { open, running, reported, closed, total }
```
Ticket：
```
{ id, at, status:'open'|'running'|'reported'|'closed', mandate, events[], assignment:{executor,startedAt}|null,
  report:{at, observationId, versions:{memory,persona,character}}|null, endedAt|null, result:string|null }
```

## 11. `lib/token.js` / `lib/contract.js`（S3）

```js
// token
export function createTokenStore({ now, ttlMinutes = 10, maxPending = 20 }):
  { request({ from, to, reason }): {ok, id}|{ok:false,reason}, confirm(id, { approve }): {ok, token}|{ok:false,reason},
    verify(token, { to }): {ok, request}|{ok:false,reason}, consume(token): {ok, request}|{ok:false,reason},
    list(): Pending[], prune(): number }
```
令牌：一次性、内存态、过期即废；默认拒绝。

```js
// contract
export const CONTRACT_VERSION = 'fish-memory/contract@1'
export const COGNITION_KINDS = ['judgment','reflection','verification']
export function createContract({ store, paths, audit, now, quota, filePath }): {
  appendEvent({ content, source, sourceEventIds }): {ok, id, content_hash}|{ok:false,reason}
  recall({ query, limit }): { ok, evidence[], quota_used, quota_limit, deduped, capped_out, reason? }
  trace({ id }): { ok, origin, chain[], content_hash_ok, reachable_to_origin }|{ok:false,reason}
  submitCognition({ kind, content, sourceEventIds, confidence }): {ok, id, status}
  requestPersonaChange({ target, change, evidence, reason }): {ok, id}
  listPersonaChanges(state?): { items[] }
  decidePersonaChange(id, approve, note?): {ok, id, state}
  applyPersonaChange({ id }, { applyCard }): {ok, id, version}|{ok:false,reason}
  crossPersonaRequest({ targetPersonaId, reason }): {ok, id}
  crossPersonaConfirm(id, approve): {ok, token?}
  crossPersonaList(): { pending[] }
  crossPersonaRead({ targetPersonaId, token }): {ok, data}|{ok:false,reason}
  seal({ id, reason }): {ok, id}
  restore({ id, reason }): {ok, id}
  rollback({ cardKind, toVersion, reason }, { rollbackCard }): {ok, version}
  status(): {...}
}
```
规则：
- 所有写都追加 `audit.append({ action:'contract-<method>', ... })`。
- `recall`：字面检索 memory 卡 longTerm + cognitions 里有来源的条目；无来源 → `status: 'unverified'` 且权重减半（见 quota）；去重按 `content_hash`；`retrievalQuota` 截断。
- `trace`：顺 `sourceEventIds` 回 `events.jsonl` 找原事件；找不到 → `reachable_to_origin:false`。
- 跨人格：令牌由 `token` 模块发；`crossPersonaRead` 只能读通过 token 校验的目标包，且只返回该包 `recall` 结果，不返回卡片原文。

## 12. `lib/readfish.js` / `lib/agentsmd.js` / `lib/packs.js` / `lib/migrate.js`（S4）

```js
// readfish
export const NOISE = /^(sched|browsed|browse[a-z-]*|seen|use|meta|timer|digest|look(ed)?|judged|mat)\s*[:：]/i
export function isFishNoise(text): boolean
export function mapFishEvent(raw): Event
export function readNewRaw(file, offset, limit): { lines, offset, rest }
export function readFishOnce({ file, cursorFile, now, limit = 500, skipNoise = true }): {ok, read, imported, skipped, noise, total, cursor}|{ok:false,reason}
export function sourceInfo(file): { exists, size, modifiedAt }
```
- 字节游标：半行留给下次；文件变小从头读；已存在 id（`fish:<原id>`）不重复入库（按 `events.jsonl` 现有 id 判断）。
- 只读源文件，绝不写它。

```js
// agentsmd
export const BEGIN = '<!-- fish-memory:begin 由「鱼的记忆」插件维护，手改会被覆盖 -->'
export const END = '<!-- fish-memory:end -->'
export function readBlock(file): string|null
export function renderBlock({ identity, values, topics, recent, maxChars = 1200, now }): string
export function writeBlock({ file, block, now }): { ok, changed, file, bytes, backup }
```
- 只替换标记之间；标记外一字不动；写前 `.bak-<时间>`；超字数从尾部砍。

```js
// packs
export function createPackStore({ stateDir, now }): {
  ensure(): { migrated:boolean }
  activeId(): string|null
  list(): { id, name, status, createdAt, personaHash, chars, versions }[]
  create({ name, personaText }): {ok, id, cards}|{ok:false,reason}
  switch(id): {ok}|{ok:false,reason}
  archive(id): {ok}|{ok:false,reason}
  restore(id): {ok}|{ok:false,reason}
  rename(id, name): {ok}|{ok:false,reason}
  remove(id): {ok}|{ok:false,reason}          // 挪 _trash
  trashOverview(): { count, bytes, oldest, newest, entries[] }
  purgeTrash({ entry, olderThanMs }): {ok, removed, freed}
  adoptLegacy(): {ok, from, moved}             // 单包平铺布局 → packs/p-legacy
  paths(id): ReturnType<packPaths>
}
```
- 建包：解析人设 → 三卡 v1 封存 → 写 `persona.input.txt`/`pack.json`/`cards`/`state.json`/`policy.json`/`tickets.json`。
- 一个包一个目录，互不共享文件。
- id 校验正则，非法 throw。

```js
// migrate
export function scanLegacy({ dshHome }): Candidate[]
export function importLegacy({ candidateId, candidates, store, engine }): {ok, packId}|{ok:false,reason}
```
`Candidate = { id, kind:'surfcore-port'|'surfcore-character'|'self-core', label, personaPath, memoryPath, note, importable, chars, memories }`。
只读扫描，客户端只传 id，路径永远服务端重算。

## 13. 交接与测试

写完各自文件后：对每个文件跑 `node --check <file>`，确保无语法错误；在回报里列出**实际导出**清单与任何与上文不一致之处（不要自行改契约，先报）。
测试由 TC 在模块齐了之后统一写：`test/*.test.mjs`，`node --test`，覆盖 §2 封条链、§3 存储、§4 人设解析、§5 三卡、§6 策略闸门、§7 工单状态机、§8 契约层全方法、§9 大肥鱼游标、§10 AGENTS.md、§11 包管理。
