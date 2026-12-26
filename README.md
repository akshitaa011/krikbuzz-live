# Krikbuzz Live 🏏

A real-time, mobile-first cricket match centre built to keep fans synced to the ball: sub-second WebSocket fan-out, race-free reconnect replay (`?since=<seq>`), live over predictions & leaderboard, AI-moderated rate-limited fan chat, strictly grounded AI commentary & **"Ask the match"** Q&A, innings summary highlights, offline PWA scorecard, wicket push notifications, and voice Q&A.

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
