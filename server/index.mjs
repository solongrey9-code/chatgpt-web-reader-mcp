import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { ChatGptTransport } from "./bridge-client.mjs";
import {
  extractLinearMessages, formatConversationMarkdown, formatIsoTime, parseChatGptUrl,
  validateSafeWritePath, writeBatchExport, writeMarkdownFile,
} from "./formatter.mjs";
import { getArchiveStatus, readArchiveConversation, searchArchive } from "./archive-reader.mjs";

const integer = (description, minimum, maximum, defaultValue) => ({
  type: "integer", description, minimum, maximum, ...(defaultValue === undefined ? {} : { default: defaultValue }),
});
const text = (description, maxLength = 4096, minLength = 1) => ({ type: "string", description, minLength, maxLength });
const bool = (description) => ({ type: "boolean", description });
const enumString = (values, description) => ({ type: "string", enum: values, description });
const projectId = text("ChatGPT project URL or ID beginning with g-p-.");
const urlOrId = text("ChatGPT conversation URL or ID. Omit to read the selected tab's current conversation.");
const query = text("Case-insensitive search query.", 500, 0);
const format = enumString(["json", "markdown"], "Result format. Markdown is also returned in the markdown field.");
const roles = { type: "array", items: text("Message role.", 40), maxItems: 20, uniqueItems: true };
const tailTurns = integer("Return the last N turns after filtering roles. A positive value overrides the turn range.", 0, 10_000);
const maxChars = integer("Maximum characters across returned message text.", 0, 1_000_000, 120_000);
const shared = {
  backend: enumString(["auto", "extension", "cdp"], "auto prefers the extension, then tries local CDP."),
  cdpUrl: text("Optional loopback CDP HTTP origin, such as http://127.0.0.1:9222."),
};
const tabId = text("Pin the operation to an ext: or cdp: tab ID from an overview.", 200);

function tool(action, description, properties = {}, constraints = {}) {
  return {
    name: "chatgpt_" + action, description,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { ...shared, ...(action === "live_overview" ? {} : { tabId }), ...properties },
      ...constraints,
    },
  };
}

const tools = [
  tool("live_overview", "Inspect open ChatGPT tabs for generation, thinking, tool use, errors, drafts and recent turns. Optionally check recent account activity.", {
    includeRecentApi: bool("Check recent account activity. Defaults to true."),
    recentLimit: integer("Number of conversations in the recent activity pulse.", 1, 50, 20),
    inspectRecentCount: integer("Number of recent conversations to inspect for in-progress turns.", 0, 15, 8),
    tabConcurrency: integer("Maximum concurrent open tab probes.", 1, 8, 4),
    tabTimeoutMs: integer("Per-tab probe timeout in milliseconds.", 1, 30_000, 5000),
  }),
  tool("status", "Report extension hub or peer health, loopback CDP health, open ChatGPT tabs, hook readiness, and the offline archive.", {
    archiveDbPath: text("Optional path to the read-only SQLite archive."),
  }),
  tool("list_conversations", "List ChatGPT conversations across pages in recent-update order, with optional archive and title filters.", {
    offset: integer("Offset into the conversation listing.", 0, Number.MAX_SAFE_INTEGER, 0),
    limit: integer("Maximum number of conversations to return.", 1, 500, 28),
    archived: bool("List archived conversations."),
    query,
    maxPages: integer("Maximum pages to read.", 1, 10),
  }),
  tool("list_projects", "List ChatGPT Projects, or list conversations in a project using its URL or ID.", {
    projectId, cursor: { type: ["string", "integer", "null"] },
    limit: integer("Maximum number of results to return.", 1, 200, 50),
    fetchAllPages: bool("Continue fetching pages while a cursor is available, up to the requested limit."),
  }),
  tool("read_conversation", "Read messages on the current conversation branch, optionally selecting roles, an index range, or the latest turns. Supports live browser API, DOM, and read-only offline SQLite archive.", {
    urlOrId, mode: enumString(["auto", "api", "dom", "archive"], "auto uses the live API (with DOM and offline archive fallback); archive reads directly from the local SQLite archive."),
    roles, turnStart: integer("Zero-based start in the filtered turns.", 0, Number.MAX_SAFE_INTEGER),
    turnEnd: { ...integer("Exclusive end in the filtered turns.", 0, Number.MAX_SAFE_INTEGER), type: ["integer", "null"] },
    tailTurns, maxChars, format,
    archiveDbPath: text("Optional path to the read-only SQLite archive."),
  }),
  tool("batch_read", "Read many conversations by ID or URL, project, or recent listing. Optionally write Markdown files and an index to a local directory.", {
    urlsOrIds: { type: "array", items: urlOrId, minItems: 1, maxItems: 60 }, projectId,
    recentLimit: integer("Maximum conversations to read from a project or recent listing.", 1, 60),
    query, archived: bool("Select the archived recent listing."),
    roles, tailTurns: { ...tailTurns, default: 6 },
    maxCharsPerConv: integer("Maximum message characters per conversation.", 0, 1_000_000, 15_000),
    concurrency: integer("Number of simultaneous conversation reads. Defaults to 1 to avoid rate limits.", 1, 5, 1),
    delayMs: integer("Delay in milliseconds between batch chunks.", 0, 5000),
    format, saveDir: text("Optional directory for Markdown files and index.json."),
  }),
  tool("search", "Search live ChatGPT conversations and the optional read-only SQLite archive.", {
    query: text("Text to find across conversations.", 500),
    scope: enumString(["live", "archive", "both"], "Sources to search. Defaults to both."),
    limit: integer("Maximum number of combined results.", 1, 100, 20),
    maxScan: integer("Maximum conversations to scan for live matches.", 1, 500, 50),
    includeArchived: bool("Include archived conversations in the live search."),
    archiveDbPath: text("Optional path to the read-only SQLite archive."),
  }, { required: ["query"] }),
  tool("export_conversation", "Return a conversation as Markdown and optionally save it to a local file.", {
    urlOrId, mode: enumString(["auto", "api", "dom", "archive"], "auto uses the live API (with offline archive fallback); archive exports from the local SQLite archive."),
    roles, tailTurns, maxChars,
    archiveDbPath: text("Optional path to the read-only SQLite archive."),
    savePath: text("Optional file path for the Markdown export."),
  }),
];

