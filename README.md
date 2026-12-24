# Wakefall world chat server

Cloudflare Worker + one Durable Object room (`world`) serving WebSocket
chat for Wakefall. Guest identity only for now: the client sends a stable
device id + character name in a `hello` handshake. No passwords, no
accounts. Play Games sign-in later replaces the guest id with a verified
identity at the same handshake.

Features: world channel broadcast, last-50 message history for joiners,
presence count, join/leave notices, per-guest rate limiting (5 messages /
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

## Protocol

JSON over WebSocket. Client: `hello {deviceId, name}`, `chat {text}`,
`ping`. Server: `welcome {name, presence, history}`, `chat {id, name,
text, ts}`, `presence {count}`, `system {text}`, `error {code, text}`,
`pong`. See `src/chat_logic.js` header.

## Later

Guilds (roster/channel per guild in the same DO pattern), report/block,
verified identity via Play Games, message persistence beyond 50.

Cloudflare Workers Builds is connected to this repository (main, npx wrangler deploy).
