import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import { parseChatGptUrl } from "./formatter.mjs";

const pilotDefault = fileURLToPath(new URL("../../local-browser-pilot/", import.meta.url));
const cdpDefault = "http://127.0.0.1:9222";
const chatGptUrl = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//i;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const staleHub = "local-browser-pilot 后台桥接进程版本较旧，请重启/重载 local-browser-pilot MCP 插件，并在 edge://extensions 刷新 Local Browser Pilot 扩展后启用高速接口";
const staleExtension = "请在 edge://extensions 找到 Local Browser Pilot 点一次刷新按钮以启用高速接口";
const staleBrowser = "请在 edge://extensions 刷新 Local Browser Pilot 扩展；若刷新后仍提示旧版本，请重载/重启 local-browser-pilot MCP 插件以启用高速接口";
const authMessage = "请在浏览器中确认 ChatGPT 已登录并通过人机验证后重试";
const secretKey = /^(?:.*token|(?:proxy[-_]?)?authorization|auth|cookies?|set[-_]?cookie|credentials|session|password|api[-_]?key|secret)$/i;
const discoveryTimeout = 2500;
const sleepFailure = "tab_discarded_or_sleeping";
const unreachableTabErrors = new Set([sleepFailure, "tab_probe_timeout", "reader_transport_failed"]);

const failure = (error, message, extra) => ({ ok: false, error, message, ...extra });
const timeoutError = () => Object.assign(new Error("ChatGPT tab probe timed out."), { code: "TAB_TIMEOUT" });
const timeouts = /timed?\s*out|timeout/i;
const sleepingErrors = /tab_discarded_or_sleeping|(?:tab|target).*(?:discarded|closed|unreachable)|no tab with id|no target with given id|execution context was destroyed/i;
const safeUrl = (value) => {
  try {
    const { origin, pathname } = new URL(value);
    return origin + pathname;
  } catch {
    return "";
  }
};

function withTimeout(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), ms); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function cdpOrigin(input) {
  let url;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== "http:" || !loopback.has(url.hostname) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) return null;
  return url;
}

async function discoveryJson(root, path, signal) {
  const response = await fetch(new URL(path, root), { redirect: "error", signal });
  if (!response.ok) throw new Error("CDP discovery failed.");
  return response.json();
}

function cdpSocketUrl(value, root) {
  const url = new URL(value);
  if (url.protocol !== "ws:" || !loopback.has(url.hostname) || url.port !== root.port ||
      url.username || url.password || url.search || url.hash) throw new Error("Invalid CDP WebSocket endpoint.");
  // Use the same address family as the discovery request.
  url.hostname = root.hostname;
  return url;
}

function describe(tab, backend) {
  const url = safeUrl(tab.url);
  const pathname = new URL(url).pathname;
  const route = parseChatGptUrl(url);
  const pageKind = route?.conversationId ? "conversation" :
    route?.projectId ? "project" : new URL(tab.url).hash.startsWith("#settings") ? "settings" :
      ["/", "/index.html"].includes(pathname) ? "home" : pathname.split("/")[1];
  return {
    tabId: tab.tabId, title: typeof tab.title === "string" ? tab.title : "", url,
    active: typeof tab.active === "boolean" ? tab.active : null,
    windowId: Number.isInteger(tab.windowId) ? tab.windowId : null, discarded: tab.discarded === true,
    status: typeof tab.status === "string" ? tab.status : null, backend, pageKind,
  };
}

function tabRank(tab, { conversationId, projectId } = {}) {
  const route = parseChatGptUrl(tab.url);
  const match = conversationId && route?.conversationId === conversationId ? 0 :
    projectId && route?.projectId === projectId ? 1 : 2;
  const preferred = ["conversation", "home", "project"].includes(tab.pageKind);
  const placeholderTitle = !tab.title || /^(?:chatgpt\.com|chat\.openai\.com)$/i.test(tab.title.trim());
  return Number(tab.discarded) * 100 + (placeholderTitle ? 50 : 0) + match * 10 + (tab.active ? 0 : 2) + (preferred ? 0 : 1);
}

