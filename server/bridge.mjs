import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { validToken } from "./bridge-token.mjs";

const maxPayload = 48 * 1024 * 1024;
const requestTimeout = 50_000;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const instancePattern = new RegExp("^" + uuid + "$");
export const extensionTabId = new RegExp("^ext:(" + uuid + "):(\\d+)$");
const operations = new Set(["list_tabs", "open_tab", "switch_tab", "close_tab", "navigate", "get_content",
  "click", "type", "eval_js", "screenshot", "wait_for", "chatgpt_read", "gmail_read"]);

function callTimeout(params, timeout) {
  const requested = Number.isSafeInteger(params?._timeoutMs) ? params._timeoutMs : timeout;
  return Number.isSafeInteger(requested) ? Math.max(1000, Math.min(60_000, requested)) : undefined;
}

function sameToken(provided, token) {
  return validToken(provided) && timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(token, "hex"));
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function openPeer(url) {
  const socket = new WebSocket(url, { handshakeTimeout: 1500, maxPayload });
  return new Promise((resolve, reject) => {
    socket.once("error", () => reject(new Error("Local bridge peer handshake failed.")));
    socket.once("close", () => reject(new Error("Local bridge peer disconnected.")));
    socket.once("open", () => resolve(socket));
  });
}

function send(socket, payload, callback) {
  socket.send(JSON.stringify(payload), callback);
}

function onMessage(socket, receive) {
  socket.on("message", (raw, binary) => {
    let payload;
    try {
      payload = !binary && JSON.parse(raw.toString());
    } catch {
      // Invalid frames are rejected without logging their contents.
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      socket.close(1003, "Expected a JSON object");
      return;
    }
    receive(payload);
  });
}

function requester(socket, disconnectedMessage, forwardTimeout = false) {
  let id = 0;
  const pending = new Map();
  const disconnect = () => {
    for (const request of pending.values()) request.fail(new Error(disconnectedMessage));
  };
  socket.on("close", disconnect);
  socket.on("error", disconnect);
  function resolve(message) {
    const request = pending.get(message.id);
    if (!request || message.type !== "result") return;
    if (message.ok === true) request.finish(message.result);
    else request.fail(new Error(typeof message.error === "string" ? message.error : "Bridge request failed."));
  }
  function call(action, params, timeout) {
    return new Promise((done, fail) => {
      if (socket.readyState !== WebSocket.OPEN) {
        fail(new Error(disconnectedMessage));
        return;
      }
      const sequence = ++id;
      const timer = setTimeout(() => reject(new Error("Bridge request timed out: " + action)), timeout ?? requestTimeout);
      function settle(callback, value) {
        clearTimeout(timer);
        pending.delete(sequence);
        callback(value);
      }
      const reject = (error) => settle(fail, error);
      pending.set(sequence, { finish: (value) => settle(done, value), fail: reject });
      send(socket, { type: "call", id: sequence, action, params,
        ...(forwardTimeout && timeout !== undefined ? { timeout } : {}) }, (error) => {
        if (error) reject(new Error(disconnectedMessage));
      });
    });
  }
  return { call, resolve };
}

