# 鱼的记忆 · 更新记录

## 0.4.0 — 2026-12-02（极简闭环重写）

按老板需求重写：**只剩「读 dsh-fish → 人设解析 → 三卡 → 封存」**。

### 删掉的

- 两个设置页与整个 `/fish/api`（30 条路由）
- 契约层（`contract.js` / `token.js`）、多套人设包（`packs.js`）、回收站与旧数据迁移（`migrate.js`）
- 热点话题（`topics.js`）、L3 逐字档案（`verbatim.js`）、AGENTS.md 最高指令（`agentsmd.js`）
- 两条审计链（`audit.js`）、成长循环（`policy.js` / `ticket.js`）与 12 小时定时器
- 旧测试 19 个文件、旧文档 01–10、`scripts/`、`demo/`、`locale/`

### 新写的

- `lib/dshfish.js`：只读材料包（事件 / 身份档 / 人 / 日记 / 作品 / 对话 / 便条）
- `lib/persona.js`：SURFCORE 式解析（取源优先级 → 切段 → 抽八类字段 → 六维基质）
- `lib/cards.js`：三卡 payload，形状照需求那张图
- `lib/engine.js`：build / status / verify / recall / promptText
- 工具从 11 个减到 **4 个**：`fish_build` / `fish_status` / `fish_verify` / `fish_recall`
- 测试 37 例（6 个文件 + 夹具）

### 行为

- 建一次卡，封存链封存；再建要 `force`，往链尾追加版本
- 手改卡片 → 链断 → `promptText()` 返回空，不再注入
- 源目录只读；不调模型；不联网

## 0.3.0 — 2026-11-30（从零重写）

按 `docs/01-开发文档.md` 重写实现，不继承旧代码。旧包数据已删除，未做迁移。

### 结构

- 16 个 `lib/` 模块：store / seal / audit / topics / verbatim / persona / cards / policy / ticket / token / contract / readfish / agentsmd / packs / migrate / engine。
- 两条审计链：`audit.jsonl`（插件与契约动作）与 `AUDIT.log`（会话动作流），都带 `prev_hash` + `hash`。
- 卡片链与契约层全部独立可校验；`fish_verify` 一次复算三链 + 两条审计链。

### 行为变化

- 删除「自传年龄 / 成长年龄」整套（旧版遗留）；`state.age`、`#growthAge()`、提示词与 AGENTS.md 的年龄行全部不再出现。
- 状态目录默认值修正：DSH_HOME 未设置时落到 `~/.dsh/fish-memory`（旧版会落到 `~/fish-memory`）。
- 契约层 `recall` 现在也会检索记忆卡里的长期记忆（无来源的按 unverified 降权）。
- 成长循环闭环：`revise` 后 assignment 收尾 + 工单关闭，不会同一批事件反复复用；日配额按自然日清零。
- 基质（六维）会随观察推进，不再停在建卡初始值。

### 测试与文档

- 测试全部重写：`test/*.test.mjs`，19 个文件、145 例，`node --test` 全绿。
- `scripts/smoke.mjs`：建包→注入→循环→写回→校验→契约→AGENTS.md→大肥鱼→回滚 全链路冒烟。
- `scripts/check-doc.mjs`：18 项文档一致性检查，文档与代码不一致会红。

## 0.2.0 — 2026-11-29

第一个公开版本。纯 JS、零依赖、不联网。

### 人设与三张卡

- 用户输入人设 → 记忆卡 → 人格卡 → 性格卡，全部 sha256 链封存。
- 手改任一字节即判**死档**：不再注入、拒绝写入、原文件不覆盖。
- 人设解析支持「标签：值」两行制（`你的名字：` / `岚岚`），显式字段优先。

### 多套人设（人设包）

- 一套人设一个独立目录（`packs/<id>/`），卡片/事件/记忆/策略/工单/审计全在里面。
- 根目录只有 `active.json` 指针；注入、工具、检索只认当前包。
- 新建 / 切换 / 废弃 / 恢复 / 删除（挪 `_trash`）；当前包 409。
- 回收站：体积统计、单条清、按时间清、全清；可选 `trashRetentionDays`。
- 旧数据迁移：surfcore-port / surfcore 角色包 / self-core 投影 md 三类布局。

### 记忆系统

- 分层：L0-INDEX / L1-FACTS / L2-EVENTS / L3-ARCHIVE，按预算注入；L3 永不进上下文。
- 回溯：逐字落在可配置目录（默认包内，上限 120GB），超了删最旧段；`fish_verbatim` 检索。
- 审计流：每个包一份 `AUDIT.log`，一行一条动作，带「多久以前」。
- 热度话题：本地 ZSET 语义（ZINCRBY / ZREVRANGE / TTL），每话题独立过期、挂事件 id。
- 最高指令：写进 `AGENTS.md` 的标记块，只动块内、写前备份、字数上限。

### 成长循环

- Source → gate → Policy → Ticket → Executor → Report；每 12 小时一轮。
- 一轮产出一条 ≤100 字第一人称观察，回流记忆卡并长出新版本卡片。
- 自传年龄：建卡接旧 `自传年龄：第 N 岁`，每完成一轮 +1。

### 界面

- 设置 → 鱼的记忆（人设包 / 三张卡 / 封存链 / 回收站 / 旧数据迁移）。
- 设置 → 鱼的记忆 · 记忆系统（四层 / 回溯 / 审计流 / 话题 / 最高指令）。
- 页面没有卡片的编辑框；写入只走 `fish_revise`。

### 工具

`fish_status` / `fish_verify` / `fish_recall` / `fish_brief` / `fish_cycle` /
`fish_revise` / `fish_verbatim` / `fish_hot` / `fish_audit`（共 9 个，1 个可写）。

### 测试

115 个 `node:test` 用例；11 个 JS 文件 `node --check` 全过。

---

## 变更（2026-11-30）：「自传年龄」已移除

按老板要求删除「自传年龄 / 成长年龄」这一整套：

- state.age 不再写入；status.cycle.age 不再返回；页面「成长循环」卡不再有这一格。
- 提示词里那行「自传年龄：第 N 岁（每完成一次成长循环 +1）」已删。
- AGENTS.md 最高指令块里「现在第 N 岁」一行已删（下次重写该块时生效）。
- 引擎的 #growthAge()、persona 的 parseGrowthAge() 与 growthAge 字段、agentsmd 的 age 参数全部删除。
- 保留 NOT_PERSONA_AGE 防护：旧人设文本里若还有「自传年龄：第 3 岁」，仍然不会被当成生理年龄。
- 历史数据不动：已建好的人格卡里如果抄进了这一条，它会作为普通记忆继续存在（记忆层只追加）。

