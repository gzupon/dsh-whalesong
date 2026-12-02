# DSH-FISH-MEMORY · 更新记录

> **0.1.0 是第一个正式版本。** 之前的 0.2.0 / 0.3.0 / 0.4.0 全部按废案处理：
> 代码、文档、契约层、多套人设包、设置页与 HTTP 路由都不再保留，也不做迁移。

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
- 真机用 `<数据目录>/dsh-fish` 建卡：记忆卡 真机样本 + 真机样本 + 六维基质；
  人格卡 5/6/8；性格卡 8 特质 / 6 情绪 / 交流习惯 / 4 决策；`verified=true`。