class Hub {
  constructor(port, token) {
    this.port = port;
    this.extensions = new Map();
    this.server = createServer((request, response) => response.writeHead(404).end());
    this.websockets = new WebSocketServer({ noServer: true, maxPayload });
    this.server.on("upgrade", (request, socket, head) => {
      socket.on("error", () => {});
      const reject = (status) => socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      if (request.socket.remoteAddress !== "127.0.0.1" ||
          !["127.0.0.1:" + port, "localhost:" + port].includes(request.headers.host)) {
        reject("403 Forbidden");
        return;
      }
      let url;
      try {
        if (!request.url.startsWith("/")) throw new Error();
        url = new URL(request.url, "http://127.0.0.1");
      } catch {
        reject("403 Forbidden");
        return;
      }
      const path = url.pathname;
      if (path !== "/ext" && path !== "/rpc") {
        reject("404 Not Found");
        return;
      }
      const origin = request.headers.origin;
      if (origin !== undefined && (path !== "/ext" || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin))) {
        reject("403 Forbidden");
        return;
      }
      const tokens = url.searchParams.getAll("token");
      if (tokens.length !== 1 || !sameToken(tokens[0], token)) {
        reject("401 Unauthorized");
        return;
      }
      this.websockets.handleUpgrade(request, socket, head, (connection) => {
        connection.on("error", () => {});
        connection.on("pong", () => { connection.awaitingPong = false; });
        if (path === "/ext") this.registerExtension(connection);
        else this.registerPeer(connection);
      });
    });
  }

  async start() {
    await listen(this.server, this.port);
    this.server.on("error", (error) => console.error("Local bridge: " + error.code));
    this.heartbeat = setInterval(() => {
      for (const socket of this.websockets.clients) {
        if (socket.awaitingPong) socket.terminate();
        else {
          socket.awaitingPong = true;
          socket.ping();
        }
      }
    }, 20_000).unref();
    return this;
  }

  registerExtension(socket) {
    const rpc = requester(socket, "Browser extension disconnected. Refresh browser_status and list_tabs.");
    let instance;
    const helloTimeout = setTimeout(() => socket.close(1008, "Expected extension hello"), 3000);
    socket.on("close", () => {
      clearTimeout(helloTimeout);
      if (this.extensions.get(instance)?.socket === socket) this.extensions.delete(instance);
    });
    onMessage(socket, (message) => {
      if (!instance) {
        if (message.type !== "hello" || message.version !== 1 || !instancePattern.test(message.instanceId)) {
          socket.close(1008, "Invalid extension hello");
          return;
        }
        instance = message.instanceId;
        clearTimeout(helloTimeout);
        this.extensions.get(instance)?.socket.terminate();
        this.extensions.set(instance, { socket, rpc });
        send(socket, { type: "ready", version: 1 });
      } else if (message.type === "ping") {
        send(socket, { type: "pong" });
      } else {
        rpc.resolve(message);
      }
    });
  }

  registerPeer(socket) {
    onMessage(socket, async (message) => {
      if (message.type !== "call" || !Number.isSafeInteger(message.id)) return;
      const response = { type: "result", id: message.id };
      try {
        response.result = await this.call(message.action, message.params, message.timeout);
        response.ok = true;
      } catch (error) {
        response.ok = false;
        response.error = error.message;
      }
      if (socket.readyState === WebSocket.OPEN) send(socket, response);
    });
  }

  async call(action, params, timeout) {
    if (action === "status") {
      return { connected: this.extensions.size > 0, browserCount: this.extensions.size };
    }
    if (!operations.has(action)) throw new Error("Unknown bridge action: " + action);
    const effectiveTimeout = callTimeout(params, timeout);
    const { _timeoutMs, ...forwardedParams } = params ?? {};
    const use = extensionTabId.exec(forwardedParams.tabId ?? "");
    const available = [...this.extensions.values()];
    if (available.length === 0) throw new Error("The browser extension is disconnected. Load extension/ and reconnect.");
    if (action === "list_tabs") {
      const outcomes = await Promise.allSettled(available.map(({ rpc }) =>
        rpc.call(action, forwardedParams, effectiveTimeout ?? 5000)));
      const results = outcomes.filter((outcome) => outcome.status === "fulfilled");
      if (results.length === 0) throw outcomes[0].reason;
      const tabs = results.flatMap((item) => item.value.tabs);
      return results.length === outcomes.length ? { tabs } : { tabs, unavailableBrowsers: outcomes.length - results.length };
    }
    const extension = use ? this.extensions.get(use[1]) : available.at(-1);
    if (!extension) throw new Error("This extension profile is disconnected. Reopen it or list tabs again.");
    return extension.rpc.call(action, forwardedParams, effectiveTimeout);
  }

  close() {
    clearInterval(this.heartbeat);
    for (const socket of this.websockets.clients) socket.terminate();
    this.websockets.close();
    this.server.close();
  }
}

export class Bridge {
  constructor(config, { peerFirst = false } = {}) {
    this.config = config;
    this.peerFirst = peerFirst;
  }

  async connectPeer() {
    const { wsPort, token } = this.config;
    const socket = await openPeer("ws://127.0.0.1:" + wsPort + "/rpc?token=" + token);
    try {
      const rpc = requester(socket, "Local bridge hub disconnected. The next call can reconnect.", true);
      onMessage(socket, rpc.resolve);
      await rpc.call("status", {}, 1500);
      if (this.closed) throw new Error("Local browser bridge closed.");
      return { role: "peer", call: rpc.call, close: () => socket.terminate(),
        alive: () => socket.readyState === WebSocket.OPEN };
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  async start() {
    const { wsPort, token } = this.config;
    let lastError;
    if (this.peerFirst && !this.closed) {
      try {
        return await this.connectPeer();
      } catch (error) {
        lastError = error;
      }
    }
    for (let attempt = 0; attempt < 3 && !this.closed; attempt++) {
      const hub = new Hub(wsPort, token);
      try {
        await hub.start();
        if (this.closed) {
          hub.close();
          break;
        }
        return { role: "hub", call: hub.call.bind(hub), close: hub.close.bind(hub), alive: () => true };
      } catch (error) {
        hub.close();
        if (error.code !== "EADDRINUSE") throw error;
      }
      try {
        return await this.connectPeer();
      } catch (error) {
        if (this.closed) break;
        lastError = error;
        if (attempt < 2) await sleep(100 * (attempt + 1));
      }
    }
    throw lastError ?? new Error("Local browser bridge closed.");
  }

  async ensure() {
    if (this.closed) throw new Error("Local browser bridge closed.");
    if (this.route?.alive()) return this.route;
    this.starting ??= this.start().then((route) => (this.route = route)).finally(() => { this.starting = null; });
    return this.starting;
  }

  async status() {
    try {
      const route = await this.ensure();
      return { ...await route.call("status", {}, 2000), role: route.role, wsPort: this.config.wsPort };
    } catch (error) {
      return { connected: false, wsPort: this.config.wsPort, reason: error.message };
    }
  }

  async call(action, params, timeout) {
    const route = await this.ensure();
    const { _timeoutMs, ...forwardedParams } = params ?? {};
    // Never replay a dispatched browser action after a disconnect.
    return route.call(action, forwardedParams, callTimeout(params, timeout));
  }

  close() {
    this.closed = true;
    this.route?.close();
  }
}
