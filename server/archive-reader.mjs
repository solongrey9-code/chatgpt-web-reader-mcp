import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const wslUncPattern = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.+)$/i;

function isWslUncPath(filePath) {
  return typeof filePath === "string" && wslUncPattern.test(filePath);
}

function toSqliteTarget(dbPath) {
  if (!isWslUncPath(dbPath)) return dbPath;
  const match = dbPath.match(wslUncPattern);
  const host = dbPath.startsWith("\\\\wsl$\\") ? "wsl$" : "wsl.localhost";
  const distro = encodeURIComponent(match[1]);
  const rest = match[2].split(/\\+/).map(encodeURIComponent).join("/");
  // SQLite over Windows 9P (WSL UNC) does not support POSIX file locks; immutable=1 enables safe read-only access.
  return "file:////" + host + "/" + distro + "/" + rest + "?mode=ro&immutable=1";
}

export function resolveArchiveDbPath(explicitPath) {
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    explicitPath,
    process.env.CHATGPT_ARCHIVE_DB,
    path.join(home, ".local", "share", "chatgpt-history-archive", "history.sqlite3"),
    localAppData && path.join(localAppData, "chatgpt-history-archive", "history.sqlite3"),
    path.join(home, "Documents", "ChatGPT-History-Archive", "history.sqlite3"),
    path.join(home, "Documents", "ChatGPT-History-Archive", "data", "history.sqlite3"),
  ];

  if (process.platform === "win32" && !explicitPath) {
    const wslDistros = (process.env.CHATGPT_ARCHIVE_WSL_DISTROS ?? "Ubuntu,Ubuntu-24.04,Ubuntu-22.04,Debian")
      .split(",").map((item) => item.trim()).filter(Boolean);
    for (const distro of wslDistros) {
      candidates.push("\\\\wsl.localhost\\" + distro + "\\root\\.local\\share\\chatgpt-history-archive\\history.sqlite3");
    }
  }

  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const dbPath = isWslUncPath(candidate) ? candidate : path.resolve(candidate);
    try {
      if (statSync(dbPath).isFile()) return dbPath;
    } catch {
      // Continue to the next known archive location.
    }
  }
  return null;
}

const identifier = (name) => '"' + name.replaceAll('"', '""') + '"';

function listTables(db) {
  return db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all().filter(({ name }) => !name.startsWith("sqlite_"));
}

function columnsFor(db, table) {
  const rows = db.prepare("PRAGMA table_info(" + identifier(table) + ")").all();
  const names = new Map(rows.map(({ name }) => [name.toLowerCase(), identifier(name)]));
  return (...candidates) => candidates.map((name) => names.get(name)).find(Boolean);
}

function nameMatch(tables, name) {
  return tables.find((table) => table.name.toLowerCase() === name);
}

