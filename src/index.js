// Wakefall world chat — Cloudflare Worker + one Durable Object room.
//
// One room ("world") for the whole game. Guests identify with a device id
// + character name; there are no passwords and no accounts yet. When Play
// Games sign-in lands, the hello handshake is where a verified identity
// replaces the guest id — the rest of the protocol stays the same.
//
// Uses the WebSocket Hibernation API: idle connections cost nothing and
// per-socket state rides in serializeAttachment().

import {
  HISTORY_LIMIT,
  checkRateLimit,
  makeChatMessage,
  trimHistory,
  validateChat,
  validateHello,
} from "./chat_logic.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "wakefall-chat" });
    }
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const id = env.CHAT_ROOM.idFromName("world");
      return env.CHAT_ROOM.get(id).fetch(request);
    }
    return Response.json({
      service: "wakefall-chat",
      endpoints: ["/health", "/ws (WebSocket)"],
    });
  },
};

export class ChatRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.history = null; // lazy-loaded from storage
  }

  async loadHistory() {
    if (this.history === null) {
      this.history = trimHistory(
        (await this.state.storage.get("history")) ?? [],
      );
    }
    return this.history;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ greeted: false, stamps: [] });
    return new Response(null, { status: 101, webSocket: client });
  }

  presence() {
    return this.state.getWebSockets().filter((ws) => {
      try {
        return ws.deserializeAttachment()?.greeted;
      } catch {
        return false;
      }
    }).length;
  }

  send(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      // Socket already gone; close handler cleans up presence.
    }
  }

  broadcast(obj, except = null) {
    const payload = JSON.stringify(obj);
    for (const ws of this.state.getWebSockets()) {
      if (ws === except) continue;
      try {
        if (ws.deserializeAttachment()?.greeted) ws.send(payload);
      } catch {
        // Ignore dead sockets.
      }
    }
  }

  broadcastPresence() {
    this.broadcast({ type: "presence", count: this.presence() });
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      this.send(ws, { type: "error", code: "bad_json", text: "Bad message." });
      return;
    }
    const att = ws.deserializeAttachment() ?? { greeted: false, stamps: [] };

    if (msg.type === "ping") {
      this.send(ws, { type: "pong" });
      return;
    }

    if (!att.greeted) {
      const hello = validateHello(msg);
      if (!hello.ok) {
        this.send(ws, { type: "error", code: hello.code, text: hello.text });
        return;
      }
      att.greeted = true;
      att.deviceId = hello.deviceId;
      att.name = hello.name;
      att.stamps = [];
      ws.serializeAttachment(att);
      const history = await this.loadHistory();
      this.send(ws, {
        type: "welcome",
        name: att.name,
        presence: this.presence(),
        history,
      });
      this.broadcast(
        { type: "system", text: `${att.name} entered Ashenmoor.` },
        ws,
      );
      this.broadcastPresence();
      return;
    }

    if (msg.type === "chat") {
      const check = validateChat(msg);
      if (!check.ok) {
        this.send(ws, { type: "error", code: check.code, text: check.text });
        return;
      }
      const now = Date.now();
      const rate = checkRateLimit(att.stamps, now);
      att.stamps = rate.stamps;
      ws.serializeAttachment(att);
      if (!rate.allowed) {
        this.send(ws, {
          type: "error",
          code: rate.reason,
          text:
            rate.reason === "too_fast"
              ? "Slow down a touch."
              : "Too many messages — wait a few seconds.",
        });
        return;
      }
      const entry = makeChatMessage({
        id: `${now}-${att.deviceId.slice(0, 6)}`,
        name: att.name,
        text: check.text,
        ts: now,
      });
      const history = await this.loadHistory();
      history.push(entry);
      this.history = trimHistory(history, HISTORY_LIMIT);
      await this.state.storage.put("history", this.history);
      this.broadcast(entry); // sender included: one source of truth
      return;
    }

    this.send(ws, { type: "error", code: "unknown_type", text: "Unknown message." });
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment();
    if (att?.greeted) {
      // The socket is already closing; presence() may still count it, so
      // report one fewer. Broadcast excludes the closing socket by send
      // failure tolerance, but be explicit:
      const count = Math.max(0, this.presence() - 1);
      this.broadcast({ type: "presence", count }, ws);
      this.broadcast(
        { type: "system", text: `${att.name} left Ashenmoor.` },
        ws,
      );
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
