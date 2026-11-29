# 发布指南（GitHub / npm / DSH 开放插件市场）

> 这份是给「上传的人」看的。本机目前**没有** `gh`、没有 GitHub token、没有 npm 登录，
> 所以下面的 `push` 和 `publish` 都没替你执行——仓库、包内容、市场条目已经准备好了。

## 0. 先解决名字冲突（重要）

`dsh-fish-memory` 这个 npm 名**已经被占了**：
`https://registry.npmjs.org/dsh-fish-memory` → 作者 `Yuuyuko-uu`，最新 `1.6.7`，26 个版本，
而且也是「长期记忆」赛道。用它发布必然 403。

三个选择，推荐第 1 个：

1. **加 scope**（最干净）：`@<你的-npm 用户名>/dsh-fish-memory`，scope 下永远有空位。
2. **改个名**：比如 `dsh-sealed-memory`、`dsh-fish-memory-pack`（先查 npm 有没有被占）。
3. 如果那个包其实就是你自己的（不同账号），那就直接沿用。

改名要同步三处：

| 位置 | 改成什么 |
|---|---|
| `package.json` → `name` | 新名字 |
| `cordis.patch.yml` → `insert[0].name` | 新名字（**必须与包名完全一致**） |
| `package.json` → `repository` / `homepage` / `bugs` | 换成你真实的 GitHub 地址 |

## 1. 发布前自检

```powershell
cd <插件目录>

# 语法 + 测试（应为 115 全绿）
node --check index.js
node --check client.js
node --test

# 确认包里没有本机绝对路径（应只剩 cordis.example.yml 里的占位符）
git grep -nE "Users/|:/Jing|\.dsh" -- . | Select-String -NotMatch "cordis.example.yml|PUBLISHING.md"
```

`cordis.patch.yml` 里的 `archiveRoot` / `agentsFile` 必须是空串；
本机真实值应该只存在于你自己的 profile（参考 `cordis.example.yml`）。

## 2. 推到 GitHub

本地已经做完的部分（不用你再动）：

- `origin` 已配好：`https://github.com/gzupon/dsh-fish-memory.git`
- 分支 `main`，提交作者 `gzupon <gzupon@users.noreply.github.com>`，工作区干净
- 标签 `v0.2.0` 打在 HEAD 上

**还差两件需要你亲手做的事**：

1. **在 GitHub 上建仓库**（网页 → New repository → 名字 `dsh-fish-memory` → 不要勾初始化 README）。
   命令行替代：装 GitHub CLI 后 `gh auth login`，再 `gh repo create dsh-fish-memory --public --source . --push`。
2. **过一次认证**——本机的 GitHub 凭据在 Windows 凭据管理器里
   （`GitHub - https://api.github.com/gzupon`），但它**要求交互确认**，非交互取不到；
   SSH key 存在但没被 GitHub 授权（`Permission denied (publickey)`）。
   所以第一次 `git push` 会弹凭据管理器窗口，点允许即可。

```powershell
cd <用户目录>\Documents\deepseek-harness\default-workspace\fish-memory
git push -u origin main
git push origin v0.2.0
```

不想弹窗就走 SSH：把 `~/.ssh/id_rsa.pub` 加到 GitHub → Settings → SSH keys，
然后 `git remote set-url origin git@github.com:gzupon/dsh-fish-memory.git` 再推。

> 仓库公开后，README 第一屏建议放一句「这是什么 + 一张设置页截图」。

> 仓库公开后，README 第一屏建议放一句「这是什么 + 一张设置页截图」。

## 3. 发到 npm（市场靠它喂数据）

市场索引里每一项的 `source.type` 都是 **npm**，所以必须先发包：

```powershell
# 1) 装 npm（DSH 自带的 node 里没有 npm）
#    最简单：装一个 Node 22+ 的官方安装包，就会带上 npm
# 2) 登录（会开浏览器）
npm login
# 3) 在插件目录里发
cd fish-memory
npm publish --access public
```

- 包名是 scoped 时必须带 `--access public`，否则会发成私有。
- 已在 `package.json` 里声明了 `files`，只打运行时文件与文档（不含 test / 状态目录）。
- 发之前可以先 `npm pack --dry-run` 看一眼文件清单。

## 4. 提交到 DSH 开放插件市场

市场索引：`https://dshopen.org/index.json`（`format: 1`）。
它是一份社区索引，收录方式以站点说明为准（通常是向索引仓库提 PR 加一条 `plugins[]`）。
仓库里已经备好了条目模板：**`market-entry.json`**，把 `<...>` 占位符换掉即可。

字段怎么填：

| 字段 | 取值 |
|---|---|
| `name` | 与 npm 包名一致（scoped 也要一致） |
| `title` | `{ en, zh }`，中文就叫「鱼的记忆」 |
| `icon` | 索引站自己托管的图标路径（提交时由维护者生成，先留 `icons/<hash>.svg`） |
| `metadata.category` | `memory` |
| `metadata.keywords` | 已有：`dsh` / `dsh-plugin` / `memory` / `persona` / `sealed` / `long-term-memory` / `audit` |
| `versions[0].source.registry` | `https://registry.npmjs.org/` |
| `versions[0].engines.dsh` | 与 `package.json` 的 `engines.dsh` 一致 |
| `description` | 中英各一句，说明「封存 + 分层 + 回溯 + 死档」 |

`sortKeys` / `labels` 由索引站按下载量、星数自动算，**不要手填**。

## 5. 发布后

- 打完 tag 后，在 GitHub 建 Release，正文直接用 `CHANGELOG.md` 里那一节。
- 市场收录有审核延迟，别急着反复提。
- 版本号规则：插件配置/界面改动走 minor，纯修复走 patch；`engines.dsh` 变了要发 minor。

## 已知的发布阻塞（本机实测）

| 项 | 状态 |
|---|---|
| `git` | ✅ 有（MinGit 2.56.1） |
| `gh`（GitHub CLI） | ❌ 不在 PATH |
| GitHub token | ❌ 环境变量里没有 |
| npm | ❌ 没装（DSH 自带 node 不带 npm） |
| `.npmrc` / npm 登录 | ❌ 没有 |
| npm 包名 `dsh-fish-memory` | ⚠️ 被 `Yuuyuko-uu` 占用 |
