import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { ChatGptTransport } from "../server/bridge-client.mjs";
import {
  extractLinearMessages, formatConversationMarkdown, formatIsoTime, parseChatGptUrl,
  sanitizeFileName, validateSafeWritePath, writeBatchExport,
} from "../server/formatter.mjs";
import { getArchiveStatus, readArchiveConversation, resolveArchiveDbPath, searchArchive } from "../server/archive-reader.mjs";
import { chatgptReadOperation } from "../extension/chatgpt-reader.js";

const require = createRequire(new URL("../server/package.json", import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { WebSocketServer } = require("ws");
const root = fileURLToPath(new URL("../", import.meta.url));
const pilot = root;
const serverPath = join(root, "server", "index.mjs");
const origin = "https://chatgpt.com";
const conversationId = "abcdef01-1234-5678-90ab-0123456789ab";
const otherId = "abcdef02-1234-5678-90ab-0123456789ab";
const archivedId = "abcdef03-1234-5678-90ab-0123456789ab";
const untouchedId = "abcdef04-1234-5678-90ab-0123456789ab";
const projectId = "g-p-0123456789abcdef0123456789abcdef";
const conversationUrl = origin + "/c/" + conversationId;
const projectUrl = origin + "/g/" + projectId + "-lab/project";
const toolNames = ["live_overview", "status", "list_conversations", "list_projects", "read_conversation",
  "batch_read", "search", "export_conversation"].map((name) => "chatgpt_" + name);

async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "chatgpt-reader-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const node = (parent, role, parts, data = {}) => ({
  parent, message: { author: { role }, content: { content_type: "text", parts }, ...data },
});

function fixture() {
  return {
    title: "Lab notes", gizmo_id: projectId, is_archived: true, current_node: "answer",
    create_time: 100, update_time: 200,
    mapping: {
      root: { parent: null, message: null },
      system: node("root", "system", ["system prompt"]),
      question: node("system", "user", ["Question", { text: "details" }], { id: "message-1" }),
      alternative: node("question", "assistant", ["Inactive branch"]),
      hidden: node("question", "assistant", ["Hidden"], { metadata: { is_visually_hidden_from_conversation: true } }),
      internal: node("hidden", "tool", ["Tool input"], { recipient: "browser.search" }),
      answer: node("internal", "assistant", ["An answer"], {
        status: "finished_successfully", create_time: 200,
        metadata: {
          model_slug: "test-model",
          attachments: [{ name: "notes.txt", url: "https://example.org/private" }],
          citations: [{ metadata: { title: "Reference", url: "https://example.org/?access_token=fixture-secret" } }],
        },
      }),
    },
  };
}

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const sources = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && ![".git", "node_modules"].includes(entry.name)) sources.push(...await sourceFiles(path));
    else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) sources.push(path);
  }
  return sources;
}

