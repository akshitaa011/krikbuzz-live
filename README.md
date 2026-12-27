# Krikbuzz Live 🏏

A real-time, mobile-first cricket match centre built to keep fans synced to the ball: sub-second WebSocket fan-out, race-free paginated reconnect replay (`?since=<seq>`), live over predictions & leaderboard, AI-moderated rate-limited fan chat, strictly grounded AI commentary & **"Ask the match"** Q&A, innings summary highlights, offline PWA scorecard, wicket notifications, and voice Q&A.

- **Live Deployment (Railway)**: https://krikbuzz-live-production-a6c169aa.up.railway.app
- **Architecture, Diagram & Trade-offs**: [ARCHITECTURE.md](ARCHITECTURE.md)

---

## Feature Status

| Area | Requirement | Status | Notes |
| --- | --- | --- | --- |
| **M1** | Auth & server-enforced roles (`fan` / `admin`) | ✅ Live | `scrypt` password hashing, HMAC-SHA256 Bearer JWT, DB role check on every protected request; public signup forces `fan`. |
| **M2** | Sequenced live feed & accurate scoreboard | ✅ Live | Monotonic `seq` per match across looping cycles, legal-ball-only overs (`X.Y`), CRR/RRR, extras, FOW, SQLite WAL persistence. |
| **M3** | Realtime fan-out (<1s) & reconnect replay | ✅ Live | Cursor-paginated replay before live handoff (no cap), deduplicated live buffer, authoritative `scoreboard` on `synced`, 50-client WS test `<1s`. |
| **M4** | Predictions & live leaderboard | ✅ Live | Strictly next unstarted over of active innings, locked on first ball (`409`), unique per fan/over (`409`), `10` exact / `3` adjacent / `0` miss, live WS leaderboard. |
| **M5** | Fan chat (realtime, 5/10s, AI moderation `422`) | ✅ Live | WS broadcast, Redis atomic Lua sliding-window `5 msgs / 10s` (`429`), rule + Gemini JSON-mode moderation (`422`). |
| **M6** | AI commentary & grounded "Ask the Match" | ✅ Live | Non-blocking ball-data-only commentary (Gemini `gemini-2.5-flash`), `MatchFacts`-grounded Q&A, out-of-scope refusals, post-generation numeric verifier, `429` cooldown fallback. |
| **M7** | Responsive mobile UI & accessibility | ✅ Live | Mobile bottom nav + desktop 2-col layout, skeletons, empty/error states, ARIA roles/`aria-live`, keyboard navigation, tabular numerals. |
| **G1** | Multi-instance WS hub with Redis pub/sub | ✅ Ready | `RedisPubSub` (`ioredis`) + `REQUIRE_REDIS=true` fail-fast + shared Lua rate limiter + `docker-compose.yml` + real Redis CI integration test. Deployed with 1 app replica + Redis (SQLite persistence limit documented in `ARCHITECTURE.md`). |
| **G2** | AI innings summary (3 highlights) | ✅ Live | Automatically generated & broadcast via WS at the end of each innings. |
| **Bonus** | Offline PWA scorecard | ✅ Live | `manifest.webmanifest` + `sw.js` + `localStorage` fallback snapshot. |
| **Bonus** | Wicket push notifications | ⚠️ Partial | In-app wicket toast + Browser `Notification` API when tab/SW is open (requires browser Allow permission; no server-side VAPID Web Push when tab is closed). |
| **Bonus** | Voice "Ask the Match" | ✅ Live | Web Speech API (`SpeechRecognition`) mic input with auto-submit (Chrome/Edge). |

---

## Test Logins

- **Fan account**: Use the **Sign In → Sign Up** modal on the live app (or `POST /api/auth/signup`) with any email/password (`min 6 chars`) — accounts are created instantly with role `fan` and persisted on the server volume.
- **Admin account (for `POST /api/matches/:id/simulate`)**: For security, production admin credentials are **never committed** to this repository. Configure `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` locally (or in Railway/Render environment variables) — in local dev, omitting `ADMIN_PASSWORD` generates and logs a one-time random password at startup. (Evaluators testing against the hosted instance can request the seeded admin password or run the full RBAC test locally via `npm test`.)

