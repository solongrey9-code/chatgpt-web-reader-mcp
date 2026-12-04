import { lstatSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const origins = new Set(["https://chatgpt.com", "https://chat.openai.com"]);
const conversationIdPattern = /^[0-9a-f]{8,}(?:-[0-9a-f]+)*$/i;
const conversationSlugPattern = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-.+$/i;
const projectIdPattern = /^g-p-[a-z0-9_-]+$/i;
const projectSlugPattern = /^(g-p-[0-9a-f]{32})-.+$/i;
const blockedDirectories = new Set([".gemini", ".codex", ".ssh"]);
const systemDirectories = new Set(["windows", "program files", "program files (x86)"]);

const array = (value) => Array.isArray(value) ? value : [];
const string = (value) => typeof value === "string" ? value : "";
const timestamp = (value) => typeof value === "string" || Number.isFinite(value) ? value : null;

export function parseChatGptUrl(input) {
  const invalid = { conversationId: null, projectId: null, origin: null, valid: false };
  const value = string(input).trim();
  if (conversationIdPattern.test(value)) {
    return { ...invalid, conversationId: value.toLowerCase(), valid: true };
  }
  if (projectIdPattern.test(value)) {
    return { ...invalid, projectId: value.toLowerCase(), valid: true };
  }
  if (!/^https:\/\//i.test(value)) return invalid;

  let url;
  try {
    url = new URL(value);
    if (!origins.has(url.origin) || url.username || url.password) return invalid;
  } catch {
    return invalid;
  }

  const [, section, first, nestedSection, nestedId] = url.pathname.split("/");
  const isConversation = section === "c" || (section === "g" && nestedSection === "c");
  const id = section === "c" ? first : nestedId;
  const candidate = id?.match(conversationSlugPattern)?.[1] ?? id;
  if (isConversation && !conversationIdPattern.test(candidate ?? "")) return invalid;
  const project = section === "g" && projectIdPattern.test(first ?? "") ? first : null;
  return {
    conversationId: isConversation ? candidate.toLowerCase() : null,
    projectId: project ? (project.match(projectSlugPattern)?.[1] ?? project).toLowerCase() : null,
    origin: url.origin,
    valid: true,
  };
}

function citation(item) {
  const metadata = item.metadata ?? item;
  let url = null;
  try {
    const target = new URL(metadata.url ?? metadata.href ?? item.url);
    if (target.protocol === "http:" || target.protocol === "https:") {
      target.username = "";
      target.password = "";
      for (const key of [...target.searchParams.keys()]) {
        if (/^(?:.*token|authorization|cookie|cookies|set-cookie|auth|code|session|sig(?:nature)?|key|api[_-]?key|x-amz-.*|x-goog-.*)$/i.test(key)) {
          target.searchParams.delete(key);
        }
      }
      if (target.hash.includes("=")) target.hash = "";
      url = target.href;
    }
  } catch {
    // A citation can have a title without a public URL.
  }
  return {
    type: string(item.type ?? metadata.type) || null,
    title: string(metadata.title ?? metadata.attribution ?? item.title) || null,
    url,
    startIndex: timestamp(item.start_idx ?? metadata.start_idx),
    endIndex: timestamp(item.end_idx ?? metadata.end_idx),
  };
}

function attachmentName(attachment) {
  if (typeof attachment === "string") return attachment.trim();
  if (!attachment || typeof attachment !== "object") return "";
  return string(attachment.name ?? attachment.filename ?? attachment.title).trim() ||
    string(attachment.content_type ?? attachment.mime_type) || "Attachment";
}

export function extractLinearMessages(conversationJson, options = {}) {
  const conversation = conversationJson ?? {};
  const { mapping, current_node: currentNode } = conversation;
  const visited = new Set();
  const visible = [];

  for (let nodeId = currentNode; typeof nodeId === "string" && mapping &&
    Object.hasOwn(mapping, nodeId) && !visited.has(nodeId);) {
    visited.add(nodeId);
    const id = nodeId;
    const { message, parent } = mapping[id] ?? {};
    nodeId = parent;
    const role = message?.author?.role;
    const metadata = message?.metadata;
    if (!role || role === "system" || metadata?.is_visually_hidden_from_conversation ||
        metadata?.is_hidden || message.is_hidden || (message.recipient && message.recipient !== "all")) {
      continue;
    }

    const content = message.content;
    const parts = array(content?.parts);
    const text = parts.map((part) => typeof part === "string" ? part : string(part?.text))
      .filter(Boolean).join("\n") || string(content?.text) || string(content);
    const attachments = [
      ...array(metadata?.attachments),
      ...array(message.attachments),
      ...array(content?.attachments),
    ].map(attachmentName).filter(Boolean);
    for (const part of parts) {
      if (part?.asset_pointer) {
        attachments.push(attachmentName(part));
      }
    }
    if (!text.trim() && attachments.length === 0) continue;

    visible.push({
      id: string(message.id) || id,
      role,
      createTime: timestamp(message.create_time),
      model: string(metadata?.model_slug ?? metadata?.default_model_slug) || null,
      status: string(message.status) || null,
      endTurn: typeof message.end_turn === "boolean" ? message.end_turn : null,
      contentType: string(content?.content_type) || "text",
      text,
      citations: [...array(metadata?.citations), ...array(metadata?.content_references)]
        .filter((item) => item && typeof item === "object").map(citation),
      attachments: [...new Set(attachments)],
    });
  }

  visible.reverse();
  const last = visible.at(-1);
  const roles = options.roles ?? ["user", "assistant"];
  const turns = visible.filter(({ role }) => roles.includes(role))
    .map((message, turnIndex) => ({ ...message, turnIndex }));
  const selected = Number.isSafeInteger(options.tailTurns) && options.tailTurns > 0
    ? turns.slice(-options.tailTurns)
    : turns.slice(options.turnStart ?? 0, options.turnEnd ?? undefined);

  let remaining = Number.isSafeInteger(options.maxChars) && options.maxChars >= 0 ? options.maxChars : 120000;
  let truncated = false;
  const messages = [];
  for (const message of selected) {
    if (message.text.length > remaining) {
      truncated = true;
      const text = message.text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/u, "");
      if (text || message.attachments.length > 0) messages.push({ ...message, text });
      break;
    }
    messages.push(message);
    remaining -= message.text.length;
  }

  return {
    title: string(conversation.title) || "ChatGPT conversation",
    gizmoId: string(conversation.gizmo_id) || null,
    createTime: timestamp(conversation.create_time),
    updateTime: timestamp(conversation.update_time),
    isArchived: Boolean(conversation.is_archived),
    currentNode: string(currentNode) || null,
    lastMessageRole: last?.role ?? null,
    lastMessageStatus: last?.status ?? null,
    lastModel: visible.findLast(({ model }) => model !== null)?.model ?? null,
    totalTurns: turns.length,
    returnedTurns: messages.length,
    truncated,
    messages,
  };
}

export function formatIsoTime(ts) {
  let date;
  if (Number.isFinite(ts)) {
    date = new Date(ts > 1e12 ? ts : ts * 1000);
  } else if (typeof ts === "string") {
    const value = ts.trim();
    const calendarDate = value.match(/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}(?=T|$)/i)?.[0];
    if (!calendarDate) return null;
    const midnight = new Date(calendarDate + "T00:00:00.000Z");
    if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(calendarDate + "T")) {
      return null;
    }
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
    date = new Date(/T/i.test(value) && !hasZone ? value + "Z" : value);
  }
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function markdownLabel(value, fallback = "—") {
  return (String(value ?? "").replace(/\s+/g, " ").trim() || fallback)
    .replace(/[\\&<>\x60*#[\]]/g, "\\$&");
}

function cleanChatGptUrl(url, route = parseChatGptUrl(url)) {
  return route.valid && route.origin ? route.origin + new URL(url).pathname : null;
}

export function formatConversationMarkdown(conversation) {
  const route = parseChatGptUrl(conversation.url);
  const id = conversation.conversationId ?? conversation.id ?? route.conversationId;
  const project = conversation.projectId ?? conversation.gizmoId ?? route.projectId;
  const messages = array(conversation.messages);
  const url = cleanChatGptUrl(conversation.url, route) ??
    (id ? "https://chatgpt.com/c/" + encodeURIComponent(id) : null);

  const blocks = [
    "# " + markdownLabel(conversation.title, "ChatGPT conversation"),
    [
      "- Conversation ID: " + markdownLabel(id),
      "- URL: " + (url ? "<" + url + ">" : "—"),
      "- Project: " + markdownLabel(project),
      "- Updated: " + (formatIsoTime(conversation.updateTime) ?? "—"),
      "- Last Status: " + markdownLabel(conversation.lastMessageStatus),
      "- Turns: " + (conversation.returnedTurns ?? messages.length) + "/" +
        (conversation.totalTurns ?? messages.length),
      "- Truncated: " + (conversation.truncated ? "Yes" : "No"),
    ].join("\n"),
  ];

  if (conversation.extensionReloadRequired) {
    blocks.push("> Reload Local Browser Pilot for structured reads. The text below is from the open tab.");
    if (conversation.pageText) blocks.push(conversation.pageText);
  }

  for (const [index, message] of messages.entries()) {
    const role = string(message.role) || "message";
    const label = role[0].toUpperCase() + role.slice(1);
    const model = message.model ? " (" + markdownLabel(message.model) + ")" : "";
    const number = (message.turnIndex ?? message.index ?? index) + 1;
    const turn = ["## Turn " + number + " · " + markdownLabel(label) + model];

    const time = formatIsoTime(message.createTime);
    const status = message.status && message.status !== "finished_successfully"
      ? "[status: " + markdownLabel(message.status) + "]" : null;
    const details = [time, status].filter(Boolean).join(" · ");
    if (details) turn.push(details);
    if (message.text) turn.push(message.text);

    const attachments = array(message.attachments).map((item) =>
      "- Attachment: " + markdownLabel(attachmentName(item), "unnamed"));
    if (attachments.length) turn.push(attachments.join("\n"));
    const citations = array(message.citations).filter((item) => item?.title)
      .map((item) => "- Citation: " + markdownLabel(item.title));
    if (citations.length) turn.push(citations.join("\n"));
    blocks.push(turn.join("\n\n"));
  }
  return blocks.join("\n\n") + "\n";
}

export function sanitizeFileName(name, fallback = "untitled") {
  const clean = (value) => string(value).trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/gu, "")
    .trim().replace(/\s+/gu, "-").slice(0, 60)
    .replace(/[\uD800-\uDBFF]$/u, "").replace(/[. ]+$/u, "");

  const slug = clean(name) || clean(fallback) || "untitled";
  const stem = slug.split(".")[0].trimEnd();
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/iu.test(stem)) {
    return "_" + slug.slice(0, 59).replace(/[\uD800-\uDBFF]$/u, "").replace(/[. ]+$/u, "");
  }
  return slug;
}