test("Node syntax and strict plugin and MCP manifests", async () => {
  const pageReader = join(pilot, "extension", "chatgpt-reader.js");
  for (const path of [...await sourceFiles(root), pageReader]) {
    const result = spawnSync(process.execPath, ["--check", path], { windowsHide: true, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || String(result.error ?? path));
  }
  assert.doesNotMatch(await readFile(pageReader, "utf8"), /\beval\s*\(|\bnew\s+Function\s*\(/);

  const manifest = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest).sort(), ["author", "description", "displayName", "name", "suggestedPrompts", "version"]);
  assert.equal(manifest.name, "chatgpt-web-reader");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.match(manifest.displayName, /ChatGPT Web Reader/);
  assert.ok(manifest.description.trim());
  assert.deepEqual(Object.keys(manifest.author), ["name"]);
  assert.ok(manifest.author.name.trim());
  assert.ok(manifest.suggestedPrompts.length && manifest.suggestedPrompts.every((prompt) => /\p{Script=Han}/u.test(prompt)));

  const config = JSON.parse(await readFile(join(root, "mcp_config.example.json"), "utf8"));
  assert.deepEqual(Object.keys(config), ["mcpServers"]);
  assert.deepEqual(Object.keys(config.mcpServers), ["chatgpt-web-reader"]);
  const command = config.mcpServers["chatgpt-web-reader"];
  assert.deepEqual(Object.keys(command).sort(), ["args", "command", "env"]);
  assert.equal(command.command, "node");
  assert.ok(Array.isArray(command.args) && command.args.length === 1 && command.args[0].endsWith("server/index.mjs"));
  assert.ok(Object.keys(command.env).every((key) =>
    ["LOCAL_BROWSER_PILOT_DIR", "CHATGPT_WEB_READER_CDP_URL", "CHATGPT_ARCHIVE_DB"].includes(key)));
  if (command.env.CHATGPT_WEB_READER_CDP_URL) {
    assert.equal(command.env.CHATGPT_WEB_READER_CDP_URL, "http://127.0.0.1:9222");
  }
});

test("URL parser recognizes both ChatGPT origins, open conversations, projects and bare IDs", () => {
  const patterns = [
    [conversationUrl, conversationId, null, origin],
    ["https://chat.openai.com/c/" + conversationId.toUpperCase() + "?x=y#fragment",
      conversationId, null, "https://chat.openai.com"],
    [projectUrl, null, projectId, origin],
    [origin + "/g/" + projectId + "-lab/c/" + conversationId, conversationId, projectId, origin],
    [origin + "/", null, null, origin],
    [conversationId, conversationId, null],
    [projectId, null, projectId],
  ];
  for (const [input, wantedConversation, wantedProject, wantedOrigin] of patterns) {
    const route = parseChatGptUrl(input);
    assert.equal(route.valid, true, input);
    assert.equal(route.conversationId ?? null, wantedConversation);
    assert.equal(route.projectId ?? null, wantedProject);
    if (wantedOrigin) assert.equal(route.origin, wantedOrigin);
  }
  for (const input of ["", null, "not a URL", "https://chatgpt.com.evil.invalid/c/" + conversationId,
    "http://chatgpt.com/c/" + conversationId, "https://user:password@chatgpt.com/c/" + conversationId]) {
    assert.equal(parseChatGptUrl(input)?.valid ?? false, false, String(input));
  }
});

test("linearization follows the current branch, filters hidden roles and honors range, tail and character limits", () => {
  const data = fixture();
  const all = extractLinearMessages(data);
  assert.deepEqual(all.messages.map(({ role, text }) => [role, text]), [
    ["user", "Question\ndetails"], ["assistant", "An answer"],
  ]);
  assert.equal(all.totalTurns, 2);
  assert.equal(all.returnedTurns, 2);
  assert.equal(all.title, "Lab notes");
  assert.equal(all.gizmoId, projectId);
  assert.equal(all.currentNode, "answer");
  assert.equal(all.lastMessageRole, "assistant");
  assert.equal(all.lastMessageStatus, "finished_successfully");
  assert.equal(all.lastModel, "test-model");
  assert.equal(formatIsoTime(all.updateTime), "1970-01-01T00:03:20.000Z");
  assert.equal(formatIsoTime(null), null);
  assert.doesNotMatch(JSON.stringify(all), /Inactive branch|system prompt|Tool input|fixture-secret/);
  assert.deepEqual(extractLinearMessages(data, { tailTurns: 1 }).messages.map(({ role }) => role), ["assistant"]);
  assert.deepEqual(extractLinearMessages(data, { turnStart: 0, turnEnd: 1 }).messages.map(({ role }) => role), ["user"]);
  assert.deepEqual(extractLinearMessages(data, { roles: ["assistant"] }).messages.map(({ role }) => role), ["assistant"]);
  const limited = extractLinearMessages(data, { maxChars: 8 });
  assert.ok(limited.messages.reduce((size, { text }) => size + text.length, 0) <= 8);
  assert.equal(limited.truncated, true);
  data.mapping.system.parent = "answer";
  assert.equal(extractLinearMessages(data).totalTurns, 2);
});

test("Markdown preserves message bodies and safe exports reject protected paths", async (t) => {
  const dir = await tempDirectory(t);
  const conversation = { ...extractLinearMessages(fixture()), conversationId, url: conversationUrl, title: "Lab notes" };
  const markdown = formatConversationMarkdown(conversation);
  assert.match(markdown, /^# Lab notes/m);
  assert.match(markdown, /## Turn 1 · User\s+Question\s+details/);
  assert.match(markdown, /## Turn 2 · Assistant[\s\S]+An answer/);
  assert.doesNotMatch(markdown, /fixture-secret/);
  assert.doesNotMatch(sanitizeFileName("Lab / status: morning.txt"), /[/:]/);

  const safePath = join(dir, "ok.md");
  assert.equal(await validateSafeWritePath(safePath), safePath);
  await assert.rejects(async () => validateSafeWritePath(join(dir, ".gemini", "protected.md")));
  await assert.rejects(async () => validateSafeWritePath(join(dir, ".ssh", "protected.md")));
  await assert.rejects(async () => validateSafeWritePath("C:\\Windows\\reader-protected.md"));
  const exported = await writeBatchExport(join(dir, "batch"), [
    { ...conversation, ok: true, title: "Same / name" },
    { ...conversation, ok: true, conversationId: otherId, title: "Same / name" },
  ]);
  assert.equal(dirname(exported.indexPath), exported.saveDir);
  const files = (await readdir(exported.saveDir)).filter((name) => name.endsWith(".md"));
  assert.equal(files.length, 2);
  assert.equal(new Set(files.map((name) => name.toLowerCase())).size, 2);
  const index = JSON.parse(await readFile(exported.indexPath, "utf8"));
  assert.match(JSON.stringify(index), new RegExp(conversationId));
  for (const file of files) assert.match(await readFile(join(exported.saveDir, file), "utf8"), /An answer/);
});

function archiveFixture(directory) {
  const path = join(directory, "archive.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE conversations (conversation_id TEXT PRIMARY KEY, title TEXT, update_time REAL);" +
      "CREATE TABLE conversation_nodes (conversation_id TEXT, node_id TEXT, role TEXT, content_text TEXT, is_on_current_path INTEGER);" +
      "CREATE VIRTUAL TABLE message_fts USING fts5(conversation_id UNINDEXED, node_id UNINDEXED, role UNINDEXED, content_text);");
    db.prepare("INSERT INTO conversations VALUES (?, ?, ?)").run(archivedId, "Offline lab record", 200);
    db.prepare("INSERT INTO conversations VALUES (?, ?, ?)").run(untouchedId, "Other notes", 100);
    db.prepare("INSERT INTO conversation_nodes VALUES (?, ?, ?, ?, 1)")
      .run(archivedId, "offline-node", "assistant", "The offline nebula appears in this archived snippet.");
    db.prepare("INSERT INTO message_fts VALUES (?, ?, ?, ?)")
      .run(archivedId, "offline-node", "assistant", "The offline nebula appears in this archived snippet.");
  } finally {
    db.close();
  }
  return path;
}

test("archive status and search handle missing files and a read-only SQLite fixture", async (t) => {
  const dir = await tempDirectory(t);
  const missingPath = join(dir, "missing.sqlite");
  assert.equal(await resolveArchiveDbPath(missingPath), null);
  assert.equal((await getArchiveStatus(missingPath)).available, false);
  assert.equal((await searchArchive({ query: "nebula", dbPath: missingPath })).available, false);
  assert.deepEqual(await readdir(dir), []);

  const dbPath = archiveFixture(dir);
  const original = await readFile(dbPath);
  assert.equal(await resolveArchiveDbPath(dbPath), dbPath);
  const status = await getArchiveStatus(dbPath);
  assert.equal(status.available, true);
  assert.equal(status.conversationCount, 2);
  const title = await searchArchive({ query: "Offline lab", limit: 1, dbPath });
  assert.equal(title.available, true);
  assert.equal(title.items[0].title, "Offline lab record");
  const text = await searchArchive({ query: "nebula", limit: 2, dbPath });
  assert.equal(text.items[0].title, "Offline lab record");
  assert.match(text.items[0].snippet, /nebula/);
  assert.equal((await searchArchive({ query: "zzzznothing", limit: 2, dbPath })).items.length, 0);
  assert.deepEqual(await readFile(dbPath), original);
  assert.deepEqual(await readdir(dir), ["archive.sqlite"]);
});

const instance = "569da012-684a-4d57-a96d-5b9b5404e9d1";
const tabId = (id) => "ext:" + instance + ":" + id;
const tabs = [
  { tabId: tabId(1), title: "Generating", url: conversationUrl, active: true, windowId: 10, status: "complete" },
  { tabId: tabId(2), title: "Idle with draft", url: origin + "/c/" + otherId, active: false, windowId: 10 },
  { tabId: tabId(3), title: "Sleeping", url: origin + "/c/" + archivedId, discarded: true, active: false, windowId: 20 },
  { tabId: tabId(4), title: "Error", url: projectUrl, active: false, windowId: 20 },
  { tabId: tabId(5), title: "Timed out", url: origin + "/settings", active: false, windowId: 20 },
  { tabId: tabId(6), title: "Other domain", url: "https://example.org", active: false },
];

function runBrowserReader(params, fetch) {
  const read = runInNewContext("(" + chatgptReadOperation.toString() + ")", {
    AbortController, AbortSignal, URL, URLSearchParams, fetch, setTimeout, clearTimeout,
    location: new URL(conversationUrl),
    document: { title: "Lab notes", querySelector: () => null, querySelectorAll: () => [] },
  });
  return read(params);
}

async function startHub(t) {
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    for (const socket of hub.clients) socket.terminate();
    await new Promise((resolve) => hub.close(resolve));
  });
  await once(hub, "listening");
  const token = randomBytes(32).toString("hex");
  const cookieSecret = "mock-cookie-sensitive-value";
  const calls = [];
  const state = { connected: true, mode: "normal", authenticated: false, dispatched: [] };
  hub.on("connection", (socket, request) => {
    const url = new URL(request.url, "http://127.0.0.1");
    state.authenticated = url.pathname === "/rpc" && url.searchParams.get("token") === token;
    if (!state.authenticated) return socket.terminate();
    socket.on("message", (payload) => {
      const { id, action, params, timeout } = JSON.parse(payload);
      calls.push({ action, params, ...(timeout !== undefined ? { timeout } : {}) });
      const send = (response) => socket.send(JSON.stringify({ type: "result", id, ...response }));
      const reply = (result) => send({ ok: true, result });
      if (action === "status") return reply({ connected: state.connected, browserCount: Number(state.connected) });
      if (action === "list_tabs") return reply({ tabs });
      const tab = tabs.find(({ tabId }) => tabId === params.tabId);
      if (action === "get_content") {
        return reply({ title: tab.title, url: tab.url + "?token=" + token,
          text: "Visible fallback page", cookies: cookieSecret, interactiveElements: ["private UI"] });
      }
      if (action !== "chatgpt_read") return send({ ok: false, error: "Unknown action" });
      if (state.mode === "hub_stale") return send({ ok: false, error: "Unknown bridge action: chatgpt_read" });
      if (state.mode === "extension_stale") return send({ ok: false, error: "Unknown extension action: chatgpt_read" });
      if (state.mode === "browser_stale") return send({ ok: false, error: "Unknown browser action." });
      if (state.mode === "auth") {
        return reply({ ok: false, error: "auth_or_challenge_required", status: 403,
          message: "Sign in to ChatGPT in the browser.", access_token: token, headers: { Cookie: cookieSecret } });
      }
      if (state.mode === "sleep_first" && params.tabId === tabId(1)) return reply({ ok: false, error: "tab_discarded_or_sleeping" });
      if (state.mode === "timeout_first" && params.tabId === tabId(1)) return;
      const read = (id, options) => ({
        ok: true, source: "api", conversationId: id, url: origin + "/c/" + id,
        ...extractLinearMessages(fixture(), options),
      });
      switch (params.action) {
        case "status":
          return reply({ ok: true, loggedInHint: true, currentConversationId: conversationId });
        case "inspect_live":
          if (tab.tabId === tabId(5)) return;
          return reply({
            ok: true, state: tab.tabId === tabId(1) ? "generating" : tab.tabId === tabId(2) ? "idle" : "error",
            hasDraft: tab.tabId === tabId(2), tailTurns: [{ role: "assistant", text: "Last visible turn" }],
          });
        case "recent_activity_pulse":
          if (state.mode === "pulse_failover" && tab.tabId === tabId(2)) return reply({ ok: false, error: "tab_discarded_or_sleeping" });
          return reply({ ok: true, items: [{ id: conversationId, lastMessageStatus: "in_progress" },
            { id: otherId, lastMessageStatus: "finished_successfully" }] });
        case "list_conversations":
          return reply({ ok: true, offset: params.offset, total: 1, items: [{ id: conversationId, title: "Lab notes" }] });
        case "list_projects":
          return reply({ ok: true, items: [{ id: params.projectId ? conversationId : projectId }], cursor: null });
        case "read_conversation":
          return reply(read(params.conversationId ?? conversationId, params));
        case "batch_read_conversations": {
          const ids = params.conversationIds ?? [conversationId, otherId];
          if (state.mode === "rate_limit") {
            return void runBrowserReader(params, async (input, options) => {
              const url = new URL(input);
              assert.equal(url.origin, origin);
              assert.equal(options.method, "GET");
              if (url.pathname === "/api/auth/session") return Response.json({ accessToken: token });
              assert.ok(options.headers?.Authorization === "Bearer " + token, "Credential stays in same-origin browser request.");
              assert.match(url.pathname, /^\/backend-api\/conversation\//);
              const id = url.pathname.split("/").at(-1);
              state.dispatched.push(id);
              if (id === otherId) {
                return Response.json({}, { status: 429, headers: { "retry-after": "45" } });
              }
              return Response.json(fixture());
            }).then(reply, () => send({ ok: false, error: "Test browser fixture failed." }));
          }
          state.dispatched.push(...ids);
          return reply({ ok: true, conversations: ids.map((id) => read(id, params)) });
        }
        case "search_conversations":
          return reply({ ok: true, items: [{ id: conversationId, title: "Live lab notes", snippet: "Live nebula" }] });
        default:
          return reply({ ok: false, error: "unknown_chatgpt_read_action" });
      }
    });
  });
  async function disconnectPeers() {
    await Promise.all([...hub.clients].map(async (socket) => {
      const closed = once(socket, "close");
      socket.terminate();
      await closed;
    }));
  }
  return { state, calls, token, cookieSecret, wsPort: hub.address().port, disconnectPeers };
}

async function startClient(t, hub, options = {}) {
  const client = new Client({ name: "chatgpt-reader-tests", version: "1.0.0" });
  const stdio = new StdioClientTransport({
    command: process.execPath, args: [serverPath], cwd: root, stderr: "pipe",
    env: {
      LOCAL_BROWSER_PILOT_DIR: pilot,
      CHATGPT_WEB_READER_WS_PORT: String(hub.wsPort),
      CHATGPT_WEB_READER_TOKEN: hub.token,
      CHATGPT_WEB_READER_CDP_URL: "http://127.0.0.1:1",
      ...options,
    },
  });
  let stderr = "";
  t.after(() => client.close());
  stdio.stderr.setEncoding("utf8");
  stdio.stderr.on("data", (line) => { stderr += line; });
  await client.connect(stdio);
  async function call(name, args = {}) {
    const reply = await client.callTool({ name: "chatgpt_" + name, arguments: args });
    const serialized = JSON.stringify(reply) + stderr;
    assert.equal(serialized.includes(hub.token), false, "Bridge credentials must stay private.");
    assert.equal(serialized.includes(hub.cookieSecret), false, "Cookie values must stay private.");
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    return reply.structuredContent;
  }
  return { client, call };
}

test("all eight read-only MCP tools work over stdio with a mock extension hub", { timeout: 20_000 }, async (t) => {
  const temp = await tempDirectory(t);
  const hub = await startHub(t);
  const { client, call } = await startClient(t, hub);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [...toolNames].sort());
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.inputSchema.properties.backend && tool.inputSchema.properties.cdpUrl);
    assert.equal(Boolean(tool.inputSchema.properties.tabId), tool.name !== "chatgpt_live_overview");
  }

  const dbPath = archiveFixture(temp);
  const status = await call("status", { archiveDbPath: dbPath });
  assert.equal(status.ok, true);
  assert.equal(status.selectedBackend, "extension");
  assert.equal(status.extension.role, "peer");
  assert.equal(status.extension.connected, true);
  assert.equal(status.cdp.connected, false);
  assert.equal(status.openChatGptTabsCount, 5);
  assert.equal(status.currentTab.tabId, tabId(1));
  assert.equal(status.currentTab.state, "generating");
  assert.equal(status.hookReady, true);
  assert.equal(status.archive.available, true);
  assert.equal(hub.state.authenticated, true);

  hub.state.mode = "pulse_failover";
  const overview = await call("live_overview", { backend: "extension", tabTimeoutMs: 100, tabConcurrency: 3,
    recentLimit: 9, inspectRecentCount: 4 });
  hub.state.mode = "normal";
  assert.deepEqual(overview.summary, {
    openChatGptTabsCount: 5, activeGeneratingTabs: 1, erroredTabs: 1, tabsWithDrafts: 1,
    sleepingTabs: 2, recentInProgressConversations: 1, backendUsed: "extension",
    degradedMode: false, reloadInstruction: null,
  });
  assert.deepEqual(overview.openTabs.filter(({ state }) => state === "sleeping_or_unreachable").map(({ tabId }) => tabId),
    [tabId(3), tabId(5)]);
  const pulses = hub.calls.filter(({ params }) => params?.action === "recent_activity_pulse");
  assert.deepEqual(pulses.map(({ params }) => params.tabId), [tabId(2), tabId(1)]);
  assert.deepEqual(pulses.map(({ params }) => [params.recentLimit, params.inspectRecentCount, params.concurrency]), [[9, 4, 3], [9, 4, 3]]);
  assert.deepEqual(overview.recentActivity.items.map(({ activityStatus }) => activityStatus), ["in_progress", "finished"]);
  const inspections = hub.calls.filter(({ params, timeout }) => params?.action === "inspect_live" && timeout === 1000);
  assert.equal(inspections.length, 4);

  const listing = await call("list_conversations", { offset: 5, limit: 120, maxPages: 4, archived: true, query: "Lab" });
  assert.equal(listing.items[0].title, "Lab notes");
  assert.equal(listing.offset, 5);
  assert.equal(hub.calls.at(-1).params.maxPages, 4);
  assert.equal(hub.calls.at(-1).params.archived, true);
  assert.equal((await call("list_projects")).items[0].id, projectId);
  assert.equal((await call("list_projects", { projectId: projectUrl, fetchAllPages: true })).items[0].id, conversationId);
  assert.equal(hub.calls.at(-1).params.tabId, tabId(4));

  const json = await call("read_conversation", { urlOrId: conversationUrl, tailTurns: 1, format: "json" });
  assert.deepEqual(json.messages.map(({ text }) => text), ["An answer"]);
  assert.equal(json.markdown, undefined);
  const md = await call("read_conversation", { urlOrId: conversationId, format: "markdown" });
  assert.match(md.markdown, /## Turn 1 · User[\s\S]+## Turn 2 · Assistant[\s\S]+An answer/);

  const batch = await call("batch_read", { urlsOrIds: [conversationId, otherId], saveDir: join(temp, "mcp-batch"), format: "markdown" });
  assert.equal(batch.ok, true);
  assert.equal(batch.conversations.length, 2);
  assert.match(batch.conversations[0].markdown, /An answer/);
  assert.equal((await readdir(batch.saveDir)).filter((name) => name.endsWith(".md")).length, 2);
  assert.match(await readFile(batch.indexPath, "utf8"), new RegExp(otherId));
  assert.equal(hub.calls.at(-1).params.tailTurns, 6);
  assert.equal(hub.calls.at(-1).params.maxCharsPerConv, 15_000);
  assert.equal(hub.calls.at(-1).params.concurrency, 1);
  assert.equal((await call("batch_read", { projectId: projectUrl, recentLimit: 7 })).ok, true);
  assert.equal(hub.calls.at(-1).params.projectId, projectId);
  assert.equal(hub.calls.at(-1).params.limit, 7);
  assert.equal((await call("batch_read", { recentLimit: 4, query: "Lab", archived: true })).ok, true);
  assert.equal(hub.calls.at(-1).params.recentLimit, 4);
  assert.equal(hub.calls.at(-1).params.archived, true);

  hub.state.mode = "rate_limit";
  hub.state.dispatched.length = 0;
  const limited = await call("batch_read", { urlsOrIds: [conversationId, otherId, untouchedId], concurrency: 1 });
  assert.equal(limited.stoppedReason, "rate_limited");
  assert.equal(limited.stopError.status, 429);
  assert.equal(limited.stoppedEarly, true);
  assert.deepEqual(hub.state.dispatched, [conversationId, otherId]);
  assert.equal(limited.conversations.filter(({ ok }) => ok).length, 1);
  hub.state.mode = "normal";

  const search = await call("search", { query: "nebula", scope: "both", archiveDbPath: dbPath });
  assert.equal(search.ok, true);
  assert.deepEqual(search.items.map(({ title }) => title), ["Live lab notes", "Offline lab record"]);
  assert.equal(search.archive.available, true);
  const countBeforeArchiveSearch = hub.calls.length;
  assert.equal((await call("search", { query: "nebula", scope: "archive", archiveDbPath: dbPath })).items.length, 1);
  assert.equal(hub.calls.length, countBeforeArchiveSearch);

  const savePath = join(temp, "single.md");
  const exported = await call("export_conversation", { urlOrId: conversationId, savePath, tailTurns: 1 });
  assert.equal(exported.savedPath, savePath);
  assert.match(exported.markdown, /## Turn 2 · Assistant[\s\S]+An answer/);
  assert.doesNotMatch(exported.markdown, /## Turn 1/);
  assert.equal(await readFile(savePath, "utf8"), exported.markdown);
  assert.equal(exported.bytes, Buffer.byteLength(exported.markdown));

  const callCount = hub.calls.length;
  assert.equal((await call("list_conversations", { limit: 501 })).error, "invalid_arguments");
  assert.equal((await call("batch_read", { urlsOrIds: [conversationId], query: "incompatible" })).error, "invalid_arguments");
  assert.equal((await call("read_conversation", { urlOrId: "https://chatgpt.com.example.org/c/" + conversationId })).error, "invalid_conversation_id");
  assert.equal(hub.calls.length, callCount);
});

test("auth errors preserve shape, stale peers return DOM content, and unpinned reads fail over", { timeout: 15_000 }, async (t) => {
  const hub = await startHub(t);
  const { call } = await startClient(t, hub);
  hub.state.mode = "auth";
  const auth = await call("read_conversation", { urlOrId: conversationId });
  assert.equal(auth.ok, false);
  assert.equal(auth.error, "auth_or_challenge_required");
  assert.equal(auth.status, 403);
  assert.equal(auth.message, "Sign in to ChatGPT in the browser.");
  assert.equal(hub.calls.filter(({ action }) => action === "get_content").length, 0);

  for (const [mode, error, hubRestartRequired, extensionReloadRequired] of [
    ["hub_stale", "hub_restart_required", true, undefined],
    ["extension_stale", "extension_reload_required", undefined, true],
    ["browser_stale", "extension_reload_required", true, true],
  ]) {
    hub.state.mode = mode;
    const fallback = await call("read_conversation", { urlOrId: conversationId, maxChars: 300 });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.degradedMode, true);
    assert.equal(fallback.hubRestartRequired, hubRestartRequired);
    assert.equal(fallback.extensionReloadRequired, extensionReloadRequired);
    assert.match(fallback.reloadInstruction, /edge:\/\/extensions/);
    if (mode === "browser_stale") {
      assert.equal(fallback.reloadInstruction,
        "请在 edge://extensions 刷新 Local Browser Pilot 扩展；若刷新后仍提示旧版本，请重载/重启 local-browser-pilot MCP 插件以启用高速接口");
    }
    assert.equal(fallback.pageText, "Visible fallback page");
    assert.equal(fallback.url, conversationUrl);
    assert.equal(hub.calls.at(-1).action, "get_content");
    assert.deepEqual(hub.calls.at(-1).params, { tabId: tabId(1), maxChars: 300 });
    const markdown = await call("read_conversation", { urlOrId: conversationId, format: "markdown" });
    assert.match(markdown.markdown, /Visible fallback page/);
    const unavailable = await call("read_conversation", { urlOrId: untouchedId });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.error, error);
    assert.equal(unavailable.hubRestartRequired, hubRestartRequired);
    assert.equal(unavailable.extensionReloadRequired, extensionReloadRequired);
    assert.equal(unavailable.reloadInstruction, fallback.reloadInstruction);
    assert.equal(hub.calls.at(-1).action, "chatgpt_read");
    const status = await call("status", { backend: "extension" });
    assert.equal(status.hookReady, false);
    assert.equal(status.currentTab.hubRestartRequired, hubRestartRequired);
    assert.equal(status.currentTab.extensionReloadRequired, extensionReloadRequired);
    const overview = await call("live_overview", { backend: "extension", includeRecentApi: false });
    assert.equal(overview.summary.degradedMode, true);
    assert.equal(overview.openTabs[0].hubRestartRequired, hubRestartRequired);
    assert.equal(overview.openTabs[0].extensionReloadRequired, extensionReloadRequired);
    assert.equal(overview.recentActivity, null);
  }

  hub.state.mode = "sleep_first";
  const count = hub.calls.length;
  const recovered = await call("read_conversation", { urlOrId: conversationId });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.tabId, tabId(2));
  assert.deepEqual(hub.calls.slice(count).filter(({ action }) => action === "chatgpt_read").map(({ params }) => params.tabId),
    [tabId(1), tabId(2)]);
  const pinned = await call("read_conversation", { urlOrId: conversationId, tabId: tabId(1), backend: "cdp" });
  assert.equal(pinned.error, "tab_discarded_or_sleeping");

  const transport = new ChatGptTransport({ wsPort: hub.wsPort, token: hub.token });
  t.after(() => transport.close());
  hub.state.mode = "timeout_first";
  const timed = await transport.callChatGptRead({ action: "read_conversation", conversationId },
    { backend: "extension", tabTimeoutMs: 100 });
  assert.equal(timed.tabId, tabId(2));
  hub.state.mode = "normal";
  await hub.disconnectPeers();
  const reconnected = await transport.callChatGptRead({ action: "read_conversation", conversationId },
    { backend: "extension" });
  assert.equal(reconnected.ok, true);
  assert.equal(reconnected.tabId, tabId(1));
});