---

## AI Usage Log

### Development Tooling
- **Google Antigravity (Gemini models)** was used to scaffold, iterate, write automated tests, debug TLS/Gemini model compatibility (`gemini-2.0-flash` `404` → `gemini-2.5-flash` with `thinkingBudget: 0`), harden concurrency/lease fencing, configure Docker/CI/Railway deployment, and draft documentation.
- **Code review iterations** caught and fixed: uncapped paginated replay, scoreboard sync on reconnect, continuous `<3s` cycle reset cadence, strict prediction window enforcement, ball-only commentary prompt isolation, production secret enforcement, Redis fail-fast + `noeviction`, and atomic DB-backed leader lease + fencing validation.

### Runtime AI Integration
- **Provider**: Google Gemini (`gemini-2.5-flash`) with `thinkingConfig: { thinkingBudget: 0 }` and JSON mode (`responseMimeType: "application/json"`) for moderation, Q&A, and innings summaries. Also supports `GROQ_API_KEY` and `OPENROUTER_API_KEY`.
- **Guardrails**:
  - Ball commentary receives only individual delivery fields (never scoreboard totals).
  - "Ask the Match" answers strictly from computed `MatchFacts` JSON, refuses out-of-scope questions, and runs `verifyNumbersGrounded()` on LLM output to reject invented numbers.
  - Chat moderation layers fast deterministic regex rules ahead of Gemini classification to block abuse/harassment/spam with HTTP `422`.
  - Background simulator skips LLM calls when `0` WS clients are connected and backs off on HTTP `429` (`120s`) using a grounded deterministic fallback so live play never stalls.

---

## Quick Start

### 1. Install dependencies
```bash
cd server && npm install
cd ../client && npm install
```

### 2. Configure environment (required for production / live LLM)
Copy `.env.example` to `.env` and set:
- **LLM API key** (`GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`) — primary engine for live commentary, Q&A, innings summaries, and subtle toxicity moderation (Gemini defaults to `gemini-2.5-flash`). If a provider is unavailable or rate-limited (HTTP `429`), the server automatically backs off and falls back to its strictly grounded deterministic engine so live matches never stall.
- **Admin credentials**: Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` (in production, `ADMIN_PASSWORD` and `JWT_SECRET` are strictly required and the server refuses to boot without them; in local dev, an ephemeral random admin password is generated if unset and logged once at startup).
- **Redis (`REDIS_URL`)**: Enables multi-instance WebSocket fan-out **and** shared atomic sliding-window chat rate limiting across instances.

### 3. Run in development
```bash
# Terminal 1 — API + WebSocket Hub + Ball Simulator (http://localhost:4000)
cd server && npm run dev