function assertSafePath(resolved, pathStyle = path) {
  const windows = pathStyle === path.win32;
  const root = pathStyle.parse(resolved).root.toLowerCase();
  const segments = resolved.slice(root.length).split(pathStyle.sep)
    .map((segment) => windows ? segment.toLowerCase().replace(/[. ]+$/u, "") : segment.toLowerCase())
    .filter(Boolean);
  if (segments.length === 0) throw new Error("Cannot write to a filesystem root: " + resolved);
  if (windows && (/^\\\\[.?]\\/u.test(resolved) || segments.some((segment) => segment.includes(":")))) {
    throw new Error("Cannot write to a Windows device path or alternate data stream: " + resolved);
  }
  if (segments.some((segment) => blockedDirectories.has(segment)) ||
      (root === "c:\\" && systemDirectories.has(segments[0]))) {
    throw new Error("Cannot write inside a protected directory: " + resolved);
  }
}

export function validateSafeWritePath(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw new Error("A non-empty filesystem path is required.");
  }
  if (path !== path.win32 && /^[a-z]:[\\/]/i.test(targetPath)) {
    assertSafePath(path.win32.resolve(targetPath), path.win32);
  }
  const resolved = path.resolve(targetPath);
  assertSafePath(resolved);

  // Resolve the nearest existing ancestor so junctions and symlinks cannot redirect an export.
  const missing = [];
  for (let candidate = resolved;; candidate = path.dirname(candidate)) {
    let actual;
    try {
      actual = realpathSync.native(candidate);
    } catch (error) {
      if (error.code !== "ENOENT" || candidate === path.dirname(candidate)) throw error;
      if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("Cannot write through a dangling symbolic link: " + candidate);
      }
      missing.unshift(path.basename(candidate));
      continue;
    }
    assertSafePath(path.join(actual, ...missing));
    return resolved;
  }
}