async function startCdp(t, {
  targets = [
    { type: "page", id: "chat-page", title: "CDP ChatGPT", url: conversationUrl },
    { type: "page", id: "non-chat", title: "External", url: "https://example.org" },
    { type: "worker", id: "chat-worker", url: conversationUrl },
  ],
  readTarget = () => ({ ok: true, state: "idle", hookReady: true }),
} = {}) {
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer((request, response) => {
    const url = "ws://127.0.0.1:" + server.address().port + "/devtools/browser/mock";
    const data = request.url === "/json/version" ? { Browser: "Mock CDP", webSocketDebuggerUrl: url } :
      request.url === "/json/list" ? targets : null;
    if (!data) return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  });
  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/devtools/browser/mock") return socket.destroy();
    sockets.handleUpgrade(request, socket, head, (peer) => sockets.emit("connection", peer, request));
  });
  const calls = [];
  sockets.on("connection", (peer) => {
    let targetId;
    peer.on("message", (data) => {
      const call = JSON.parse(data);
      calls.push(call);
      const attaching = call.method === "Target.attachToTarget";
      if (attaching) targetId = call.params.targetId;
      const result = attaching ? { sessionId: "session-fixture" } : {
        result: { type: "object", value: readTarget(targetId) },
      };
      peer.send(JSON.stringify({ id: call.id, result }));
    });
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    for (const peer of sockets.clients) peer.terminate();
    sockets.close();
    await new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  return { calls, url: "http://127.0.0.1:" + server.address().port };
}

test("CDP discovery, auto fallback, pinned routing and fixed Runtime.evaluate", { timeout: 15_000 }, async (t) => {
  const hub = await startHub(t);
  const cdp = await startCdp(t);
  const transport = new ChatGptTransport({ wsPort: hub.wsPort, token: hub.token, cdpUrl: cdp.url });
  t.after(() => transport.close());

  assert.equal((await transport.listChatGptTabs())[0].backend, "extension");
  hub.state.connected = false;
  assert.deepEqual((await transport.listChatGptTabs()).map(({ tabId }) => tabId), ["cdp:chat-page"]);
  const { call } = await startClient(t, hub, { CHATGPT_WEB_READER_CDP_URL: cdp.url });
  const status = await call("status");
  assert.equal(status.selectedBackend, "cdp");
  assert.equal(status.extension.connected, false);
  assert.equal(status.cdp.connected, true);

  hub.state.connected = true;
  const read = await call("read_conversation", { backend: "extension", tabId: "cdp:chat-page", urlOrId: conversationId });
  assert.equal(read.backend, "cdp");
  assert.equal(read.tabId, "cdp:chat-page");
  const [attach, evaluation] = cdp.calls.slice(-2);
  assert.equal(attach.method, "Target.attachToTarget");
  assert.deepEqual(attach.params, { targetId: "chat-page", flatten: true });
  assert.equal(evaluation.method, "Runtime.evaluate");
  assert.equal(evaluation.sessionId, "session-fixture");
  assert.equal(evaluation.params.awaitPromise, true);
  assert.equal(evaluation.params.returnByValue, true);
  assert.equal(evaluation.params.allowUnsafeEvalBlockedByCSP, false);
  const prefix = "(" + chatgptReadOperation.toString() + ")(";
  assert.ok(evaluation.params.expression.startsWith(prefix));
  const params = JSON.parse(evaluation.params.expression.slice(prefix.length, -1));
  assert.equal(params.action, "read_conversation");
  assert.equal(params.conversationId, conversationId);
  const overview = await call("live_overview", { tabTimeoutMs: 100, includeRecentApi: false });
  assert.equal(overview.summary.backendUsed, "both");
  assert.ok(overview.openTabs.some(({ tabId }) => tabId === "cdp:chat-page"));

  const before = cdp.calls.length;
  const denied = await call("list_conversations", { backend: "cdp", cdpUrl: "http://example.org:9222" });
  assert.equal(denied.error, "no_chatgpt_tab");
  assert.match(denied.message, /loopback/);
  assert.equal(cdp.calls.length, before);
  hub.state.connected = false;
  const disconnected = await call("list_conversations", { backend: "auto", cdpUrl: "http://127.0.0.1:1" });
  assert.equal(disconnected.error, "no_chatgpt_tab");
  assert.match(disconnected.message, /Extension:.*CDP:/);
});

test("CDP ranks loaded tabs ahead of restored tabs with placeholder titles", async (t) => {
  const cdp = await startCdp(t, {
    targets: [
      ...["chatgpt.com", " CHAT.OPENAI.COM ", ""].map((title, index) => ({
        type: "page", id: "restored-" + index, title, url: conversationUrl,
      })),
      { type: "page", id: "loaded", title: "ChatGPT", url: origin + "/" },
    ],
    readTarget: (id) => id === "loaded" ? { ok: true } : { ok: false, error: "not_chatgpt_origin", origin: "null" },
  });
  const transport = new ChatGptTransport({ cdpUrl: cdp.url });
  t.after(() => transport.close());

  const read = await transport.callChatGptRead({ action: "read_conversation", conversationId }, { backend: "cdp" });
  assert.equal(read.ok, true);
  assert.equal(read.tabId, "cdp:loaded");
  assert.deepEqual(cdp.calls.filter(({ method }) => method === "Target.attachToTarget")
    .map(({ params }) => params.targetId), ["loaded"]);
});

test("CDP retries through the sixth candidate and preserves pinned tab errors", async (t) => {
  const ids = ["restored-1", "transport-failure", "restored-2", "restored-3", "restored-4", "loaded"];
  const cdp = await startCdp(t, {
    targets: ids.map((id) => ({ type: "page", id, title: "ChatGPT", url: origin + "/" })),
    readTarget: (id) => {
      if (id === "transport-failure") return undefined;
      if (id === "loaded") return { ok: true };
      return { ok: false, error: "not_chatgpt_origin", origin: "null" };
    },
  });
  const transport = new ChatGptTransport({ cdpUrl: cdp.url });
  t.after(() => transport.close());

  const read = await transport.callChatGptRead({ action: "status" }, { backend: "cdp" });
  assert.equal(read.ok, true);
  assert.equal(read.tabId, "cdp:loaded");
  assert.deepEqual(cdp.calls.filter(({ method }) => method === "Target.attachToTarget")
    .map(({ params }) => params.targetId), ids);

  const pinned = await transport.callChatGptRead({ action: "status", tabId: "cdp:restored-1" });
  assert.deepEqual(pinned, {
    ok: false, error: "not_chatgpt_origin", origin: "null", tabId: "cdp:restored-1", backend: "cdp",
  });
  const pinnedTransport = await transport.callChatGptRead({ action: "status" }, { tabId: "cdp:transport-failure" });
  assert.equal(pinnedTransport.error, "reader_transport_failed");
  assert.equal(pinnedTransport.tabId, "cdp:transport-failure");
});

test("CDP overview counts unloaded renderer origins as sleeping", async (t) => {
  const rendererOrigins = new Map([
    ["opaque", "null"], ["empty", ""], ["missing", undefined], ["chrome-error", "chrome-error://chromewebdata/"],
    ["edge", "edge://newtab/"], ["blank", "about:blank"], ["foreign", "https://example.org"],
  ]);
  const cdp = await startCdp(t, {
    targets: [...rendererOrigins.keys()].map((id) => ({ type: "page", id, title: "chatgpt.com", url: origin + "/" })),
    readTarget: (id) => ({ ok: false, error: "not_chatgpt_origin", origin: rendererOrigins.get(id) }),
  });
  const transport = new ChatGptTransport({ cdpUrl: cdp.url });
  t.after(() => transport.close());

  const overview = await transport.getLiveOverview({ backend: "cdp", includeRecentApi: false });
  assert.equal(overview.summary.sleepingTabs, 6);
  assert.equal(overview.summary.erroredTabs, 1);
  assert.deepEqual(overview.openTabs.map(({ state }) => state), [...Array(6).fill("sleeping_or_unreachable"), "error"]);
  assert.equal(overview.openTabs.at(-1).origin, "https://example.org");
});

test("list_projects parses nested snorlax gizmo.gizmo schema and paginates project conversations via cursor", async () => {
  const seenUrls = [];
  const sidebarResult = await runBrowserReader({ action: "list_projects", fetchAllPages: true, limit: 50 }, async (input) => {
    const url = new URL(input);
    seenUrls.push(url.pathname + url.search);
    if (url.pathname === "/api/auth/session") return Response.json({ accessToken: "tok" });
    assert.equal(url.pathname, "/backend-api/gizmos/snorlax/sidebar");
    assert.equal(url.searchParams.get("conversations_per_gizmo"), "5");
    assert.equal(url.searchParams.get("owned_only"), "true");
    assert.equal(url.searchParams.get("limit"), null);
    return Response.json({
      items: [{
        gizmo: { gizmo: { id: projectId, display: { name: "Jarvis" } } },
        conversations: { items: [{ id: conversationId, title: "Hermes setup", gizmo_id: projectId }], cursor: null },
      }],
      cursor: null,
    });
  });
  assert.equal(sidebarResult.ok, true);
  assert.equal(sidebarResult.source, "api");
  assert.equal(sidebarResult.items.length, 1);
  assert.equal(sidebarResult.items[0].id, projectId);
  assert.equal(sidebarResult.items[0].title, "Jarvis");
  assert.equal(sidebarResult.items[0].items[0].id, conversationId);

  const projectPages = [];
  const convResult = await runBrowserReader({ action: "list_projects", projectId, fetchAllPages: true, limit: 10 }, async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/auth/session") return Response.json({ accessToken: "tok" });
    assert.equal(url.pathname, "/backend-api/gizmos/" + projectId + "/conversations");
    assert.equal(url.searchParams.get("limit"), null);
    const cursor = url.searchParams.get("cursor");
    projectPages.push(cursor);
    if (cursor === "0") {
      return Response.json({ items: [{ id: conversationId, title: "Page 1" }], cursor: "page-2" });
    }
    if (cursor === "page-2") {
      return Response.json({ items: [{ id: otherId, title: "Page 2" }], cursor: null });
    }
    throw new Error("Unexpected cursor: " + cursor);
  });
  assert.equal(convResult.ok, true);
  assert.equal(convResult.source, "api");
  assert.deepEqual(projectPages, ["0", "page-2"]);
  assert.deepEqual([...convResult.items.map(({ id }) => id)], [conversationId, otherId]);

  const domFallback = await runBrowserReader({ action: "list_projects", projectId }, async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/auth/session") return Response.json({ accessToken: "tok" });
    return new Response("bad", { status: 500 });
  });
  assert.equal(domFallback.ok, true);
  assert.equal(domFallback.source, "dom");
  assert.equal(domFallback.fallbackReason, "api_request_failed:500");
});