function staleFlags(error) {
  const message = error?.error ?? error?.message ?? error;
  if (/Unknown bridge action/i.test(message)) {
    return { hubRestartRequired: true, reloadInstruction: staleHub };
  }
  if (/Unknown extension action/i.test(message)) {
    return { extensionReloadRequired: true, reloadInstruction: staleExtension };
  }
  if (/Unknown browser action/i.test(message)) {
    return { extensionReloadRequired: true, hubRestartRequired: true, reloadInstruction: staleBrowser };
  }
  return null;
}

function openCdp(endpoint, sockets) {
  const socket = new WebSocket(endpoint, { handshakeTimeout: discoveryTimeout, maxPayload: 48 * 1024 * 1024 });
  sockets.add(socket);
  const pending = new Map();
  let sequence = 0;
  const disconnected = () => new Error("CDP target connection closed.");
  socket.on("close", () => {
    sockets.delete(socket);
    for (const { reject } of pending.values()) reject(disconnected());
    pending.clear();
  });
  socket.on("error", () => socket.terminate());
  socket.on("message", (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { socket.terminate(); return; }
    const request = pending.get(message?.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) {
      const missing = sleepingErrors.test(message.error.message);
      request.reject(new Error(missing ? sleepFailure : "CDP command failed."));
    } else request.resolve(message.result);
  });
  const ready = new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("close", () => reject(disconnected()));
  });
  async function send(method, params, sessionId) {
    await ready;
    return new Promise((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) return reject(disconnected());
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }), (error) => {
        if (!error) return;
        pending.delete(id);
        reject(disconnected());
      });
    });
  }
  return { send, close: () => socket.terminate() };
}

function selectedBackend(backend, tabId) {
  if (tabId?.startsWith("cdp:")) return "cdp";
  if (tabId?.startsWith("ext:")) return "extension";
  return backend ?? "auto";
}

function diagnostic(extension, cdp) {
  const label = (status) => !status ? "not checked" :
    status.connected ? (status.reason ?? status.chatGptTabCount + " ChatGPT tab(s)") :
      (status.reason ?? "disconnected");
  return "Extension: " + label(extension) + ". CDP: " + label(cdp) +
    ". Open a ChatGPT tab in a connected browser.";
}

export class ChatGptTransport {
  constructor(options = {}) {
    this.directory = resolve(options.localBrowserPilotDir ?? process.env.LOCAL_BROWSER_PILOT_DIR ?? pilotDefault);
    this.wsPort = options.wsPort ?? process.env.CHATGPT_WEB_READER_WS_PORT;
    this.token = options.token ?? process.env.CHATGPT_WEB_READER_TOKEN;
    this.cdpUrl = options.cdpUrl ?? process.env.CHATGPT_WEB_READER_CDP_URL ?? cdpDefault;
    this.sockets = new Set();
    this.abort = new AbortController();
  }

  async openBridge() {
    if (this.abort.signal.aborted) throw new Error("Reader transport is closed.");
    const config = this.wsPort !== undefined && this.token !== undefined ? {} :
      JSON.parse(await readFile(join(this.directory, "bridge-config.json"), "utf8"));
    const token = this.token ?? config.token;
    const wsPort = Number(this.wsPort ?? config.wsPort);
    if (!Number.isInteger(wsPort) || wsPort < 1 || wsPort > 65535 ||
        typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
      throw new Error("Invalid Local Browser Pilot bridge configuration.");
    }
    let bridgeModule;
    try {
      bridgeModule = await import(pathToFileURL(join(this.directory, "server", "bridge.mjs")).href);
    } catch {
      bridgeModule = await import("./bridge.mjs");
    }
    const { Bridge } = bridgeModule;
    if (this.abort.signal.aborted) throw new Error("Reader transport is closed.");
    this.token = token;
    this.bridge = new Bridge({ wsPort, token }, { peerFirst: true });
    return this.bridge;
  }

  async getBridge() {
    this.bridgePromise ??= this.openBridge().catch((error) => {
      this.bridgePromise = null;
      throw error;
    });
    return this.bridgePromise;
  }