const validator = new AjvJsonSchemaValidator();
const validators = new Map(tools.map(({ name, inputSchema }) => [name, validator.getValidator(inputSchema)]));
const browser = new ChatGptTransport();
const server = new Server({ name: "chatgpt-web-reader", version: "2.0.0" }, { capabilities: { tools: {} } });
const fail = (error, message) => ({ ok: false, error, message });

function target(value, key, errorCode) {
  if (value === undefined) return {};
  const route = parseChatGptUrl(value);
  if (!route?.valid || !route[key]) throw Object.assign(new Error("Invalid ChatGPT target."), { code: errorCode });
  return key === "conversationId" && route.projectId ? { conversationId: route.conversationId, projectId: route.projectId } :
    { [key]: route[key] };
}

function conversationData(result, options) {
  if (result.ok === false) return result;
  const raw = result.mapping ? result : result.conversation?.mapping ? result.conversation : null;
  const conversation = raw ? { ...result, ...extractLinearMessages(raw, options) } : { ...result };
  if (raw) {
    delete conversation.mapping;
    delete conversation.conversation;
  }
  if (conversation.createTime != null) conversation.createTimeIso ??= formatIsoTime(conversation.createTime);
  if (conversation.updateTime != null) conversation.updateTimeIso ??= formatIsoTime(conversation.updateTime);
  return browser.sanitize(conversation);
}

function markdownFor(conversation) {
  const markdown = formatConversationMarkdown(conversation);
  if (conversation.hubRestartRequired && conversation.pageText) {
    return markdown + "\n> " + conversation.reloadInstruction + "\n\n" + conversation.pageText + "\n";
  }
  return markdown;
}