test("offline archive reader reads full linear conversations and acts as auto fallback when browser is disconnected", async (t) => {
  const dir = await tempDirectory(t);
  const dbPath = join(dir, "full-archive.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE conversations (conversation_id TEXT PRIMARY KEY, title TEXT, create_time REAL, update_time REAL, current_node TEXT, is_archived INTEGER);" +
      "CREATE TABLE conversation_nodes (conversation_id TEXT, node_id TEXT, parent_node_id TEXT, message_id TEXT, role TEXT, create_time REAL, content_type TEXT, content_text TEXT, metadata_json TEXT, is_on_current_path INTEGER);"
    );
    db.prepare("INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)").run(archivedId, "Offline Branch", 10, 30, "n3", 0);
    db.prepare("INSERT INTO conversation_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(archivedId, "n1", null, "m1", "user", 10, "text", "First question", "{}", 1);
    db.prepare("INSERT INTO conversation_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(archivedId, "n2-alt", "n1", "m2a", "assistant", 15, "text", "Old branch", "{}", 0);
    db.prepare("INSERT INTO conversation_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(archivedId, "n2", "n1", "m2", "assistant", 20, "text", "First answer", '{"model_slug":"gpt-test"}', 1);
    db.prepare("INSERT INTO conversation_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(archivedId, "n3", "n2", "m3", "user", 30, "text", "Follow up", "{}", 1);
  } finally {
    db.close();
  }

  const direct = readArchiveConversation({ conversationId: archivedId, dbPath });
  assert.equal(direct.ok, true);
  assert.equal(direct.source, "archive");
  assert.equal(direct.totalTurns, 3);
  assert.deepEqual(direct.messages.map(({ text }) => text), ["First question", "First answer", "Follow up"]);
  assert.equal(direct.lastModel, "gpt-test");

  const hub = await startHub(t);
  hub.state.connected = false;
  const { call } = await startClient(t, hub);
  const fallback = await call("read_conversation", { urlOrId: archivedId, mode: "auto", tailTurns: 2, archiveDbPath: dbPath });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.source, "archive");
  assert.equal(fallback.liveFallbackReason, "no_chatgpt_tab");
  assert.deepEqual(fallback.messages.map(({ text }) => text), ["First answer", "Follow up"]);

  const explicitArchive = await call("read_conversation", { urlOrId: archivedId, mode: "archive", format: "markdown", archiveDbPath: dbPath });
  assert.equal(explicitArchive.ok, true);
  assert.equal(explicitArchive.source, "archive");
  assert.match(explicitArchive.markdown, /# Offline Branch/);
  assert.match(explicitArchive.markdown, /First answer/);
});