  // Keep browser metadata and any echoed transport credentials out of results and exports.
  sanitize(value) {
    if (typeof value === "string") {
      const clean = this.token ? value.replaceAll(this.token, "[redacted]") : value;
      return clean.replace(/\b(?:set-cookie|cookie|authorization)\s*:\s*[^\r\n]+/gi, "[redacted]")
        .replace(/([?&](?:[\w-]*token|cookies?|session|authorization|api[-_]?key|sig(?:nature)?)=)[^&\s<>"']+/gi, "$1[redacted]")
        .replace(/\bBearer\s+[a-z0-9_.~+/-]+=*/gi, "Bearer [redacted]");
    }
    if (Array.isArray(value)) return value.map((item) => this.sanitize(item));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !secretKey.test(key))
      .map(([key, item]) => [this.token ? key.replaceAll(this.token, "[redacted]") : key, this.sanitize(item)]));
  }

  async extensionSnapshot() {
    let status = { connected: false, chatGptTabCount: 0 };
    try {
      const bridge = await this.getBridge();
      const remote = await withTimeout(bridge.status(), 3000);
      status = {
        connected: remote.connected === true, chatGptTabCount: 0,
        role: ["hub", "peer"].includes(remote.role) ? remote.role : null,
        wsPort: Number.isInteger(remote.wsPort) ? remote.wsPort : null,
        browserCount: Number.isInteger(remote.browserCount) ? remote.browserCount : null,
      };
      if (!status.connected) return { status: { ...status, reason: "extension disconnected" }, tabs: [] };
      const result = await withTimeout(bridge.call("list_tabs", {}), 5500);
      const tabs = (Array.isArray(result?.tabs) ? result.tabs : [])
        .filter((tab) => typeof tab?.tabId === "string" && chatGptUrl.test(tab.url))
        .map((tab) => describe(tab, "extension"));
      if (Number.isInteger(result?.unavailableBrowsers)) status.unavailableBrowsers = result.unavailableBrowsers;
      return { status: { ...status, chatGptTabCount: tabs.length }, tabs };
    } catch {
      return { status: { ...status, reason: "Local Browser Pilot bridge or tab listing unavailable" }, tabs: [] };
    }
  }