async function readConversation(args, options, exporting) {
  const { urlOrId, format, savePath, archiveDbPath, ...rest } = args;
  let path;
  if (savePath !== undefined) {
    try { path = await validateSafeWritePath(savePath); } catch {
      return fail("invalid_save_path", "Choose a permitted local Markdown export path.");
    }
  }
  const resolvedTarget = target(urlOrId, "conversationId", "invalid_conversation_id");
  const mode = rest.mode ?? "auto";
  let result;
  if (mode === "archive") {
    result = readArchiveConversation({
      conversationId: resolvedTarget.conversationId,
      roles: rest.roles,
      turnStart: rest.turnStart,
      turnEnd: rest.turnEnd,
      tailTurns: rest.tailTurns,
      maxChars: rest.maxChars ?? 120_000,
      dbPath: archiveDbPath,
    });
  } else {
    result = await browser.callChatGptRead({
      action: "read_conversation", mode, maxChars: 120_000, ...rest,
      ...resolvedTarget,
    }, options);
    const canArchiveFallback = mode === "auto" && resolvedTarget.conversationId &&
      result?.ok === false &&
      ["no_chatgpt_tab", "rate_limited", "chatgpt_tab_unavailable"].includes(result.error);
    if (canArchiveFallback) {
      const archived = readArchiveConversation({
        conversationId: resolvedTarget.conversationId,
        roles: rest.roles,
        turnStart: rest.turnStart,
        turnEnd: rest.turnEnd,
        tailTurns: rest.tailTurns,
        maxChars: rest.maxChars ?? 120_000,
        dbPath: archiveDbPath,
      });
      if (archived?.ok) {
        result = { ...archived, liveFallbackReason: result.error };
      }
    }
  }
  const conversation = conversationData(result, rest);
  if (conversation.ok === false || (!exporting && format !== "markdown")) return conversation;
  const markdown = markdownFor(conversation);
  if (path === undefined) return { ...conversation, markdown };
  try {
    return { ...conversation, markdown, ...await writeMarkdownFile(path, markdown) };
  } catch {
    return { ...conversation, markdown, ...fail("export_failed", "Could not write the Markdown file.") };
  }
}

async function batchRead(args, options) {
  const { urlsOrIds, projectId, format, saveDir, ...rest } = args;
  const listingFilters = rest.query !== undefined || rest.archived !== undefined;
  if ((urlsOrIds && (projectId !== undefined || rest.recentLimit !== undefined || listingFilters)) ||
      (projectId !== undefined && listingFilters)) {
    return fail("invalid_arguments", "Select explicit conversations, a project, or the recent listing.");
  }
  const targets = urlsOrIds?.map((value) => target(value, "conversationId", "invalid_conversation_id"));
  const project = target(projectId, "projectId", "invalid_project_id");
  const commonProjectId = targets?.[0]?.projectId;
  let directory;
  if (saveDir !== undefined) {
    try { directory = await validateSafeWritePath(saveDir); } catch {
      return fail("invalid_save_path", "Choose a permitted local directory for the batch export.");
    }
  }
  const selection = targets ? {
    conversationIds: [...new Set(targets.map(({ conversationId }) => conversationId))],
    ...(commonProjectId && targets.every(({ projectId }) => projectId === commonProjectId) ?
      { projectId: commonProjectId } : {}),
  } : { ...project, ...(projectId && rest.recentLimit !== undefined ? { limit: rest.recentLimit } : {}) };
  const result = await browser.callChatGptRead({
    action: "batch_read_conversations", tailTurns: 6, maxCharsPerConv: 15_000, concurrency: 1, ...rest, ...selection,
  }, options);
  const list = result.conversations ?? result.items;
  if (!Array.isArray(list)) return result;
  const conversations = list.map((item) => conversationData(item, {
    ...rest, tailTurns: rest.tailTurns ?? 6, maxChars: rest.maxCharsPerConv ?? 15_000,
  }));
  const stoppedReason = result.stoppedReason ?? result.stopError?.error;
  const authFailure = stoppedReason === "auth_or_challenge_required" ?
    { ...result.stopError, ok: false, error: stoppedReason } : {};
  const response = { ...result, ...authFailure, ...(stoppedReason ? { stoppedEarly: true } : {}), conversations: conversations.map((item) =>
    item.ok === false || format !== "markdown" ? item : { ...item, markdown: markdownFor(item) }) };
  if (Array.isArray(result.items)) response.items = response.conversations;
  if (directory !== undefined && (!authFailure.error || conversations.some((item) => item.ok))) {
    try {
      Object.assign(response, await writeBatchExport(directory, conversations));
    } catch {
      if (authFailure.error) response.exportError = "Could not write the batch export.";
      else Object.assign(response, fail("export_failed", "Could not write the batch export."));
    }
  }
  return response;
}

