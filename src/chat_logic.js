// Wakefall world-chat pure logic. No Cloudflare APIs here so the whole
// rule set is unit-testable with plain `node --test`.
//
// Protocol (JSON over WebSocket):
//   client -> {type:"hello", deviceId, name}        guest identity, no password
//   client -> {type:"chat", text}
//   client -> {type:"ping"}
//   server -> {type:"welcome", name, presence, history:[msg,...]}
//   server -> {type:"chat", id, name, text, ts}
//   server -> {type:"presence", count}
//   server -> {type:"system", text}
//   server -> {type:"error", code, text}
//   server -> {type:"pong"}

export const HISTORY_LIMIT = 50;
export const MAX_TEXT_LEN = 240;
export const MAX_NAME_LEN = 16;
export const RATE_LIMIT_COUNT = 5; // messages...
export const RATE_LIMIT_WINDOW_MS = 10_000; // ...per this window, per guest
export const MIN_MESSAGE_GAP_MS = 400;

// Basic profanity list — deliberately small and obvious. This is a first
// filter for a playtest, not a moderation system; report/block come later.
const PROFANITY = [
  "fuck", "shit", "bitch", "cunt", "nigger", "nigga", "faggot", "retard",
  "whore", "slut", "dick", "pussy", "asshole", "bastard", "damn",
];

const PROFANITY_RES = PROFANITY.map(
  (w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\w*`, "gi"),
);

// Leet-ish substitutions people use to dodge a word list.
function normalizeForFilter(text) {
  return text
    .toLowerCase()
    .replace(/[@4]/g, "a")
    .replace(/3/g, "e")
    .replace(/[1!|]/g, "i")
    .replace(/0/g, "o")
    .replace(/[$5]/g, "s")
    .replace(/7/g, "t");
}

export function filterProfanity(text) {
  let out = String(text);
  // Match on a normalized copy but mask the same spans in the original.
  // Normalization is length-preserving (1 char -> 1 char), so indices line up.
  const normalized = normalizeForFilter(out);
  const chars = [...out];
  for (const re of PROFANITY_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(normalized)) !== null) {
      for (let i = m.index; i < m.index + m[0].length; i++) chars[i] = "*";
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return chars.join("");
}

export function sanitizeName(raw) {
  const name = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_LEN)
    .trim();
  return filterProfanity(name || "Warden");
}

export function sanitizeDeviceId(raw) {
  const id = String(raw ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  return id.length >= 8 ? id : "";
}

export function sanitizeText(raw) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT_LEN)
    .trim();
}

// Returns {ok:true, deviceId, name} or {ok:false, code, text}.
export function validateHello(msg) {
  if (!msg || msg.type !== "hello") {
    return { ok: false, code: "expected_hello", text: "Send hello first." };
  }
  const deviceId = sanitizeDeviceId(msg.deviceId);
  if (!deviceId) {
    return { ok: false, code: "bad_device", text: "Missing guest id." };
  }
  return { ok: true, deviceId, name: sanitizeName(msg.name) };
}

// Returns {ok:true, text} (filtered) or {ok:false, code, text}.
export function validateChat(msg) {
  const text = sanitizeText(msg?.text);
  if (!text) return { ok: false, code: "empty", text: "Message is empty." };
  return { ok: true, text: filterProfanity(text) };
}

// Sliding-window rate limit. `stamps` is the guest's recent send times;
// returns {allowed, stamps} with stamps pruned (and the new one added
// when allowed). Pure: caller persists the returned array.
export function checkRateLimit(stamps, now) {
  const recent = (Array.isArray(stamps) ? stamps : []).filter(
    (t) => typeof t === "number" && now - t < RATE_LIMIT_WINDOW_MS,
  );
  const last = recent[recent.length - 1];
  if (last !== undefined && now - last < MIN_MESSAGE_GAP_MS) {
    return { allowed: false, reason: "too_fast", stamps: recent };
  }
  if (recent.length >= RATE_LIMIT_COUNT) {
    return { allowed: false, reason: "rate_limited", stamps: recent };
  }
  recent.push(now);
  return { allowed: true, stamps: recent };
}

export function trimHistory(history, limit = HISTORY_LIMIT) {
  const list = Array.isArray(history) ? history : [];
  return list.length <= limit ? list : list.slice(list.length - limit);
}

export function makeChatMessage({ id, name, text, ts }) {
  return { type: "chat", id, name, text, ts };
}