# Terminal 2 — Mobile-first React client (http://localhost:5173)
cd client && npm run dev
```

### 4. Production / Single-Port Build
```bash
cd client && npm run build
cd ../server && npm start
# Opens full app + API + WS at http://localhost:4000
```

### 5. Run Tests
```bash
npm test
```
Runs:
- `tests/unit.test.js` — Auth hashing/JWT tampering, legal-ball/overs/run-rate math, bucket scoring, numeric hallucination guardrail, Q&A grounding/refusals, moderation
- `tests/hub-scaling.test.js` — **G1**: 2 independent WebSocket hubs synchronized over a shared pub/sub bus
- `tests/contract.test.js` — Full contract + **50 concurrent WebSocket clients receiving every ball in <1s** + reconnect replay + predictions + chat 422/429 + admin RBAC + grounded Q&A

### 6. Multi-Instance Redis Scaling (G1) & Deployment
```bash
docker compose up --build
# Runs nginx (8080) -> hub-1 + hub-2 synced via Redis pub/sub & shared rate limiting
```
- **Render Blueprint (`render.yaml`)**: Provisions a persistent disk mounted at `/var/data` (`DB_PATH=/var/data/krikbuzz.db`, `numInstances: 1`) so user accounts, balls, predictions, and chat survive restarts/redeploys, plus a managed Redis-compatible `keyvalue` service (`krikbuzz-redis`, private network only, `noeviction`) wired into `REDIS_URL` with `REQUIRE_REDIS=true` (fail-fast startup if Redis is unavailable). The ball simulator uses a **single atomic DB-backed leader lease + monotonic fencing token** (`matches.leader_owner`, `leader_expires_at`, `leader_fence` updated inside one `BEGIN IMMEDIATE` transaction), so there is zero cross-system race window with Redis and full durability across Redis restarts. *(To scale horizontally across 2+ web instances on Render, move persistent storage from SQLite to managed PostgreSQL.)*
- **Live deployment verification (`scripts/verify-deployment.mjs`)**: Run `npm run verify:deploy -- https://your-service.onrender.com` after deploying to verify health, signup/login, two concurrent WS sessions receiving identical live balls, reconnect replay + synced scoreboard, predictions/leaderboard, chat `422` moderation, and `429` rate limiting.
- **CI (`.github/workflows/ci.yml`)**: Runs `npm test` (unit, 2-hub scaling + leader lock, and 50-client WS contract tests) and `npm run build` on Node 24 for every push to `main` and pull request.

---

## API & WebSocket Contract

