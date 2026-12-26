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
  GM_COMMANDS,
  HISTORY_LIMIT,
  checkRateLimit,
  gmDeviceAllowed,
  hashesEqual,
  makeChatMessage,
  parseCommand,
  presenceUsers,
  sanitizeText,
  trimHistory,
  validateChat,
  validateHello,
} from "./chat_logic.js";

const KICK_COOLDOWN_MS = 60_000;
const GM_MAX_FAILS = 5;
const GM_LOCK_MS = 5 * 60_000;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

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
    this.bans = null; // deviceId -> {name, reason, ts}
    this.kicks = null; // deviceId -> until epoch ms
  }

  async loadModeration() {
    if (this.bans === null) {
      this.bans = (await this.state.storage.get("bans")) ?? {};
      this.kicks = (await this.state.storage.get("kicks")) ?? {};
    }
    return { bans: this.bans, kicks: this.kicks };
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

  attachments(except = null) {
    const excluded = Array.isArray(except) ? except : [except];
    return this.state.getWebSockets()
      .filter((ws) => !excluded.includes(ws))
      .map((ws) => {
        try { return ws.deserializeAttachment(); } catch { return null; }
      });
  }

  presence(except = null) {
    return presenceUsers(this.attachments(except)).length;
  }

  users(except = null) {
    return presenceUsers(this.attachments(except));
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

  broadcastPresence(except = null) {
    this.broadcast({
      type: "presence",
      count: this.presence(except),
      users: this.users(except),
    }, except);
  }

  targetsByName(name, except = null) {
    const wanted = String(name ?? "").toLowerCase();
    return this.state.getWebSockets().filter((ws) => {
      if (ws === except) return false;
      try {
        const a = ws.deserializeAttachment();
        return a?.greeted && a.name.toLowerCase() === wanted;
      } catch { return false; }
    });
  }

  async handleCommand(ws, att, cmd) {
    const reply = (text) => this.send(ws, { type: "system", text });
    if (cmd.command === "who" || cmd.command === "online") {
      const users = this.users();
      reply(`Online (${users.length}): ` +
        users.map((u) => (u.gm ? `[GM] ${u.name}` : u.name)).join(", "));
      return;
    }
    if (cmd.command === "gm") {
      if (cmd.arg.toLowerCase() === "off") {
        att.gm = false;
        ws.serializeAttachment(att);
        this.send(ws, { type: "gm", action: "auth", enabled: false });
        this.send(ws, { type: "gm", action: "god", enabled: false });
        this.broadcastPresence();
        reply("GM mode off.");
        return;
      }
      const expected = this.env?.GM_CODE_SHA256 ?? "";
      if (!expected) {
        reply("GM is not configured on this server.");
        return;
      }
      const now = Date.now();
      if ((att.gmLockUntil ?? 0) > now) {
        reply("GM authentication is locked. Try again later.");
        return;
      }
      const ok = cmd.arg.length >= 8
        && gmDeviceAllowed(att.deviceId, this.env?.GM_DEVICE_IDS)
        && hashesEqual(await sha256Hex(cmd.arg), expected);
      if (!ok) {
        att.gmFails = (att.gmFails ?? 0) + 1;
        if (att.gmFails >= GM_MAX_FAILS) {
          att.gmLockUntil = now + GM_LOCK_MS;
          att.gmFails = 0;
        }
        ws.serializeAttachment(att);
        reply("GM authentication failed.");
        return;
      }
      att.gm = true;
      att.gmFails = 0;
      ws.serializeAttachment(att);
      this.send(ws, { type: "gm", action: "auth", enabled: true });
      this.broadcastPresence();
      reply("GM authenticated. Commands: /god on|off, /heal, " +
        "/kick <name>, /ban <name>, /unban <name>, /who");
      return;
    }
    if (!GM_COMMANDS.has(cmd.command)) {
      reply(`Unknown command /${cmd.command}. Try /who.`);
      return;
    }
    if (!att.gm) {
      reply("GM only.");
      return;
    }
    if (cmd.command === "god") {
      const enabled = cmd.arg.toLowerCase() !== "off";
      this.send(ws, { type: "gm", action: "god", enabled });
      reply(enabled ? "God mode ON." : "God mode OFF.");
      return;
    }
    if (cmd.command === "heal") {
      this.send(ws, { type: "gm", action: "heal", enabled: true });
      reply("Healed.");
      return;
    }
    if (!cmd.arg) {
      reply(`Usage: /${cmd.command} <name> [reason]`);
      return;
    }
    if (cmd.command === "unban") {
      const { bans } = await this.loadModeration();
      let removed = 0;
      for (const [deviceId, ban] of Object.entries(bans)) {
        if (deviceId === cmd.arg
            || ban.name?.toLowerCase() === cmd.arg.toLowerCase()) {
          delete bans[deviceId];
          removed++;
        }
      }
      await this.state.storage.put("bans", bans);
      reply(removed ? `Unbanned ${cmd.arg} (${removed}).`
        : `No ban found for ${cmd.arg}.`);
      return;
    }
    // kick / ban
    const targets = this.targetsByName(cmd.arg, ws);
    if (!targets.length) {
      reply(`No online player named ${cmd.arg}.`);
      return;
    }
    const reason = sanitizeText(cmd.rest).slice(0, 120);
    const { bans, kicks } = await this.loadModeration();
    for (const target of targets) {
      const ta = target.deserializeAttachment();
      if (cmd.command === "ban") {
        bans[ta.deviceId] = { name: ta.name, reason, ts: Date.now() };
      } else {
        kicks[ta.deviceId] = Date.now() + KICK_COOLDOWN_MS;
      }
      this.send(target, {
        type: "error",
        code: cmd.command === "ban" ? "banned" : "kicked",
        text: cmd.command === "ban"
          ? `You were banned${reason ? `: ${reason}` : "."}`
          : `You were kicked${reason ? `: ${reason}` : "."}`,
      });
      try { target.close(4001, cmd.command); } catch { /* gone */ }
    }
    await this.state.storage.put(cmd.command === "ban" ? "bans" : "kicks",
      cmd.command === "ban" ? bans : kicks);
    this.broadcast({
      type: "system",
      text: `${cmd.arg} was ${cmd.command === "ban" ? "banned" : "kicked"}` +
        `${reason ? `: ${reason}` : "."}`,
    }, ws);
    reply(`${cmd.command === "ban" ? "Banned" : "Kicked"} ${cmd.arg} ` +
      `(${targets.length} session${targets.length === 1 ? "" : "s"}).`);
    this.broadcastPresence(targets);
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
      const { bans, kicks } = await this.loadModeration();
      if (bans[hello.deviceId]) {
        this.send(ws, { type: "error", code: "banned",
          text: "You are banned from world chat." });
        try { ws.close(4001, "banned"); } catch { /* gone */ }
        return;
      }
      if ((kicks[hello.deviceId] ?? 0) > Date.now()) {
        this.send(ws, { type: "error", code: "kicked",
          text: "You were kicked. Wait a minute before rejoining." });
        try { ws.close(4001, "kicked"); } catch { /* gone */ }
        return;
      }
      // Replace any older socket for this device (reconnect / zombie
      // left hibernating across a deploy) so presence stays honest
      // and broadcasts don't vanish into a dead socket.
      for (const other of this.state.getWebSockets()) {
        if (other === ws) continue;
        try {
          const oa = other.deserializeAttachment();
          if (oa?.greeted && oa.deviceId === hello.deviceId) {
            oa.replaced = true;
            other.serializeAttachment(oa);
            other.close(4000, "replaced");
          }
        } catch { /* already gone */ }
      }
      att.greeted = true;
      att.deviceId = hello.deviceId;
      att.name = hello.name;
      att.gm = false;
      att.stamps = [];
      ws.serializeAttachment(att);
      const history = await this.loadHistory();
      this.send(ws, {
        type: "welcome",
        name: att.name,
        presence: this.presence(),
        users: this.users(),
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
      const cmd = parseCommand(msg.text);
      if (cmd) {
        await this.handleCommand(ws, att, cmd);
        return;
      }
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
      entry.gm = Boolean(att.gm);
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
    if (att?.greeted && !att.replaced) {
      // The socket is already closing; presence() may still count it, so
      // report one fewer. Broadcast excludes the closing socket by send
      // failure tolerance, but be explicit:
      this.broadcastPresence(ws);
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
