# 鲸歌 · MCP 映射

v4.3 §16 要求把 `whalesong.project/recall/search/propose/confirm/ingest/status` 映射成 MCP 工具。
这个目录是一个零依赖的 stdio MCP 服务，只把调用转发到本机鲸歌 API（HTTP，或 `DSH_WHALESONG_PIPE` 指定的 named pipe）。

**不映射 `/transcript/tail`**：原文不出境、不出本机。

## 工具

| MCP 工具 | 对应端点 |
|---|---|
| `whalesong_status` | `GET /status` |
| `whalesong_project` | `GET /project` |
| `whalesong_recall` | `GET /recall` |
| `whalesong_search` | `GET /search` |
| `whalesong_consult` | `POST /consult`（仅插件 HTTP；M1 pipe 返回 501） |
| `whalesong_propose` | `POST /propose` |
| `whalesong_confirm` | `POST /confirm` |
| `whalesong_ingest` | `POST /ingest` |

`whalesong_consult` 需要宿主插件的 `consult` 回调（subagent/egress 配置在服务端）；M1 服务进程没有 DSH ctx，pipe 模式会返回 501。**不映射 `/transcript/tail`**：原文不出境、不出本机。

`clientKind` / `conversation` 可用于读请求（project/recall/search）；写请求是 owner 级，`conversation` 级写入请走宿主工具，MCP 不提供宿主会话身份。`timeline` 与 `profile/owner/principal` 由服务侧决定，传了也会被忽略。

## 配置（DSH mcp-client bundle）

把 `mcp/cordis.patch.yml` 里的占位符换掉，装成一个只含配置的 bundle：

```yaml
- insert:
    - id: whalesong-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: whalesong
        transport: stdio
        command: node
        args: ['<仓库绝对路径>/mcp/server.mjs']
        env:
          DSH_WHALESONG_API: http://127.0.0.1:<Web 端口>/whalesong/api
          DSH_WHALESONG_TOKEN: ''
          # 可选：走 M1 服务进程的 named pipe（设置后 API 只用来取路径前缀）
          DSH_WHALESONG_PIPE: ''
        failOnStartupError: true
```

- `DSH_WHALESONG_API` 指到鲸歌页面接口的那个前缀；端口以 `dsh web` 实际为准（本机是 `127.0.0.1:<port>`）。
- 配了 `config.apiToken` 时把同一个口令填进 `DSH_WHALESONG_TOKEN`；写端点会要求 Bearer。
- `DSH_WHALESONG_PIPE` 非空时走 HTTP-over-named-pipe：Windows 例如 `\\.\pipe\whalesong-<hash>`，Unix 是 `<stateDir>/whalesong.sock`；此时 `DSH_WHALESONG_API` 只取路径前缀（默认 `/whalesong/api`）。pipe 不存在会直接报 JSON-RPC 错误，不静默回 HTTP。
- pipe 连接用 `Connection: close`；读请求（GET/HEAD）对 `EPIPE`/`ECONNRESET`/`ECONNREFUSED` 自动重试一次；写请求不重试，避免重复 propose/confirm。
- 浏览器页面和 MCP 共用同一个前缀；前缀会随热载向后挪，重启宿主后回到第一格。MCP 侧如果对不上，重启宿主最省事。

## 直接跑（不含宿主）

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | \
  DSH_WHALESONG_API=http://127.0.0.1:<port>/whalesong/api node mcp/server.mjs

# 或走 M1 named pipe
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"whalesong_status","arguments":{}}}' | \
  DSH_WHALESONG_PIPE='\\.\pipe\whalesong-<hash>' node mcp/server.mjs
```

只读工具（status/project/recall/search）不需要 token；写工具要求服务端允许写（同源或 Bearer）。