function mergeSearchItems(live, archive, limit) {
  const items = [];
  const seen = new Set();
  for (const [source, list] of [["live", live], ["archive", archive]]) {
    for (const item of list ?? []) {
      const id = item.conversationId ?? item.conversation_id ?? item.id ?? parseChatGptUrl(item.url)?.conversationId;
      const signature = typeof id === "string" ? id.toLowerCase() : null;
      if (signature && seen.has(signature)) continue;
      if (signature) seen.add(signature);
      items.push({ ...item, source: item.source ?? source });
      if (items.length === limit) return items;
    }
  }
  return items;
}

async function search(args, options) {
  const { scope = "both", limit = 20, maxScan = 50, archiveDbPath, includeArchived = false } = args;
  const query = args.query.trim();
  if (!query) return fail("invalid_arguments", "Search query must contain text.");
  const [live, archive] = await Promise.all([
    scope === "archive" ? null : browser.callChatGptRead({ action: "search_conversations", query, limit, maxScan, includeArchived }, options),
    scope === "live" ? null : Promise.resolve().then(() => searchArchive({ query, limit, dbPath: archiveDbPath }))
      .catch(() => ({ available: false, items: [], reason: "Archive search unavailable." })),
  ]);
  if (scope === "live") return live;
  const items = mergeSearchItems(live?.items ?? live?.matches, archive?.items, limit);
  const liveFailed = live?.ok === false;
  const archiveOnly = scope === "archive";
  const available = archive?.available === true;
  const ok = archiveOnly ? available : !liveFailed || (available && live.error !== "auth_or_challenge_required");
  return { ...(!ok && liveFailed ? live : {}), ok, scope, query, items, live, archive,
    ...(archiveOnly ? { available, dbPath: archive?.dbPath ?? null } : {}),
    ...(ok && liveFailed ? { partial: true } : {}),
    ...(!ok && !liveFailed ? { error: "archive_unavailable", message: "The offline archive is unavailable." } : {}) };
}

async function call(action, input) {
  const { backend, cdpUrl, tabId: pinnedTab, ...args } = input;
  const options = { backend, cdpUrl, tabId: pinnedTab };
  switch (action) {
    case "live_overview":
      return browser.getLiveOverview({ ...options, ...args });
    case "status": {
      const [status, archive] = await Promise.all([
        browser.getStatus(options),
        Promise.resolve().then(() => getArchiveStatus(args.archiveDbPath))
          .catch(() => ({ available: false, dbPath: null, reason: "Archive status unavailable." })),
      ]);
      return { ...status, archive };
    }
    case "list_conversations":
      return browser.callChatGptRead({ action, offset: 0, limit: 28, ...args }, options);
    case "list_projects":
      return browser.callChatGptRead({
        action, limit: 50, ...args, ...target(args.projectId, "projectId", "invalid_project_id"),
      }, options);
    case "read_conversation":
    case "export_conversation":
      return readConversation(args, options, action === "export_conversation");
    case "batch_read":
      return batchRead(args, options);
    case "search":
      return search(args, options);
    default:
      return fail("unknown_tool", "Unknown ChatGPT reader tool.");
  }
}

function toolResult(result) {
  const safe = browser.sanitize(result);
  const json = JSON.stringify(safe);
  return {
    ...(safe.ok === false ? { isError: true } : {}),
    content: [{ type: "text", text: json }],
    structuredContent: JSON.parse(json),
  };
}

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const validate = validators.get(params.name);
  if (!validate) return toolResult(fail("unknown_tool", "Unknown ChatGPT reader tool."));
  const input = params.arguments ?? {};
  if (!validate(input).valid) return toolResult(fail("invalid_arguments", "Arguments must match the tool input schema."));
  try {
    return toolResult(await call(params.name.slice("chatgpt_".length), input));
  } catch (error) {
    if (error?.code === "invalid_conversation_id" || error?.code === "invalid_project_id") {
      return toolResult(fail(error.code, "Use a valid ChatGPT URL or ID for the requested target."));
    }
    return toolResult(fail("reader_failed", "The ChatGPT reader could not complete the request."));
  }
});
server.onerror = () => {}; // Transport and validation errors can contain raw request data.

let shuttingDown = false;
const shutDown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  browser.close();
  void server.close().catch(() => {});
  process.stdin.pause();
};
for (const event of ["end", "close"]) process.stdin.once(event, shutDown);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, shutDown);
await server.connect(new StdioServerTransport());
