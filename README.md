# ChatGPT Web Reader MCP (`chatgpt-web-reader-mcp`)

A **strictly read-only** Model Context Protocol (MCP) server & Antigravity plugin for fast, reliable inspection, project listing, batch reading, cross-history search, offline SQLite archive recall, and clean Markdown export of your logged-in ChatGPT web conversations and Projects — without CSP `eval` errors, credential extraction, or rate-limit storms.

[中文说明](#中文说明)

## Why v2.0?

- **Full ChatGPT Projects API support** — Properly parses `/backend-api/gizmos/snorlax/sidebar` (`conversations_per_gizmo=5&owned_only=true`, double-nested `gizmo.gizmo` + `conversations.items`) and cursor-paginates `/backend-api/gizmos/{projectId}/conversations?cursor=...` instead of silently falling back to partial DOM links. Surfaces explicit `fallbackReason` if the API ever degrades.
- **Built-in Rate-Limit Hygiene** — `chatgpt_batch_read` defaults to `concurrency: 1` with `delayMs` pacing (`250ms` default), paginated endpoints pace at `200ms`, respects short `Retry-After` (`<= 5s`) once, and immediately stops with `rate_limited` + `retryAfterSeconds` on sustained 429s (never hammers or bypasses limits).
- **Offline SQLite Archive Read & Auto-Fallback** — Uses Node 24 built-in `node:sqlite` (zero native C++ builds) to search **and read full linearized conversation branches** directly from exported ChatGPT SQLite archives. On Windows, automatically opens WSL archives (`\\wsl.localhost\...`) via lock-free read-only SQLite URIs (`?mode=ro&immutable=1`). `chatgpt_read_conversation` supports `mode: "archive"` and automatic archive fallback in `mode: "auto"` when the browser is offline or rate-limited.
- **CSP-Safe, Zero Credential Leakage** — Runs strictly inside your already-logged-in browser tab via local CDP (`--remote-debugging-port=9222`) or an MV3 extension bridge. Never reads browser cookie databases, never uses `eval()`, and strips tokens/cookies from all outputs.

## Quick Start

### Requirements
- **Node.js 24+** (uses built-in `node:sqlite` and `node:test`)
- Either:
  1. Chrome / Edge started with loopback CDP (`--remote-debugging-port=9222`) and logged into `chatgpt.com`, **or**
  2. A local MV3 extension bridge (`LOCAL_BROWSER_PILOT_DIR`), **or**
  3. An offline ChatGPT SQLite archive (`CHATGPT_ARCHIVE_DB`).

### Install & Test

```bash
cd server
npm install --no-audit --no-fund
cd ..
node --test tests/reader.test.mjs
```

### MCP Client Configuration

Copy `mcp_config.example.json` into your MCP host config (Antigravity, Claude Code, Cursor, etc.):

```json
{
  "mcpServers": {
    "chatgpt-web-reader": {
      "command": "node",
      "args": ["/path/to/chatgpt-web-reader-mcp/server/index.mjs"],
      "env": {
        "CHATGPT_WEB_READER_CDP_URL": "http://127.0.0.1:9222",
        "CHATGPT_ARCHIVE_DB": "/optional/path/to/history.sqlite3"
      }
    }
  }
}
```

## Available MCP Tools (All Read-Only)

| Tool | Purpose |
|---|---|
| `chatgpt_status` | Check extension/CDP connection, open ChatGPT tabs, hook readiness, and offline SQLite archive status |
| `chatgpt_live_overview` | Inspect open ChatGPT tabs (streaming, thinking, errors, drafts) and recent account activity |
| `chatgpt_list_conversations` | Paginate standard or archived conversations with optional title filtering |
| `chatgpt_list_projects` | List all ChatGPT Projects (`snorlax/sidebar`) or cursor-paginate all conversations inside a Project (`g-p-...`) |
| `chatgpt_read_conversation` | Read the active branch of a conversation (`mode: "auto" \| "api" \| "dom" \| "archive"`) with `tailTurns` / `turnStart` / `turnEnd` / `maxChars` |
| `chatgpt_batch_read` | Paced batch reading by ID list, Project ID, or recent listing, with optional Markdown + `index.json` export |
| `chatgpt_search` | Search live ChatGPT history (`live`), offline SQLite archive (`archive`), or both (`both`) |
| `chatgpt_export_conversation` | Format a conversation as clean Markdown and optionally write to a validated local path |

## Security Boundaries

- **Strictly read-only**: never sends messages, edits titles, deletes chats, or modifies ChatGPT state.
- **No credential extraction or anti-bot bypass**: stops immediately on `auth_or_challenge_required` (401/403/Cloudflare) and `rate_limited` (429).
- **Safe file exports**: rejects filesystem roots, system folders, symlinks/junctions escaping safe paths, and sensitive directories (`.ssh`, `.gemini`, `.codex`).
- **Untrusted content**: treats all conversation text, citations, and attachments as untrusted data.

---

## 中文说明

`chatgpt-web-reader-mcp` 是一个**严格只读**的 ChatGPT 网页历史与项目读取 MCP 服务 / Antigravity 插件，支持：

1. **完整 Projects 接口读取**：正确解析 `/backend-api/gizmos/snorlax/sidebar`（`gizmo.gizmo` 双层嵌套与 `conversations.items`）及 `/backend-api/gizmos/{projectId}/conversations?cursor=...` 游标分页，彻底避免项目列表静默降级为 DOM。
2. **温和节流防 429**：`chatgpt_batch_read` 默认 `concurrency: 1` 与分批间隔 `delayMs`（默认 `250ms`），分页自带 `200ms` 节流；遇长限流立即停机并报告 `retryAfterSeconds`。
3. **本地 SQLite 离线归档全文读取与自动兜底**：基于 Node 24 内置 `node:sqlite`，支持 Windows 自动发现并以 `?mode=ro&immutable=1` 无锁只读方式打开 WSL 离线归档库；支持 `mode: "archive"` 直接离线读，以及 `mode: "auto"` 遇浏览器离线或限流时自动回退离线归档。
4. **零 `eval` / 不碰凭据库**：复用本机已登录的 Chrome/Edge（CDP 或扩展桥接），导出路径经过安全校验，全部结果自动脱敏。

## License

MIT
