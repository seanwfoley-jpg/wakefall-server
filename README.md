# Wakefall world chat server

Cloudflare Worker + one Durable Object room (`world`) serving WebSocket
chat for Wakefall. Guest identity only for now: the client sends a stable
device id + character name in a `hello` handshake. No passwords, no
accounts. Play Games sign-in later replaces the guest id with a verified
identity at the same handshake.

Features: world channel broadcast, last-50 message history for joiners,
presence count + online list, join/leave notices, per-guest rate limiting (5 messages /
10 s, 400 ms min gap), basic profanity masking (plain + leet spellings),
240-char messages, 16-char names. WebSocket Hibernation API, so idle
connections cost nothing. SQLite-backed Durable Object = Workers free plan.

## Layout

- `src/index.js` — Worker fetch (`/health`, `/ws`) + `ChatRoom` Durable Object
- `src/chat_logic.js` — pure rules (validation, filter, rate limit, history)
- `test/` — `node --test` suites for the logic and the room (fake sockets)
- `wrangler.toml` — Worker name `wakefall-chat`, DO binding + migration

## Test

```sh
npm test          # node --test, no dependencies to install
```

## Deploy (not done yet — parent/Sean step)

Needs a Cloudflare account (Sean has one; he signs in with Google).

Option A, wrangler CLI from this folder:

```sh
npx wrangler login     # opens browser, authorize
npx wrangler deploy
```

Option B, Cloudflare dashboard: Workers & Pages → Create → Worker, then
the Durable Object binding/migration still needs wrangler or the API —
Option A is strongly preferred for the first deploy.

Deploy prints a URL like `https://wakefall-chat.<account>.workers.dev`.
Check `GET /health` returns `{"ok":true,...}`.

## Point the game at it

In `../wakefall/scripts/game_data.gd` set:

```gdscript
const CHAT_SERVER_URL := "wss://wakefall-chat.<account>.workers.dev/ws"
```

Empty string = honest offline mode (current default). The Android export
preset already requests the INTERNET permission for chat. Rebuild/repackage
after setting the URL; the client reconnects with backoff and falls back
to the offline label whenever the server is unreachable.

## GM commands (server-authorized only)

No GM code exists in the client or this repo. Set a server secret
holding the SHA-256 hex hash of a private code Sean chooses
(8+ chars), e.g.:

```sh
printf %s 'YOUR-PRIVATE-CODE' | sha256sum   # copy the hex hash
npx wrangler secret put GM_CODE_SHA256      # paste the hash
# optional extra lock: only these guest device ids may authenticate
npx wrangler secret put GM_DEVICE_IDS       # comma-separated
```

In game chat: `/gm YOUR-PRIVATE-CODE` authenticates that session
(never broadcast/stored; 5 failures = 5-minute lock). Then
`/god on|off`, `/heal`, `/kick <name> [reason]` (60s rejoin
cooldown), `/ban <name> [reason]` (persistent by device id),
`/unban <name|deviceId>`. `/who` lists online users for everyone.
Without `GM_CODE_SHA256` set, GM is disabled entirely.

## Protocol

JSON over WebSocket. Client: `hello {deviceId, name}`, `chat {text}`,
`ping`. Server: `welcome {name, presence, users, history}`,
`chat {id, name, text, ts, gm}`, `presence {count, users}`,
`gm {action, enabled}`, `system {text}`, `error {code, text}`,
`pong`. See `src/chat_logic.js` header.

## Later

Guilds (roster/channel per guild in the same DO pattern), report/block,
verified identity via Play Games, message persistence beyond 50.