| Endpoint | Auth | Notes |
| --- | --- | --- |
| `GET /api/health` | Public | Returns `{ "status": "ok", instanceId, pubsubMode, ai, ws }` |
| `POST /api/auth/signup` | Public | `{ email, password, name }` → `201 { token, user }` (always role `fan`) |
| `POST /api/auth/login` | Public | `{ email, password }` → `200 { token, user }` |
| `GET /api/auth/me` | Bearer | Returns authoritative server-side user & role |
| `GET /api/matches` | Public | Lists matches (`demo` always live) with computed scoreboard |
| `GET /api/matches/:id` | Public | Match details, scoreboard, recent balls, innings summaries |
| `GET /api/matches/:id/balls?since=<seq>` | Public | `{ "balls": [...] }` every ball strictly after `seq`, ASC |
| `WS /ws?matchId=<id>&since=<seq>` | Public | Replays missed balls in order **before** live stream; every ball has `"type": "ball"` & increasing integer `"seq"` |
| `GET /api/matches/:id/predictions` | Bearer | User's predictions + currently open over |
| `POST /api/matches/:id/predictions` | Bearer | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`). Locked once over starts (`409`); unique per fan/over (`409`). Exact = `10 pts`, adjacent = `3 pts`. |
| `GET /api/matches/:id/leaderboard` | Public | Live ranked leaderboard |
| `GET /api/matches/:id/chat` | Public | Recent chat history |
| `POST /api/matches/:id/chat` | Bearer | `{ text }`. Sliding window `5 msgs / 10s` (`429`); AI moderation blocks abuse (`422`). |
| `POST /api/matches/:id/ask` | Public / Bearer | `{ question }` → `{ answer, grounded, refused, sources }` |
| `POST /api/matches/:id/simulate` | **Admin only** | `401` unauth, `403` fan, `201` admin. Accepts optional `{ runs, wicket, extraType, count }`. |

---

## Architecture & Walkthrough Answers

### 1. How a reconnecting fan gets missed balls (zero gaps, zero duplicates)
Every delivery is persisted to SQLite inside a `BEGIN IMMEDIATE` transaction with a **strictly monotonically increasing `seq`** per match (even across looped demo cycles). When a fan reconnects to `/ws?matchId=<id>&since=<lastSeq>`:
1. The hub registers the socket in the match room with `replaying = true` and a per-client `buffer` queue **before** reading the database.
2. It **paginates through every missed ball** using cursor batches (`balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT batchSize`) until the final page is exhausted — no 5,000-ball truncation cap.
3. It streams every replayed ball strictly in order, updating `client.lastSentSeq`.
4. Any live event that arrived over pub/sub *during* step 2 was buffered; now the hub drains the buffer, dropping any ball with `seq <= lastSentSeq`.
5. Finally it flips `replaying = false` and emits `{ type: "synced", lastSeq, replayedCount, scoreboard }` with the authoritative current scoreboard so the client stays exact immediately.

Because buffering starts before the DB read and deduplication compares `seq <= lastSentSeq`, there is **no race window** where a ball can be dropped or delivered twice.

### 2. How we stop the AI from inventing stats
1. **Ball-only non-blocking commentary**: Commentary is generated *after* the ball is saved and broadcast over WS, strictly from the individual delivery JSON (`seq`, `innings`, `over`, `batter`, `bowler`, `runs`, `totalRuns`, `extraType`, `wicket`, `dismissal`, `badge`) — no scoreboard totals or external stats are passed in.
2. **Structured facts grounding (`buildMatchFacts`)**: "Ask the match" never sees open-ended web text — only a computed JSON snapshot derived directly from persisted deliveries.
3. **Hard refusal guardrails**: Out-of-scope questions (weather, pitch, toss, career stats, future predictions, unrelated trivia) are explicitly refused (`refused: true`).
4. **Post-generation numeric verifier (`verifyNumbersGrounded`)**: Every numeric token in the LLM's draft answer is checked against the serialized `MatchFacts` JSON. If any ungrounded number appears, the response is rejected and replaced by the strictly grounded deterministic answer.

### 3. What breaks first at 100,000 concurrent fans (and how to scale it)
1. **Single Node process file descriptors / memory / event-loop serialization**: A single WS process serializing JSON 100,000 times per ball (~150KB/s × 100k ≈ 15GB/s bursts) saturates CPU and NIC bandwidth first.
   - **Fix**: Pre-serialize each ball payload **once** per room (`deliverLocal`), run horizontally scaled stateless WS gateway nodes behind L4/L7 load balancing using **Redis Pub/Sub** (and Redis-backed atomic Lua sliding-window rate limiting so chat limits are shared across nodes) — already wired in `server/src/pubsub.js` + `docker-compose.yml`! For true 100k+ scale, use a regional fan-out tree (uWebSockets/Go/Rust gateways + CDN-cached `/balls?since=` REST catch-up).
2. **SQLite write lock & single-file contention**: SQLite WAL mode is great for a local single-node demo and contract tests, but multi-node writes require a shared primary database.
   - **Fix**: Migrate persistent storage to **PostgreSQL** (with read replicas for leaderboard/scorecard/history) + **Redis Streams / Sorted Set** hot cache holding recent balls for instant sub-millisecond reconnect replay without hammering Postgres during a mass mobile network blip.
3. **AI commentary / chat moderation burst cost**: 100k fans sending chat or asking "Ask the match" concurrently will hit LLM RPM/TPM limits and spike latency.
   - **Fix**: Cache `MatchFacts` & frequent Q&A answers in Redis keyed by `(matchId, lastSeq)`, generate ball commentary **once per ball** on a background worker queue (with zero-viewer skip and `429` cooldown backoff), shard fan chat into rooms, and put deterministic rule-based moderation + Redis rate limiting at the API edge before calling any LLM.

---

## Bonus Features Included
- **Offline PWA Scorecard**: `manifest.webmanifest` + Service Worker (`sw.js`) + `localStorage` snapshot cache so fans retain the last known scorecard offline and seamlessly catch up on reconnect.
- **Wicket Push Notifications**: Browser Notification API alerts + instant in-app wicket toast banner whenever a wicket falls.
- **Voice "Ask the Match"**: Microphone button powered by Web Speech API (`SpeechRecognition`) with automatic submission.
- **G1 Multi-Instance Hub Scaling**: Redis pub/sub adapter + `docker-compose.yml` + `nginx.conf` + automated 2-hub sync test.
- **G2 AI Innings Summary**: Automatically generates and broadcasts a 3-highlight summary whenever an innings ends.