function withArchive(dbPath, read) {
  const target = toSqliteTarget(dbPath);
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

export function getArchiveStatus(explicitPath) {
  const dbPath = resolveArchiveDbPath(explicitPath);
  if (!dbPath) return { available: false, dbPath: null, reason: "Archive database file not found." };

  try {
    return withArchive(dbPath, (db) => {
      const tables = listTables(db);
      const result = { available: true, dbPath, tables: tables.map(({ name }) => name) };
      const conversations = nameMatch(tables, "conversations");
      if (conversations) {
        result.conversationCount = db.prepare("SELECT count(*) AS count FROM " +
          identifier(conversations.name)).get().count;
      }
      const importRuns = nameMatch(tables, "import_runs");
      if (importRuns) {
        const col = columnsFor(db, importRuns.name);
        const finished = col("finished_at", "completed_at", "started_at");
        const status = col("status");
        if (finished) {
          const where = status ? " WHERE " + status + " = 'succeeded' OR " + status + " = 'completed' OR " + status + " = 'ok'" : "";
          const row = db.prepare("SELECT " + finished + " AS ts FROM " + identifier(importRuns.name) +
            where + " ORDER BY " + finished + " DESC LIMIT 1").get();
          if (row?.ts) result.lastImportAt = row.ts;
        }
      }
      return result;
    });
  } catch (error) {
    return { available: false, dbPath, reason: error.message };
  }
}

function messageSchema(db, tables) {
  const fullTextTables = tables.filter(({ sql }) =>
    /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*?\bUSING\s+fts[345]\b/i.test(sql ?? ""));
  const candidates = [nameMatch(tables, "messages"), nameMatch(tables, "conversation_nodes"), ...fullTextTables];
  for (const table of candidates.filter(Boolean)) {
    const column = columnsFor(db, table.name);
    const conversationId = column("conversation_id", "conversationid", "chat_id", "thread_id");
    const body = column("content_text", "text", "content", "body", "message_text", "plain_text");
    if (conversationId && body) {
      return {
        table: identifier(table.name),
        conversationId,
        body,
        order: [
          column("create_time", "created_at", "update_time", "updated_at", "timestamp"),
          column("id", "message_id", "node_id"),
        ].filter(Boolean).map((name) => name + " DESC"),
      };
    }
  }
  return null;
}

function snippetFor(text, query) {
  const compact = String(text ?? "").replace(/\s+/g, " ").trim();
  if (compact.length <= 200) return compact;
  const position = compact.toLowerCase().indexOf(query.replace(/\s+/g, " ").toLowerCase());
  const start = Math.max(0, position - 65);
  const end = start + 200;
  return (start > 0 ? "…" : "") + compact.slice(start, end) + (end < compact.length ? "…" : "");
}

function archiveUrl(value, id) {
  if (typeof value === "string") {
    try {
      const url = new URL(value);
      if ((url.origin === "https://chatgpt.com" || url.origin === "https://chat.openai.com") &&
          !url.username && !url.password) {
        return url.origin + url.pathname;
      }
    } catch {
      // Fall back to the conversation ID when the archive does not store a usable URL.
    }
  }
  return "https://chatgpt.com/c/" + encodeURIComponent(id);
}

export function searchArchive({ query, limit = 25, dbPath } = {}) {
  const resolvedPath = resolveArchiveDbPath(dbPath);
  if (!resolvedPath) {
    return { available: false, dbPath: dbPath ?? null, reason: "Archive database file not found.", items: [] };
  }

  try {
    return withArchive(resolvedPath, (db) => {
      const tables = listTables(db);
      const conversations = nameMatch(tables, "conversations");
      if (!conversations) throw new Error("The archive has no conversations table.");

      const column = columnsFor(db, conversations.name);
      const id = column("conversation_id", "id");
      if (!id) throw new Error("The archive conversations table has no conversation ID column.");

      const title = column("title", "name");
      const updated = column("update_time", "updated_at", "updated_time", "create_time", "created_at");
      const url = column("url", "conversation_url");
      const message = messageSchema(db, tables);
      const needle = typeof query === "string" ? query.trim() : "";
      const maxItems = Number.isSafeInteger(limit) && limit >= 0 ? limit : 25;
      const result = { available: true, dbPath: resolvedPath, query, items: [] };
      if (!needle || maxItems === 0 || (!title && !message)) return result;

      const pattern = "%" + needle.replace(/[\\%_]/g, "\\$&") + "%";
      const sources = [];
      const parameters = [];
      let withClause = "";
      let join = "";
      let matchedText = "NULL";

      if (message) {
        const order = message.order.length ? " ORDER BY " + message.order.join(", ") : "";
        withClause = [
          "WITH message_hits AS (",
          "  SELECT " + message.conversationId + " AS conversation_id, " + message.body + " AS matched_text,",
          "    ROW_NUMBER() OVER (PARTITION BY " + message.conversationId + order + ") AS hit",
          "  FROM " + message.table + " WHERE " + message.body + " LIKE ? ESCAPE '\\'",
          ")",
        ].join("\n");
        join = "LEFT JOIN message_hits AS m ON m.conversation_id = c." + id + " AND m.hit = 1";
        matchedText = "m.matched_text";
        sources.push("m.hit IS NOT NULL");
        parameters.push(pattern);
      }
      if (title) {
        sources.push("c." + title + " LIKE ? ESCAPE '\\'");
        parameters.push(pattern);
      }

      const fromConversation = (name) => name ? "c." + name : "NULL";
      const sql = [
        withClause,
        "SELECT c." + id + " AS id, " + fromConversation(title) + " AS title,",
        "  " + fromConversation(updated) + " AS update_time, " + fromConversation(url) + " AS url,",
        "  " + matchedText + " AS matched_text",
        "FROM " + identifier(conversations.name) + " AS c",
        join,
        "WHERE c." + id + " IS NOT NULL AND (" + sources.join(" OR ") + ")",
        "ORDER BY update_time DESC, id ASC LIMIT ?",
      ].filter(Boolean).join("\n");

      result.items = db.prepare(sql).all(...parameters, maxItems).map((row) => ({
        id: String(row.id),
        title: row.title ?? "",
        snippet: snippetFor(row.matched_text ?? row.title, needle),
        updateTime: row.update_time ?? null,
        url: archiveUrl(row.url, row.id),
        matchSource: "archive",
      }));
      return result;
    });
  } catch (error) {
    return { available: false, dbPath: resolvedPath, reason: error.message, items: [] };
  }
}

export function readArchiveConversation({
  conversationId, roles = ["user", "assistant"], turnStart = 0, turnEnd = null,
  tailTurns = 0, maxChars = 120_000, dbPath,
} = {}) {
  const resolvedPath = resolveArchiveDbPath(dbPath);
  if (!resolvedPath) {
    return { ok: false, error: "archive_unavailable", message: "The offline archive database was not found." };
  }
  if (typeof conversationId !== "string" || !conversationId.trim()) {
    return { ok: false, error: "invalid_conversation_id", message: "A conversation ID is required." };
  }
  const targetId = conversationId.trim().toLowerCase();

  try {
    return withArchive(resolvedPath, (db) => {
      const tables = listTables(db);
      const convTable = nameMatch(tables, "conversations");
      if (!convTable) throw new Error("The archive has no conversations table.");

      const cCol = columnsFor(db, convTable.name);
      const cId = cCol("conversation_id", "id");
      const cTitle = cCol("title", "name");
      const cCreate = cCol("create_time", "created_at");
      const cUpdate = cCol("update_time", "updated_at", "updated_time");
      const cCurrent = cCol("current_node");
      const cArchived = cCol("is_archived");
      const cUrl = cCol("url", "conversation_url");
      const cGizmo = cCol("gizmo_id", "project_id");
      if (!cId) throw new Error("The archive conversations table has no conversation ID column.");

      const sel = (col) => col ? col : "NULL";
      const conv = db.prepare(
        "SELECT " + cId + " AS id, " + sel(cTitle) + " AS title, " + sel(cCreate) + " AS create_time, " +
        sel(cUpdate) + " AS update_time, " + sel(cCurrent) + " AS current_node, " +
        sel(cArchived) + " AS is_archived, " + sel(cUrl) + " AS url, " + sel(cGizmo) + " AS gizmo_id " +
        "FROM " + identifier(convTable.name) + " WHERE lower(" + cId + ") = ? LIMIT 1"
      ).get(targetId);

      if (!conv) {
        return { ok: false, error: "archive_conversation_not_found", message: "Conversation was not found in the offline archive." };
      }

      const nodeTable = nameMatch(tables, "conversation_nodes") ?? nameMatch(tables, "messages");
      if (!nodeTable) throw new Error("The archive has no conversation_nodes or messages table.");
      const nCol = columnsFor(db, nodeTable.name);
      const nConvId = nCol("conversation_id", "conversationid", "chat_id", "thread_id");
      const nNodeId = nCol("node_id", "id", "message_id");
      const nParent = nCol("parent_node_id", "parent_id", "parent");
      const nMsgId = nCol("message_id", "id", "node_id");
      const nRole = nCol("role", "author_role");
      const nCreate = nCol("create_time", "created_at", "timestamp");
      const nType = nCol("content_type");
      const nBody = nCol("content_text", "text", "content", "body", "message_text", "plain_text");
      const nMeta = nCol("metadata_json", "metadata");
      const nOnPath = nCol("is_on_current_path");
      if (!nConvId || !nBody) throw new Error("The archive node table is missing required columns.");

      const rows = db.prepare(
        "SELECT " + sel(nNodeId) + " AS node_id, " + sel(nParent) + " AS parent_node_id, " +
        sel(nMsgId) + " AS message_id, " + sel(nRole) + " AS role, " + sel(nCreate) + " AS create_time, " +
        sel(nType) + " AS content_type, " + nBody + " AS content_text, " + sel(nMeta) + " AS metadata_json, " +
        sel(nOnPath) + " AS is_on_current_path " +
        "FROM " + identifier(nodeTable.name) + " WHERE lower(" + nConvId + ") = ?"
      ).all(targetId);

      let ordered = [];
      if (conv.current_node && nNodeId && nParent) {
        const byId = new Map(rows.map((r) => [r.node_id, r]));
        const seen = new Set();
        for (let cur = conv.current_node; typeof cur === "string" && byId.has(cur) && !seen.has(cur);) {
          seen.add(cur);
          const row = byId.get(cur);
          ordered.push(row);
          cur = row.parent_node_id;
        }
        ordered.reverse();
      } else {
        ordered = rows.filter((r) => r.is_on_current_path == null || Number(r.is_on_current_path) === 1)
          .sort((a, b) => (Number(a.create_time ?? 0) - Number(b.create_time ?? 0)));
      }

      const visible = [];
      for (const row of ordered) {
        const role = typeof row.role === "string" ? row.role : "";
        if (!role || role === "system") continue;
        let meta = null;
        if (typeof row.metadata_json === "string" && row.metadata_json.trim()) {
          try { meta = JSON.parse(row.metadata_json); } catch { /* ignore malformed metadata */ }
        }
        if (meta?.is_visually_hidden_from_conversation || meta?.is_hidden) continue;
        const text = typeof row.content_text === "string" ? row.content_text : "";
        if (!text.trim()) continue;
        visible.push({
          id: String(row.message_id ?? row.node_id ?? visible.length),
          role,
          createTime: row.create_time ?? null,
          model: typeof meta?.model_slug === "string" ? meta.model_slug :
            (typeof meta?.default_model_slug === "string" ? meta.default_model_slug : null),
          status: "archived",
          endTurn: null,
          contentType: typeof row.content_type === "string" && row.content_type ? row.content_type : "text",
          text,
          citations: [],
          attachments: [],
        });
      }

      const allowedRoles = Array.isArray(roles) && roles.length ? roles : ["user", "assistant"];
      const filtered = visible.filter(({ role }) => allowedRoles.includes(role))
        .map((msg, idx) => ({ ...msg, index: idx, turnIndex: idx }));
      const selected = Number.isSafeInteger(tailTurns) && tailTurns > 0
        ? filtered.slice(-tailTurns)
        : filtered.slice(Number.isSafeInteger(turnStart) && turnStart >= 0 ? turnStart : 0,
            Number.isSafeInteger(turnEnd) ? turnEnd : undefined);

      let remaining = Number.isSafeInteger(maxChars) && maxChars >= 0 ? maxChars : 120_000;
      let truncated = false;
      const messages = [];
      for (const msg of selected) {
        if (msg.text.length > remaining) {
          truncated = true;
          const clipped = msg.text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/u, "");
          if (clipped) messages.push({ ...msg, text: clipped });
          break;
        }
        messages.push(msg);
        remaining -= msg.text.length;
      }

      const last = visible.at(-1);
      return {
        ok: true,
        source: "archive",
        dbPath: resolvedPath,
        conversationId: String(conv.id).toLowerCase(),
        title: conv.title ?? "ChatGPT conversation",
        gizmoId: conv.gizmo_id ?? null,
        url: archiveUrl(conv.url, conv.id),
        createTime: conv.create_time ?? null,
        updateTime: conv.update_time ?? null,
        isArchived: Boolean(conv.is_archived),
        currentNode: conv.current_node ?? null,
        lastMessageRole: last?.role ?? null,
        lastMessageStatus: last?.status ?? null,
        lastModel: visible.findLast(({ model }) => model !== null)?.model ?? null,
        totalTurns: filtered.length,
        returnedTurns: messages.length,
        truncated,
        messages,
      };
    });
  } catch (error) {
    return { ok: false, error: "archive_read_failed", message: error.message };
  }
}
