// Chromium copies this function into the tab. Keep all helpers inside it.
export async function chatgptReadOperation(params = {}) {
  const origin = location.origin;
  if (origin !== "https://chatgpt.com" && origin !== "https://chat.openai.com") {
    return { ok: false, error: "not_chatgpt_origin", origin };
  }

  const conversationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const projectPattern = /^g-p-[a-z0-9_-]+$/i;
  const credentialKey = /^(?:.*token|authorization|cookie|cookies|set-cookie|auth|code|session|sig(?:nature)?|key|api[_-]?key|x-amz-.*|x-goog-.*)$/i;
  const normalizeProjectId = (value) => value.replace(/^(g-p-[a-f0-9]{32})(?:-.*)?$/i, (_, id) => id.toLowerCase());
  function route(pathname) {
    const segments = pathname.split("/");
    const gizmo = segments[1] === "g" ? segments[2] : null;
    const id = gizmo && segments[3] === "c" ? segments[4] : segments[1] === "c" ? segments[2] : null;
    return {
      conversationId: conversationPattern.test(id) ? id.toLowerCase() : null,
      projectId: projectPattern.test(gizmo) ? normalizeProjectId(gizmo) : null,
    };
  }
  const current = route(location.pathname);
  const pageKind = current.conversationId ? "conversation" : current.projectId ? "project" :
    /^(?:\/|\/index\.html)$/.test(location.pathname) && !location.hash?.startsWith("#settings") ? "home" :
    /^\/codex(?:\/|$)/i.test(location.pathname) ? "codex" :
    /^\/settings(?:\/|$)/i.test(location.pathname) || location.hash?.startsWith("#settings") ? "settings" : "other";
  const authMessage = "请在浏览器中确认 ChatGPT 已登录并通过人机验证后重试";
  const rateMessage = "触发 ChatGPT 频率限制，请稍后重试或降低并发";
  const controller = new AbortController();
  const pause = (ms) => new Promise((resolve) => {
    if (controller.signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    controller.signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", done);
      resolve();
    }
  });
  let stopFailure;
  let session;
  let accessToken;
  let sessionLoggedIn = false;

  function stop(error, status, message, extra = {}) {
    stopFailure ??= { ok: false, error, status, ...extra, message };
    controller.abort();
    throw stopFailure;
  }

  async function getJson(path, token) {
    for (let attempt = 0; ; attempt++) {
      if (stopFailure) throw stopFailure;
      const response = await fetch(origin + path, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        ...(token ? { headers: { Authorization: "Bearer " + token } } : {}),
      });
      const { status } = response;
      if (status === 401 || status === 403 || response.headers.has("cf-mitigated") ||
          response.type === "opaqueredirect" || /\/auth\/login(?:[/?#]|$)/i.test(response.url) ||
          /\/auth\/login(?:[/?#]|$)/i.test(response.headers.get("location") ?? "")) {
        stop("auth_or_challenge_required", status, authMessage);
      }
      const contentType = response.headers.get("content-type") ?? "";
      let body = "";
      try {
        body = await response.text();
      } catch (error) {
        if (status !== 429) throw error;
      }
      const html = /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType) || /^\s*</.test(body);
      if (html && /cf-mitigated|just a moment|challenge-platform|challenge-form|\/auth\/login|turnstile|checking your browser|verify (?:that )?you are human/i.test(body)) {
        stop("auth_or_challenge_required", status, authMessage);
      }
      if (status === 429) {
        const header = response.headers.get("retry-after")?.trim() ?? "";
        const seconds = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(header) ? Number(header) : NaN;
        const retryAfterSeconds = Number.isFinite(seconds) ? seconds : null;
        if (attempt === 0 && retryAfterSeconds !== null && retryAfterSeconds <= 5) {
          await pause(retryAfterSeconds * 1000);
          continue;
        }
        stop("rate_limited", status, rateMessage, { retryAfterSeconds });
      }
      if (!response.ok) throw { ok: false, error: "api_request_failed", status };
      if (html || !/\b(?:application\/(?:[\w.\-]+\+)?json)\b/i.test(contentType)) {
        throw { ok: false, error: "unexpected_api_response", status };
      }
      return JSON.parse(body);
    }
  }

  async function getAccessToken() {
    session ??= (async () => {
      try {
        const data = await getJson("/api/auth/session");
        accessToken = typeof data?.accessToken === "string" && data.accessToken ? data.accessToken : undefined;
        sessionLoggedIn = Boolean(accessToken || data?.user);
      } catch {
        if (stopFailure) throw stopFailure;
        // The same-origin API can still authenticate with browser cookies.
      }
      return accessToken;
    })();
    return session;
  }

  async function apiGet(path) {
    return getJson(path, await getAccessToken());
  }

  function publicText(value) {
    if (accessToken) {
      value = value.replaceAll(accessToken, "[redacted]").replaceAll(encodeURIComponent(accessToken), "[redacted]");
    }
    return value
      .replace(/\bBearer\s+[a-z0-9._~+\/=-]+/gi, "Bearer [redacted]")
      .replace(/\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/gi, "[redacted]")
      .replace(/(\b(?:set-cookie|cookies?|authorization)\s*["']?\s*[:=]\s*)[^\r\n]+/gi, "$1[redacted]")
      .replace(/(\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token)\s*["']?\s*[:=]\s*["']?)[^\s"'&,;<>]+/gi, "$1[redacted]");
  }
  function publicUrl(value) {
    try {
      const url = new URL(value, origin);
      if (url.protocol !== "https:" && url.protocol !== "http:") return null;
      url.username = "";
      url.password = "";
      for (const key of [...url.searchParams.keys()]) {
        if (credentialKey.test(key)) url.searchParams.delete(key);
      }
      if (credentialKey.test(url.hash.slice(1).split("=")[0]) || url.hash.includes("=")) url.hash = "";
      return publicText(url.href);
    } catch {
      return null;
    }
  }

  function publicData(value) {
    if (typeof value === "string") return publicText(value);
    if (Array.isArray(value)) return value.map(publicData);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !credentialKey.test(key)).map(([key, item]) => [publicText(key), publicData(item)]));
  }

  const array = (value) => Array.isArray(value) ? value : [];
  const identifier = (value, pattern) => typeof value === "string" && pattern.test(value) ? value : null;
  const integer = (value, fallback, min = 0) => Number.isSafeInteger(value) ? Math.max(min, value) : fallback;
  const bounded = (value, fallback, min, max) => Math.min(max, integer(value, fallback, min));
  const clip = (value, length) => value.slice(0, length).replace(/[\uD800-\uDBFF]$/u, "");
  const text = (value) => typeof value === "string" ? value : "";
  const timestamp = (value) => typeof value === "string" || Number.isFinite(value) ? value : null;
  const elementText = (element) => (element.innerText ?? element.textContent ?? "").trim();
  const conversationUrl = (id, projectId) => origin + (projectId ? "/g/" + encodeURIComponent(projectId) : "") +
    "/c/" + encodeURIComponent(id);
  const projectUrl = (id) => origin + "/g/" + encodeURIComponent(id) + "/project";

  function listData(data, keys) {
    for (const group of [data, data?.data]) {
      if (Array.isArray(group)) return group;
      for (const key of keys) if (Array.isArray(group?.[key])) return group[key];
    }
    throw { ok: false, error: "unexpected_api_response" };
  }

  const nextCursor = (data) => {
    const cursor = data?.next_cursor ?? data?.nextCursor ?? data?.cursor ??
      data?.data?.next_cursor ?? data?.data?.nextCursor ?? data?.data?.cursor;
    return typeof cursor === "string" || Number.isFinite(cursor) ? cursor : null;
  };

  function conversationItem(entry, projectId, archived = false) {
    const item = entry?.conversation ?? entry;
    const id = identifier(item?.conversation_id ?? item?.id, conversationPattern);
    if (!id) return null;
    const gizmoId = identifier(item.gizmo_id ?? item.project_id ?? projectId, /^[a-z0-9_-]+$/i);
    return {
      id: id.toLowerCase(), title: text(item.title), createTime: timestamp(item.create_time ?? item.createTime),
      updateTime: timestamp(item.update_time ?? item.updateTime), url: conversationUrl(id.toLowerCase(), gizmoId), gizmoId,
      isArchived: Boolean(item.is_archived ?? item.isArchived ?? archived),
    };
  }

  function* links(root, selector) {
    for (const link of root.querySelectorAll(selector)) {
      try {
        const url = new URL(link.getAttribute("href"), origin);
        if (url.origin === origin) yield { link, ...route(url.pathname) };
      } catch {
        // Ignore a malformed or non-site link.
      }
    }
  }

  function domConversations(projectId, archived = false) {
    const sidebar = document.querySelector("#stage-slideover-sidebar, [data-testid='history-sidebar'], nav, aside");
    const main = projectId && projectId === current.projectId && !current.conversationId ? document.querySelector("main") : null;
    const roots = projectId ? [main, sidebar].filter(Boolean) : [sidebar ?? document];
    const result = new Map();
    for (const root of roots) {
      for (const { link, conversationId: id, projectId: linkProject } of links(root, 'a[href*="/c/"]')) {
        if (!id || result.has(id)) continue;
        if (projectId && linkProject !== projectId && (linkProject || root !== main)) continue;
        const isArchived = Boolean(link.closest('[data-is-archived="true"], [data-archived="true"]'));
        if (isArchived !== archived) continue;
        const gizmoId = linkProject ?? projectId ?? null;
        result.set(id, {
          id, title: elementText(link) || link.getAttribute("aria-label") || "", createTime: null, updateTime: null,
          url: conversationUrl(id, gizmoId), gizmoId, isArchived,
        });
      }
    }
    return [...result.values()];
  }

  async function listConversations({ offset: start, limit: count, query, archived: includeArchived, maxPages }) {
    const offset = integer(start, 0);
    const limit = bounded(count, 50, 1, 500);
    const archived = Boolean(includeArchived);
    const needle = text(query).trim().toLowerCase();
    const pageSize = Math.min(100, Math.max(28, needle ? 100 : limit));
    const pages = bounded(maxPages, needle ? 5 : Math.ceil(limit / 100), 1, 10);
    try {
      const seen = new Set();
      const matched = [];
      let scannedCount = 0;
      let total = null;
      let hasMore = false;
      for (let page = 0; page < pages; page++) {
        if (page) await pause(200);
        const curOffset = offset + scannedCount;
        const data = await apiGet("/backend-api/conversations?offset=" + curOffset + "&limit=" + pageSize +
          "&order=updated" + (archived ? "&is_archived=true" : ""));
        const entries = listData(data, ["items", "conversations"]);
        scannedCount += entries.length;
        const reportedTotal = data?.total ?? data?.data?.total;
        if (Number.isFinite(reportedTotal)) total = reportedTotal;
        for (const entry of entries) {
          const item = conversationItem(entry, null, archived);
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          if (item.title.toLowerCase().includes(needle)) matched.push(item);
        }
        hasMore = entries.length > 0 && (data?.has_more ?? data?.hasMore ?? data?.data?.has_more ??
          (total === null ? entries.length >= pageSize : offset + scannedCount < total));
        if (!hasMore || matched.length >= limit) break;
      }
      return { ok: true, source: "api", items: matched.slice(0, limit), total: total ?? scannedCount,
        scannedCount, offset, limit, archived, hasMore: Boolean(hasMore || matched.length > limit) };
    } catch {
      if (stopFailure) throw stopFailure;
      const scanned = domConversations(null, archived);
      const items = scanned.filter((item) => item.title.toLowerCase().includes(needle));
      return { ok: true, source: "dom", items: items.slice(offset, offset + limit), total: items.length,
        scannedCount: scanned.length, offset, limit, archived, hasMore: offset + limit < items.length };
    }
  }

  function projectItem(entry) {
    const outer = entry?.gizmo ?? entry?.project ?? entry;
    const gizmo = outer?.gizmo ?? outer;
    const id = identifier(gizmo?.id ?? gizmo?.gizmo_id ?? outer?.id ?? entry?.id, projectPattern);
    if (!id) return null;
    const convSource = entry?.conversations?.items ?? entry?.items ?? entry?.conversations ??
      outer?.conversations?.items ?? gizmo?.items ?? gizmo?.conversations;
    const items = array(convSource).map((item) => conversationItem(item, id)).filter(Boolean);
    const title = text(
      gizmo?.display?.name ?? outer?.display?.name ?? gizmo?.title ?? gizmo?.name ??
      outer?.title ?? outer?.name ?? entry?.title
    );
    const count = timestamp(
      entry?.conversations_count ?? entry?.conversation_count ??
      entry?.conversations?.total ?? gizmo?.conversations_count
    ) ?? (items.length || null);
    return { id, title, url: projectUrl(id), conversationsCount: count, items };
  }

  async function listProjects({ projectId: suppliedId, cursor, limit: count, fetchAllPages }) {
    const limit = bounded(count, 50, 1, 200);
    if (suppliedId != null && !identifier(suppliedId, projectPattern)) return { ok: false, error: "invalid_project_id" };
    const projectId = suppliedId == null ? null : normalizeProjectId(suppliedId);
    try {
      const path = projectId ? "/backend-api/gizmos/" + encodeURIComponent(projectId) + "/conversations" :
        "/backend-api/gizmos/snorlax/sidebar";
      const keys = projectId ? ["items", "conversations"] : ["items", "projects", "gizmos"];
      const items = new Map();
      const seenCursors = new Set();
      const pages = projectId ? (fetchAllPages === false ? 1 : 25) : fetchAllPages ? 15 : 1;
      let next = cursor;
      for (let page = 0; page < pages; page++) {
        if (page) await pause(200);
        const search = new URLSearchParams();
        if (projectId) {
          search.set("cursor", next != null && next !== "" ? String(next) : "0");
          if (next != null && next !== "") seenCursors.add(String(next));
        } else {
          search.set("conversations_per_gizmo", "5");
          search.set("owned_only", "true");
          if (next != null && next !== "") {
            search.set("cursor", String(next));
            seenCursors.add(String(next));
          }
        }
        const data = await apiGet(path + "?" + search);
        const entries = listData(data, keys);
        const pageItems = entries.map(projectId ? (item) => conversationItem(item, projectId) : projectItem).filter(Boolean);
        for (const item of pageItems) {
          if (!items.has(item.id)) items.set(item.id, item);
          if (items.size >= limit) break;
        }
        next = nextCursor(data);
        if (next === "" || seenCursors.has(String(next))) next = null;
        if (next === null || items.size >= limit || entries.length === 0) break;
      }
      return { ok: true, source: "api", ...(projectId ? { projectId } : {}), items: [...items.values()], cursor: next };
    } catch (error) {
      if (stopFailure) throw stopFailure;
      const fallbackReason = error?.error
        ? (Number.isInteger(error.status) ? error.error + ":" + error.status : error.error)
        : "api_failed";
      if (projectId) {
        return { ok: true, source: "dom", fallbackReason, projectId, items: domConversations(projectId).slice(0, limit), cursor: null };
      }
      const projects = new Map();
      const conversations = domConversations();
      for (const { link, projectId: id, conversationId } of links(document, 'a[href*="/g/g-p-"]')) {
        if (id && !projects.has(id) && !conversationId) {
          projects.set(id, { id, title: elementText(link) || link.getAttribute("aria-label") || "",
            url: projectUrl(id), conversationsCount: null, items: conversations.filter((item) => item.gizmoId === id) });
        }
      }
      return { ok: true, source: "dom", fallbackReason, items: [...projects.values()].slice(0, limit), cursor: null };
    }
  }

  async function searchConversations(options) {
    const query = text(options.query).trim();
    if (!query) return { ok: false, error: "missing_query" };
    const limit = bounded(options.limit, 25, 1, 100);
    const maxScan = bounded(options.maxScan, 200, 20, 500);
    const matched = new Map();
    let apiSearchUsed = false;
    let scannedCount = 0;
    const add = (item) => {
      if (!matched.has(item.id) && (options.includeArchived || !item.isArchived)) matched.set(item.id, item);
    };

    try {
      const data = await apiGet("/backend-api/conversations/search?query=" + encodeURIComponent(query));
      for (const entry of listData(data, ["items", "results", "matches", "conversations"])) {
        const item = conversationItem(entry);
        if (!item) continue;
        const payload = entry?.payload;
        const snippet = text(entry?.snippet) || text(payload) || text(payload?.snippet) || text(payload?.text) ||
          text(payload?.message?.text ?? payload?.message) || text(entry?.message?.text ?? entry?.message) ||
          text(entry?.conversation?.snippet);
        const existing = matched.get(item.id);
        if (snippet && existing && !existing.snippet) existing.snippet = snippet;
        add({ ...item, snippet: snippet || null });
      }
      apiSearchUsed = true;
    } catch {
      if (stopFailure) throw stopFailure;
    }

    if (matched.size < limit) {
      const scan = await listConversations({ offset: 0, limit: maxScan, archived: false, query,
        maxPages: Math.min(10, Math.ceil(maxScan / 100)) });
      scannedCount += scan.scannedCount;
      scan.items.forEach(add);
      if (options.includeArchived) {
        const archived = await listConversations({ offset: 0, limit: maxScan, archived: true, query, maxPages: 3 });
        scannedCount += archived.scannedCount;
        archived.items.forEach(add);
      }
      try {
        const projects = await listProjects({});
        const needle = query.toLowerCase();
        for (const project of projects.items) {
          const titleMatches = project.title.toLowerCase().includes(needle);
          for (const item of project.items) {
            if (titleMatches || item.title.toLowerCase().includes(needle)) add(item);
          }
        }
      } catch {
        if (stopFailure) throw stopFailure;
      }
    }
    return { ok: true, source: apiSearchUsed ? "api_search" : "api_scan", query, apiSearchUsed, scannedCount,
      items: [...matched.values()].slice(0, limit) };
  }

  function cite(item) {
    const metadata = item?.metadata ?? item;
    const href = text(metadata?.url ?? metadata?.href ?? item?.url);
    return {
      type: text(item?.type ?? metadata?.type) || null,
      title: text(metadata?.title ?? metadata?.attribution ?? item?.title) || null,
      url: href ? publicUrl(href) : null,
      startIndex: timestamp(item?.start_idx ?? metadata?.start_idx),
      endIndex: timestamp(item?.end_idx ?? metadata?.end_idx),
    };
  }

  function thoughtSummary(thought) {
    const summary = thought?.summary;
    return text(summary) || text(summary?.text) ||
      array(summary).map((part) => text(part) || text(part?.text)).filter(Boolean).join("\n");
  }

  function extractMessages(data) {
    if (!data?.mapping || typeof data.current_node !== "string" || !Object.hasOwn(data.mapping, data.current_node)) {
      throw { ok: false, error: "unexpected_api_response" };
    }
    const chain = [];
    const seen = new Set();
    for (let id = data.current_node; typeof id === "string" && !seen.has(id) && Object.hasOwn(data.mapping, id);) {
      seen.add(id);
      const node = data.mapping[id];
      const message = node?.message;
      const role = text(message?.author?.role);
      const metadata = message?.metadata;
      if (role && role !== "system" && !metadata?.is_visually_hidden_from_conversation &&
          !metadata?.is_hidden && !message.is_hidden && (!message.recipient || message.recipient === "all")) {
        const content = message.content;
        const parts = array(content?.parts).map((part) => typeof part === "string" ? part : text(part?.text)).filter(Boolean);
        const thoughts = content?.content_type === "thoughts" ?
          (Array.isArray(content.thoughts) ? content.thoughts : [content.thoughts]) : [];
        const summary = thoughts.map(thoughtSummary).filter(Boolean).join("\n");
        const messageText = publicText(summary || parts.join("\n") || text(content?.text));
        const attachments = array(metadata?.attachments).map((attachment) =>
          typeof attachment === "string" ? attachment : text(attachment?.name ?? attachment?.filename)).filter(Boolean);
        chain.push({ id: text(message.id) || id, role, createTime: timestamp(message.create_time),
          model: text(metadata?.model_slug ?? metadata?.default_model_slug) || null,
          status: text(message.status) || null,
          endTurn: typeof message.end_turn === "boolean" ? message.end_turn : null,
          contentType: text(content?.content_type) || "text", text: messageText,
          citations: [...array(metadata?.citations), ...array(metadata?.content_references)]
            .filter((item) => item && typeof item === "object").map(cite), attachments });
      }
      id = node?.parent;
    }
    return chain.reverse();
  }

  const authorSelector = "[data-message-author-role]";
  const turnSelector = 'article[data-testid^="conversation-turn-"]';
  function isVisible(element) {
    return !element.closest('[hidden], [aria-hidden="true"], [inert]') &&
      (typeof element.checkVisibility !== "function" || element.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
  }

  function domMessages() {
    const region = document.querySelector("main") ?? document;
    const messages = [];
    for (const node of region.querySelectorAll(turnSelector + ", " + authorSelector)) {
      if (!isVisible(node) || node.parentElement?.closest(authorSelector) ||
          (!node.matches(authorSelector) && node.querySelector(authorSelector))) continue;
      const role = node.getAttribute("data-message-author-role") ?? node.getAttribute("data-turn") ??
        node.getAttribute("data-author-role");
      if (!role || role === "system") continue;
      const content = node.querySelector(".markdown, [data-message-content], .whitespace-pre-wrap") ?? node;
      const endTurn = node.getAttribute("data-end-turn");
      messages.push({ id: node.getAttribute("data-message-id") ?? node.getAttribute("data-testid"),
        role, createTime: null, model: node.getAttribute("data-message-model-slug"),
        status: node.getAttribute("data-message-status") ?? node.getAttribute("data-status"),
        endTurn: endTurn === "true" ? true : endTurn === "false" ? false : null, contentType: "text",
        text: publicText(elementText(content)), citations: [], attachments: [] });
    }
    return messages;
  }

  function selectTurns(messages, options) {
    const roles = array(options.roles ?? ["user", "assistant"]);
    const selected = messages.filter(({ role }) => roles.includes(role));
    const tail = Number.isSafeInteger(options.tailTurns) && options.tailTurns > 0;
    const turnStart = tail ? Math.max(0, selected.length - options.tailTurns) : integer(options.turnStart, 0);
    const turnEnd = tail || options.turnEnd == null ? undefined : integer(options.turnEnd, selected.length);
    const turns = selected.slice(turnStart, turnEnd);
    let remaining = integer(options.maxChars, 120_000);
    let truncated = false;
    const result = [];
    for (const [index, message] of turns.entries()) {
      if (remaining === 0 && message.text.length) {
        truncated = true;
        break;
      }
      const clipped = clip(message.text, remaining);
      truncated = clipped.length < message.text.length;
      const turnIndex = turnStart + index;
      result.push({ index: turnIndex, turnIndex, ...message, text: clipped });
      remaining -= clipped.length;
      if (truncated) break;
    }
    const latest = messages.at(-1);
    return { lastMessageRole: latest?.role ?? null, lastMessageStatus: latest?.status ?? null,
      lastModel: latest?.model ?? null, totalTurns: selected.length, returnedTurns: result.length, truncated, messages: result };
  }

  async function readConversation(options) {
    const suppliedId = options.conversationId ?? current.conversationId;
    if (!suppliedId) return { ok: false, error: "missing_conversation_id" };
    if (!identifier(suppliedId, conversationPattern)) return { ok: false, error: "invalid_conversation_id" };
    const conversationId = suppliedId.toLowerCase();
    const mode = options.mode ?? "auto";
    if (mode !== "dom") {
      try {
        const data = await apiGet("/backend-api/conversation/" + encodeURIComponent(conversationId));
        const gizmoId = identifier(data?.gizmo_id ?? options.projectId, /^[a-z0-9_-]+$/i);
        return { ok: true, source: "api", conversationId, title: text(data?.title), gizmoId,
          url: conversationUrl(conversationId, gizmoId), createTime: timestamp(data?.create_time),
          updateTime: timestamp(data?.update_time), isArchived: Boolean(data?.is_archived), currentNode: data?.current_node,
          ...selectTurns(extractMessages(data), options) };
      } catch (error) {
        if (stopFailure) throw stopFailure;
        if (mode === "api" || current.conversationId !== conversationId) throw error;
      }
    }
    if (current.conversationId !== conversationId) return { ok: false, error: "target_conversation_not_open" };
    return { ok: true, source: "dom", conversationId, title: document.title, gizmoId: current.projectId,
      url: conversationUrl(conversationId, current.projectId), createTime: null, updateTime: null, isArchived: false, currentNode: null,
      ...selectTurns(domMessages(), options) };
  }

  function safeFailure(error) {
    if (stopFailure) return stopFailure;
    if (["api_request_failed", "unexpected_api_response"].includes(error?.error)) {
      return { ok: false, error: error.error, ...(Number.isInteger(error.status) ? { status: error.status } : {}) };
    }
    return { ok: false, error: "chatgpt_read_failed" };
  }

  async function readChunks(items, concurrency, options, delayMs = 0) {
    const results = [];
    for (let start = 0; start < items.length && !stopFailure; start += concurrency) {
      if (start && delayMs) await pause(delayMs);
      const chunk = await Promise.all(items.slice(start, start + concurrency).map(async (item) => {
        const { id: conversationId, title, url, gizmoId: projectId } = item;
        let result;
        try {
          result = await readConversation({ ...options, conversationId, projectId });
        } catch (error) {
          result = safeFailure(error);
        }
        return result.ok ? result : { ...result, conversationId, title, url };
      }));
      results.push(...chunk);
    }
    return results;
  }

  async function batchReadConversations(options) {
    const { conversationIds, projectId, query = "", archived = false, roles, tailTurns = 6,
      maxCharsPerConv = 15_000, recentLimit } = options;
    const concurrency = bounded(options.concurrency, 1, 1, 5);
    const delayMs = bounded(options.delayMs, concurrency === 1 ? 250 : 350, 0, 5000);
    const limit = bounded(options.limit, 20, 1, 60);
    let targets;
    if (Array.isArray(conversationIds) && conversationIds.length) {
      const ids = new Set();
      const gizmoId = identifier(projectId, projectPattern) ? normalizeProjectId(projectId) : null;
      for (const value of conversationIds) {
        const id = identifier(value, conversationPattern);
        if (id) ids.add(id.toLowerCase());
        if (ids.size === 60) break;
      }
      targets = [...ids].map((id) => ({ id, gizmoId, title: "", url: conversationUrl(id, gizmoId) }));
    } else if (projectId != null) {
      const listed = await listProjects({ projectId, limit, fetchAllPages: true });
      if (!listed.ok) return listed;
      targets = listed.items;
    } else {
      const listed = await listConversations({ offset: 0, limit: bounded(recentLimit, limit, 1, 60), archived, query });
      targets = listed.items;
    }
    const conversations = await readChunks(targets, concurrency, { roles, tailTurns, maxChars: maxCharsPerConv }, delayMs);
    const returnedCount = conversations.filter((conversation) => conversation.ok).length;
    return { ok: true, totalRequested: targets.length, returnedCount, failedCount: conversations.length - returnedCount,
      stoppedReason: stopFailure?.error ?? null, ...(stopFailure ? { stopError: stopFailure } : {}), conversations };
  }

  async function recentActivityPulse(options) {
    const limit = bounded(options.recentLimit, 15, 1, 50);
    const inspectCount = bounded(options.inspectRecentCount, 5, 0, 15);
    const concurrency = bounded(options.concurrency, 3, 1, 3);
    const listed = await listConversations({ offset: 0, limit, archived: false });
    const inspected = await readChunks(listed.items.slice(0, inspectCount), concurrency,
      { mode: "api", roles: ["user", "assistant"], tailTurns: 2, maxChars: 2000 });
    let inspectedCount = 0;
    let inProgressCount = 0;
    const items = listed.items.map((item, index) => {
      const result = inspected[index];
      if (!result?.ok) return item;
      inspectedCount++;
      const { lastMessageRole, lastMessageStatus, lastModel, totalTurns, messages } = result;
      if (/^(?:in[_ -]?progress|queued|pending|running|processing|streaming|generating)$/i.test(lastMessageStatus ?? "")) {
        inProgressCount++;
      }
      return { ...item, lastMessageRole, lastMessageStatus, lastModel, totalTurns,
        lastSnippet: clip(messages.at(-1)?.text ?? "", 350), inspected: true };
    });
    return { ok: true, source: listed.source, total: listed.total, inspectedCount, inProgressCount,
      stoppedReason: stopFailure?.error ?? null, items };
  }

  function authDom() {
    return /\/(?:auth\/login|cdn-cgi\/challenge-platform)(?:\/|$)/i.test(location.pathname) ||
      /^(?:just a moment|checking your browser|verify (?:that )?you are human)(?:\.{1,3}|…)?$/i.test(document.title.trim()) ||
      [...document.querySelectorAll('#challenge-form, #cf-challenge-running, #cf-please-wait, #cf-turnstile, ' +
        '.cf-turnstile, iframe[src*="challenges.cloudflare.com"], [data-testid="login-page"], ' +
        'form[action*="/auth/login"], form[action*="/u/login"]')].some(isVisible);
  }

  function banner(root, selector, maxChars, matches, shortOnly = false) {
    for (const element of root.querySelectorAll(selector)) {
      if (!isVisible(element) || (shortOnly && element.closest(".markdown, [data-message-content]"))) continue;
      const label = elementText(element).replace(/\s+/g, " ");
      if (label && (!shortOnly || label.length <= maxChars) && (!matches || matches.test(label))) {
        return clip(publicText(label), maxChars);
      }
    }
    return null;
  }

  async function inspectLive() {
    if (params.checkSession === true) await getAccessToken();
    const isStreaming = Boolean(document.querySelector(
      '[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], .result-streaming'));
    const main = document.querySelector("main") ?? document;
    const recentAuthor = [...main.querySelectorAll('[data-message-author-role="assistant"]')].filter(isVisible).at(-1);
    const recentTurn = recentAuthor?.closest(turnSelector) ?? recentAuthor ??
      [...main.querySelectorAll(turnSelector + '[data-turn="assistant"]')].filter(isVisible).at(-1);
    const statusRegion = recentTurn ?? main;
    const thinking = /^(?:thinking|thought for|reasoning|deep research|正在思考|深度研究|思考中)/i;
    const tools = /^(?:searching|browsing|analyzing|reading|running|正在搜索|正在分析|正在检索)/i;
    const statusSelector = '[role="status"], [aria-live], [data-testid*="status" i], [data-testid*="tool" i], ' +
      '[data-testid*="search" i]';
    const thinkingSelector = '[data-testid*="thinking" i], [data-testid*="reasoning" i], [data-testid*="deep-research" i]';
    const thinkingBanner = banner(statusRegion, thinkingSelector, 200) ?? banner(document, thinkingSelector, 200) ??
      banner(statusRegion, statusSelector + ", p, span, div, button", 200, thinking, true);
    const toolBanner = banner(statusRegion, statusSelector, 200, tools) ??
      (statusRegion === main ? null : banner(main, statusSelector, 200, tools));
    const errors = /something went wrong|network error|you['’]ve reached|\blimit\b|发生错误|出错了|请重试/i;
    const errorBanner = banner(document, '[role="alert"], [data-testid*="error" i], .text-token-text-error', 300) ??
      banner(document, statusSelector + ', [data-testid*="banner" i], [data-testid*="toast" i], [data-testid*="limit" i], ' +
        '[class*="banner" i], [class*="toast" i], [class*="alert" i]', 300, errors);
    const composer = document.querySelector('#prompt-textarea, form [contenteditable="true"], form textarea');
    const draft = composer ? (typeof composer.value === "string" ? composer.value.trim() : elementText(composer)) : "";
    const messages = domMessages().filter(({ role }) => role === "user" || role === "assistant");
    const count = bounded(params.tailTurns, 2, 0, 6);
    const previewChars = integer(params.previewChars, 350);
    const tailTurns = messages.slice(Math.max(0, messages.length - count)).map(({ role, model, text: content }) =>
      ({ role, model, preview: clip(content.trim(), previewChars) }));
    let state = "idle";
    if (errorBanner) state = /rate limit|too many requests|reached.*limit|配额|上限/i.test(errorBanner) ? "rate_limited" : "error";
    else if (isStreaming) state = thinkingBanner ? "thinking" : toolBanner ? "tool_running" : "generating";
    else if (pageKind === "home" && !messages.length) state = "empty_new_chat";
    else if (pageKind !== "conversation") state = "non_chat_page";
    return { ok: true, source: "dom", url: publicUrl(location.href), title: document.title, origin,
      conversationId: current.conversationId, projectId: current.projectId, pageKind, state, isStreaming, thinkingBanner,
      toolBanner, errorBanner, hasDraft: draft.length > 0, draftLength: draft.length, draftPreview: clip(publicText(draft), 400),
      renderedTurnCount: messages.length, tailTurns };
  }

  async function run() {
    if (authDom()) stop("auth_or_challenge_required", null, authMessage);
    switch (params.action) {
      case "status":
        if (params.checkSession !== false) await getAccessToken();
        return { ok: true, url: publicUrl(location.href), title: document.title, origin,
          currentConversationId: current.conversationId, currentProjectId: current.projectId, pageKind,
          loggedInHint: sessionLoggedIn || Boolean(document.querySelector(
            '[data-testid="profile-button"], [data-testid="user-menu-button"], [data-testid="accounts-profile-button"]')) };
      case "inspect_live": return inspectLive();
      case "list_conversations": return listConversations(params);
      case "search_conversations": return searchConversations(params);
      case "list_projects": return listProjects(params);
      case "read_conversation": return readConversation(params);
      case "batch_read_conversations": return batchReadConversations(params);
      case "recent_activity_pulse": return recentActivityPulse(params);
      case "read_project_conversations": {
        if (!identifier(params.projectId, projectPattern)) return { ok: false, error: "invalid_project_id" };
        const result = await batchReadConversations({ limit: 10, tailTurns: null, maxCharsPerConv: 30_000, ...params });
        return result.ok ? { ...result, projectId: normalizeProjectId(params.projectId), totalListed: result.totalRequested } : result;
      }
      default: return { ok: false, error: "unknown_chatgpt_read_action" };
    }
  }

  try {
    return publicData(await run());
  } catch (error) {
    return publicData(safeFailure(error));
  }
}