  async cdpSnapshot(input = this.cdpUrl) {
    const root = cdpOrigin(input);
    const status = { connected: false, chatGptTabCount: 0 };
    if (!root) return { status: { ...status, reason: "CDP requires a loopback HTTP origin" }, tabs: [] };
    try {
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(discoveryTimeout)]);
      const [version, targets] = await Promise.all([
        discoveryJson(root, "/json/version", signal), discoveryJson(root, "/json/list", signal),
      ]);
      const endpoint = cdpSocketUrl(version.webSocketDebuggerUrl, root);
      const tabs = targets
        .filter((target) => target?.type === "page" && typeof target.id === "string" && chatGptUrl.test(target.url))
        .map((target) => describe({ ...target, tabId: "cdp:" + target.id }, "cdp"));
      return { status: { connected: true, chatGptTabCount: tabs.length, url: root.origin,
        browser: typeof version.Browser === "string" ? version.Browser : null }, tabs, endpoint };
    } catch {
      return { status: { ...status, url: root.origin, reason: "CDP discovery unavailable" }, tabs: [] };
    }
  }

  async listChatGptTabs(backend = "auto", cdpUrl) {
    const context = await this.select({ backend, cdpUrl });
    return this.sanitize(context.tabs);
  }

  async select(options) {
    const backend = selectedBackend(options.backend, options.tabId);
    let extension;
    let cdp;
    if (backend !== "cdp") {
      extension = await this.extensionSnapshot();
      if (extension.status.connected && extension.tabs.length) {
        return { ...extension, backend: "extension", extension: extension.status };
      }
    }
    if (backend !== "extension") {
      cdp = await this.cdpSnapshot(options.cdpUrl);
      if (cdp.status.connected && cdp.tabs.length) return { ...cdp, backend: "cdp", extension: extension?.status, cdp: cdp.status };
    }
    return { tabs: [], extension: extension?.status, cdp: cdp?.status };
  }

  async evaluate(tab, endpoint, args, timeoutMs) {
    if (this.abort.signal.aborted) throw new Error("Reader transport is closed.");
    const { chatgptReadOperation } = await import("../extension/chatgpt-reader.js");
    if (this.abort.signal.aborted) throw new Error("Reader transport is closed.");
    const connection = openCdp(endpoint, this.sockets);
    try {
      return await withTimeout((async () => {
        const targetId = tab.tabId.slice("cdp:".length);
        const { sessionId } = await connection.send("Target.attachToTarget", { targetId, flatten: true });
        if (typeof sessionId !== "string" || !sessionId) throw new Error("CDP could not attach to the tab.");
        const { result, exceptionDetails } = await connection.send("Runtime.evaluate", {
          expression: "(" + chatgptReadOperation.toString() + ")(" + JSON.stringify(args) + ")",
          awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: false,
        }, sessionId);
        if (exceptionDetails || result?.value === undefined) throw new Error("The ChatGPT page could not complete the read.");
        return result.value;
      })(), timeoutMs);
    } finally {
      connection.close();
    }
  }

  async legacyRead(bridge, tab, args, flags) {
    const extra = { ...flags, degradedMode: true };
    const staleError = flags.extensionReloadRequired ? "extension_reload_required" : "hub_restart_required";
    const unavailable = failure(staleError, flags.reloadInstruction, extra);
    const route = parseChatGptUrl(tab.url);
    if (!["status", "read_conversation", "inspect_live"].includes(args.action) ||
      (args.action === "read_conversation" &&
        (!route?.conversationId || (args.conversationId && args.conversationId !== route.conversationId)))) return unavailable;
    let page;
    try {
      page = await bridge.call("get_content", { tabId: tab.tabId, maxChars: args.maxChars ?? 20_000 }, args._timeoutMs);
    } catch (error) {
      if (timeouts.test(error?.message) || sleepingErrors.test(error?.message)) throw error;
      return unavailable;
    }
    const url = safeUrl(page?.url);
    const loaded = parseChatGptUrl(url);
    if (!chatGptUrl.test(url)) return unavailable;
    const title = typeof page.title === "string" ? page.title : tab.title;
    const pageText = typeof page.text === "string" ? page.text : "";
    if (/\/(?:auth\/login|cdn-cgi\/challenge-platform)(?:\/|$)/i.test(new URL(url).pathname) ||
      /^(?:just a moment|checking your browser)(?:\.{1,3}|…)?$/i.test(title.trim()) ||
      /^(?:just a moment|checking your browser|verify you are human)\b/i.test(pageText.trimStart())) {
      return failure("auth_or_challenge_required", authMessage, { ...extra, status: null });
    }
    if (args.action === "read_conversation" && loaded?.conversationId !== route.conversationId) return unavailable;
    return { ok: true, source: "dom", ...extra, url, title, pageText, hookReady: false,
      currentConversationId: loaded?.conversationId, currentProjectId: loaded?.projectId,
      conversationId: loaded?.conversationId, projectId: loaded?.projectId, truncated: page.truncated === true,
      ...(args.action === "inspect_live" ? { state: "unknown" } : {}) };
  }

  async probe(tab, params, timeoutMs, endpoint) {
    const identity = { tabId: tab.tabId, backend: tab.backend };
    if (tab.discarded) return failure(sleepFailure, "The ChatGPT tab is sleeping or discarded.", identity);
    const args = { ...params, tabId: tab.tabId, _timeoutMs: timeoutMs };
    try {
      const result = await withTimeout((async () => {
        if (tab.backend === "cdp") return this.evaluate(tab, endpoint, args, timeoutMs);
        const bridge = await this.getBridge();
        let response;
        try { response = await bridge.call("chatgpt_read", args); } catch (error) {
          if (!staleFlags(error)) throw error;
          response = error;
        }
        const flags = staleFlags(response);
        if (!flags) return response;
        return this.legacyRead(bridge, tab, args, flags);
      })(), timeoutMs);
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        return failure("invalid_reader_response", "The ChatGPT tab returned an invalid reader response.", identity);
      }
      return this.sanitize({ ...result, ...identity });
    } catch (error) {
      if (error?.code === "TAB_TIMEOUT" || timeouts.test(error?.message)) {
        return failure("tab_probe_timeout", "The ChatGPT tab did not respond before the probe timeout.", identity);
      }
      if (sleepingErrors.test(error?.message)) return failure(sleepFailure, "The ChatGPT tab is sleeping or unavailable.", identity);
      return failure("reader_transport_failed", "The browser could not complete the ChatGPT tab read.", identity);
    }
  }

  async callChatGptRead(params, options = {}) {
    if (options.tabId === undefined && params.tabId !== undefined) options = { ...options, tabId: params.tabId };
    const context = options.context ?? await this.select(options);
    const targets = options.tabId ? context.tabs.filter(({ tabId }) => tabId === options.tabId) :
      [...context.tabs].sort((a, b) => tabRank(a, params) - tabRank(b, params)).slice(0, 6);
    if (!targets.length) {
      return failure(options.tabId ? "chatgpt_tab_unavailable" : "no_chatgpt_tab",
        diagnostic(context.extension, context.cdp), { extension: context.extension, cdp: context.cdp });
    }
    const longAction = ["batch_read_conversations", "search_conversations", "recent_activity_pulse"].includes(params.action) ||
      params.fetchAllPages === true || (params.action === "list_conversations" &&
        (params.limit > 100 || params.maxPages > 1 || Boolean(params.query?.trim())));
    const timeoutMs = options.tabTimeoutMs ?? (longAction ? 45_000 : 10_000);
    let result;
    for (const tab of targets) {
      result = await this.probe(tab, params, timeoutMs, context.endpoint);
      if (options.tabId || (result.error !== "not_chatgpt_origin" && !unreachableTabErrors.has(result.error))) return result;
    }
    return result;
  }

  async snapshots(cdpUrl) {
    const [extension, cdp] = await Promise.all([this.extensionSnapshot(), this.cdpSnapshot(cdpUrl)]);
    return { extension, cdp };
  }

  async getStatus(options = {}) {
    const { extension, cdp } = await this.snapshots(options.cdpUrl);
    const requestedBackend = selectedBackend(options.backend, options.tabId);
    const available = requestedBackend === "auto" ? [extension, cdp] : [requestedBackend === "cdp" ? cdp : extension];
    const selected = available.find(({ tabs }) => tabs.length);
    let currentTab = selected ? await this.callChatGptRead({ action: "status" }, { ...options, context: selected }) : null;
    if (currentTab?.ok && !currentTab.degradedMode && currentTab.state === undefined) {
      const tab = selected.tabs.find(({ tabId }) => tabId === currentTab.tabId);
      const live = await this.probe(tab, { action: "inspect_live" }, 5000, selected.endpoint);
      currentTab = { ...currentTab, ...live, ...(!live.ok ? { hookReady: false } : {}), live };
    }
    return this.sanitize({
      ...currentTab, ok: currentTab?.ok ?? false, requestedBackend, selectedBackend: currentTab?.backend ?? null,
      extension: extension.status, cdp: cdp.status,
      openChatGptTabsCount: extension.tabs.length + cdp.tabs.length,
      currentTab, hookReady: currentTab ? (currentTab.hookReady ?? currentTab.hooksReady ?? (currentTab.ok === true && !currentTab.degradedMode)) : false,
      ...(currentTab ? {} : { error: "no_chatgpt_tab", message: diagnostic(extension.status, cdp.status) }),
    });
  }

  async getLiveOverview(options = {}) {
    const backend = options.backend ?? "auto";
    const [extension, cdp] = await Promise.all([
      backend === "cdp" ? null : this.extensionSnapshot(),
      backend === "extension" ? null : this.cdpSnapshot(options.cdpUrl),
    ]);
    const contexts = [extension, cdp].filter(Boolean);
    const tabs = contexts.flatMap((context) => context.tabs);
    const peers = new Map(contexts.flatMap((context) => context.tabs.map((tab) => [tab.tabId, context])));
    const concurrency = Math.max(1, Math.min(8, options.tabConcurrency ?? 4));
    const timeoutMs = options.tabTimeoutMs ?? 5000;
    const openTabs = Array(tabs.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, tabs.length) }, async () => {
      while (next < tabs.length) {
        const index = next++;
        const tab = tabs[index];
        const detail = await this.probe(tab, { action: "inspect_live" }, timeoutMs, peers.get(tab.tabId).endpoint);
        const unloadedOrigin = detail.error === "not_chatgpt_origin" &&
          ([undefined, "", "null"].includes(detail.origin) || /^(?:(?:chrome-error|edge):\/\/|about:blank$)/i.test(detail.origin));
        const sleeping = unloadedOrigin || unreachableTabErrors.has(detail.error);
        const live = detail.live ?? detail;
        openTabs[index] = sleeping ? { ...tab, state: "sleeping_or_unreachable" } :
          { ...detail, ...tab, state: live.state ?? live.activityState ?? live.generationState ??
            (detail.error ? "error" : "unknown") };
      }
    }));
    let recentActivity = null;
    if (options.includeRecentApi !== false) {
      const candidates = openTabs.filter((tab) => tab.ok === true && !tab.degradedMode)
        .sort((a, b) => recentHostRank(a) - recentHostRank(b) || tabRank(a) - tabRank(b))
        .slice(0, 4);
      for (const tab of candidates) {
        recentActivity = await this.probe(tab, { action: "recent_activity_pulse",
          recentLimit: options.recentLimit ?? 20, inspectRecentCount: options.inspectRecentCount ?? 8,
          concurrency: 3 }, 45_000, peers.get(tab.tabId).endpoint);
        if (!unreachableTabErrors.has(recentActivity.error)) break;
      }
    }
    if (Array.isArray(recentActivity?.items)) {
      recentActivity.items = recentActivity.items.map((item) => {
        if (item.activityStatus) return item;
        const status = item.lastMessageStatus ?? item.state;
        if (typeof status !== "string") return item;
        const activityStatus = inProgressStatus.test(status) ? "in_progress" :
          finishedStatus.test(status) ? "finished" : "unknown";
        return { ...item, activityStatus };
      });
    }
    const degraded = [recentActivity, ...openTabs].filter((tab) => tab?.degradedMode);
    const backends = [...new Set(tabs.map((tab) => tab.backend))];
    const recentItems = Array.isArray(recentActivity?.items) ? recentActivity.items :
      Array.isArray(recentActivity?.conversations) ? recentActivity.conversations : [];
    const recentInProgress = recentActivity?.inProgressCount ?? recentActivity?.summary?.inProgressCount ??
      recentActivity?.summary?.inProgress ?? recentItems.filter((item) =>
        [item.state, item.status, item.activity, item.activityStatus, item.activityState, item.lastMessageStatus]
          .some((status) => typeof status === "string" && inProgressStatus.test(status))).length;
    return this.sanitize({
      ok: true, extension: extension?.status, cdp: cdp?.status,
      summary: {
        openChatGptTabsCount: openTabs.length, activeGeneratingTabs: openTabs.filter(isGenerating).length,
        erroredTabs: openTabs.filter(isErrored).length, tabsWithDrafts: openTabs.filter(hasDraft).length,
        sleepingTabs: openTabs.filter((tab) => tab.state === "sleeping_or_unreachable").length,
        recentInProgressConversations: Array.isArray(recentInProgress) ? recentInProgress.length : recentInProgress,
        backendUsed: backends.length > 1 ? "both" : backends[0] ?? null, degradedMode: degraded.length > 0,
        reloadInstruction: degraded[0]?.reloadInstruction ?? null,
      },
      openTabs, recentActivity,
    });
  }

  close() {
    this.abort.abort();
    this.bridge?.close();
    for (const socket of this.sockets) socket.terminate();
  }
}

const inProgressStatus = /^(?:in[_ -]?progress|queued|pending|running|processing|streaming|generating)$/i;
const finishedStatus = /^(?:finished(?:_successfully)?|complete(?:d)?|succeeded|failed|cancelled|canceled|interrupted)$/i;

function recentHostRank(tab) {
  return Number(isErrored(tab)) * 2 + Number(isGenerating(tab));
}

function isGenerating(tab) {
  const live = tab.live ?? tab;
  return live.isGenerating === true || live.isStreaming === true || live.generating === true ||
    ["generating", "thinking", "tool_running", "tool", "in_progress", "streaming"].includes(tab.state);
}

function isErrored(tab) {
  const live = tab.live ?? tab;
  return Boolean(tab.error || live.hasError || live.isErrored || live.errorBanner ||
    ["error", "errored", "failed", "rate_limited"].includes(tab.state));
}

function hasDraft(tab) {
  const live = tab.live ?? tab;
  return Boolean(live.hasDraft || live.draftText || live.draftLength > 0 || live.draft?.text || live.draft?.present ||
    live.draft?.hasDraft || (typeof live.draft === "string" && live.draft));
}