export async function writeMarkdownFile(savePath, markdown) {
  const savedPath = validateSafeWritePath(savePath);
  await mkdir(path.dirname(savedPath), { recursive: true });
  await writeFile(savedPath, markdown, "utf8");
  return { savedPath, bytes: Buffer.byteLength(markdown, "utf8") };
}

export async function writeBatchExport(saveDir, conversations) {
  const resolvedDir = validateSafeWritePath(saveDir);
  await mkdir(resolvedDir, { recursive: true });
  const index = [];
  let filesWritten = 0;

  for (const [position, conversation] of conversations.entries()) {
    const conversationId = conversation.conversationId ?? conversation.id ??
      parseChatGptUrl(conversation.url).conversationId;
    const ok = conversation.ok === true || (conversation.ok == null && conversation.error == null);
    let file = null;
    if (ok) {
      const sequence = String(position + 1).padStart(3, "0");
      const shortId = sanitizeFileName(string(conversationId).slice(0, 8), "unknown");
      file = [sequence, shortId, sanitizeFileName(conversation.title)].join("_") + ".md";
      await writeMarkdownFile(path.join(resolvedDir, file), formatConversationMarkdown(conversation));
      filesWritten += 1;
    }
    index.push({
      conversationId,
      title: conversation.title ?? null,
      url: cleanChatGptUrl(conversation.url),
      updateTime: conversation.updateTime ?? null,
      lastMessageStatus: conversation.lastMessageStatus ?? null,
      totalTurns: conversation.totalTurns ?? null,
      returnedTurns: conversation.returnedTurns ?? null,
      file,
      ok,
      error: conversation.error ?? null,
    });
  }

  const indexPath = validateSafeWritePath(path.join(resolvedDir, "index.json"));
  await writeFile(indexPath, JSON.stringify(index, null, 2) + "\n", "utf8");
  return { saveDir: resolvedDir, filesWritten, indexPath };
}
