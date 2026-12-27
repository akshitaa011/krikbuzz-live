# Krikbuzz Live — Architecture

## System Diagram

```mermaid
flowchart LR
  subgraph Client["Mobile-First Web Client (React + Vite PWA)"]
    UI["Scoreboard, Feed, Predictions,\nLeaderboard, Fan Chat, Ask AI"]
    SW["Service Worker (sw.js)\n+ localStorage Snapshot"]
    WSClient["useMatchSocket\n(tracks lastSeq, auto-reconnect)"]
  end

  subgraph Edge["Railway Public Edge (HTTPS / WSS)"]
    Proxy["TLS Termination & Proxy"]
  end

  subgraph Server["Node 24 API + WS Hub + Simulator (krikbuzz-live)"]
    API["Express REST API\n(Auth, Matches, Predictions,\nChat, Ask, Admin Simulate)"]
    Hub["WebSocket Hub (/ws)\nBuffer -> Paginated Replay -> Live"]
    Sim["Ball Simulator (demo, 2.5s)\nAtomic DB Lease + Fence"]
    AI["AI Layer (Gemini 2.5 Flash)\nBall-Only Comm, Q&A Guardrails,\nModeration, 3-Highlight Summary"]
  end

  subgraph Data["Persistent & Distributed Stores"]
    SQLite[("SQLite (WAL)\n/var/data/krikbuzz.db\n(Persistent Volume)")]
    Redis[("Redis 8.2\nPub/Sub + Atomic Lua\nRate Limiter")]
  end

  Gemini["Gemini API\n(gemini-2.5-flash)"]

  UI <-->|REST + Bearer JWT| Proxy
  WSClient <-->|WSS /ws?matchId&since| Proxy
  SW -.->|Offline cache| UI
  Proxy <--> API
  Proxy <--> Hub

  API <--> SQLite
  API <-->|Atomic Lua 5/10s| Redis
  API -->|Moderation / Q&A| AI

  Sim -->|BEGIN IMMEDIATE\nlease + fence + seq| SQLite
  Sim -->|Publish ball / score / summary| Redis
  Sim -.->|Async non-blocking| AI

  Redis <-->|Subscribe krikbuzz:match:*| Hub
  Hub -->|Paginated catch-up| SQLite
  AI -.->|JSON mode + 429 backoff| Gemini
```

### Multi-Instance Scaling Topology (Docker Compose / Future Postgres)

```mermaid
flowchart LR
  LB["Nginx (least_conn)\n/ws Upgrade + HTTP"] --> H1["hub-1"]
  LB --> H2["hub-2"]
  H1 <--> Redis[("Redis Pub/Sub\n+ Sliding-Window RL")]
  H2 <--> Redis
  H1 <--> DB[("Shared Primary DB\n(Postgres in multi-node)")]
  H2 <--> DB
```

---

## Data Model (SQLite WAL — `server/src/db.js`)

| Table | Purpose | Key Columns & Constraints |
| --- | --- | --- |
| `users` | Auth accounts & server-enforced roles | `id PK`, `email UNIQUE`, `password_hash` (`scrypt` + random 16-byte salt), `name`, `role CHECK IN ('fan','admin')`, `created_at` |
| `matches` | Match metadata, cursor & simulator lease | `id PK` (`demo`, `ind-eng-2`), `team_a`, `team_b`, `overs_per_innings`, `status`, `current_cycle`, `last_seq`, `leader_owner`, `leader_expires_at`, `leader_fence` |
| `balls` | Append-only sequenced deliveries | `id PK`, `match_id FK`, `seq` (`UNIQUE(match_id, seq)`), `cycle`, `innings`, `over_number`, `ball_in_over`, `over_label`, `batter`, `non_striker`, `bowler`, `next_striker`, `next_non_striker`, `next_bowler`, `runs`, `total_runs`, `extra_type`, `wicket`, `dismissal`, `commentary`, `timestamp` — indexed on `(match_id, seq)` and `(match_id, cycle, seq)` |
| `predictions` | One prediction per fan per over | `id PK`, `match_id FK`, `user_id FK`, `cycle`, `innings`, `over_number`, `bucket CHECK IN ('0-5','6-10','11+')`, `actual_runs`, `actual_bucket`, `points`, `outcome`, `scored`, `created_at` — `UNIQUE(match_id, cycle, innings, over_number, user_id)` |
| `chat_messages` | Moderated fan chat history | `id PK`, `match_id FK`, `user_id FK`, `user_name`, `user_role`, `text`, `created_at` — indexed on `(match_id, created_at)` |
| `innings_summaries` | AI 3-highlight innings recaps | `id PK`, `match_id FK`, `cycle`, `innings`, `summary`, `highlights_json`, `created_at` — `UNIQUE(match_id, cycle, innings)` |

---

## Core Protocols

### 1. Zero-Gap, Zero-Duplicate WebSocket Replay (`server/src/wsHub.js`)
1. Client connects to `/ws?matchId=<id>&since=<lastSeq>`.
2. Server registers the socket in the match room with `replaying = true` and a live `buffer = []` **before** querying the database.
3. Server cursor-paginates **all** missed deliveries (`WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT 1000`) until exhausted — no fixed truncation cap.
4. Buffered live events arriving during replay are drained afterward, skipping any `seq <= lastSentSeq`.
5. Server emits `{ type: "synced", lastSeq, replayedCount, scoreboard }` (authoritative snapshot computed from persisted deliveries) and flips `replaying = false`.

### 2. Atomic Single-Authority Simulator Lease (`server/src/db.js`, `server/src/simulator.js`)
- `acquireSimulatorLease(matchId, ownerId, ttlMs)` runs in a single `BEGIN IMMEDIATE` transaction that checks/renews `leader_owner`, updates `leader_expires_at`, and monotonically increments `leader_fence` on every new lease.
- Both `recordBall()` and `advanceMatchCycle()` validate all three invariants inside `BEGIN IMMEDIATE` via `assertActiveLeaderLease()`:
  1. `leader_owner === expectedOwner`
  2. `leader_expires_at > now`
  3. `fencingToken === leader_fence`
- Because lease acquisition, fence allocation, and delivery writes all share the same transactional DB (no Redis-to-DB round-trip), expired leaders are rejected even before another instance acquires the lease, and Redis restarts cannot reset the fence.

### 3. Strictly Grounded AI Pipeline (`server/src/ai.js`)
- **Commentary (M6a)**: Triggered fire-and-forget *after* the ball is saved and broadcast over WS, using only the single delivery JSON (`seq`, `innings`, `over`, `batter`, `bowler`, `runs`, `totalRuns`, `extraType`, `wicket`, `dismissal`, `badge`) — no scoreboard totals passed in.
- **Ask the Match (M6b)**: Computes `MatchFacts` strictly from persisted balls; blocks out-of-scope topics (weather, pitch, toss, career stats, future predictions) via hard refusal rules; checks every number in Gemini's draft output with `verifyNumbersGrounded()` and falls back safely if any ungrounded number appears.
- **Moderation (M5)**: Fast deterministic profanity/slur/harm/spam regex check first, followed by Gemini JSON-mode classification for subtle toxicity/harassment, returning HTTP `422` when blocked.
- **Resilience**: Zero-viewer LLM pause on background auto-simulation (saves quota when nobody is watching) + HTTP `429` cooldown backoff (`120s` for Gemini) with grounded deterministic fallback.

---

## Key Trade-Offs

| Decision | Why We Chose It | Trade-Off / Next Step |
| --- | --- | --- |
| **SQLite (WAL) on persistent volume** | Zero external DB setup for local dev/CI; atomic `BEGIN IMMEDIATE` transactions guarantee strict monotonic `seq` and lease fencing. | Single-writer / single-instance limit (`numInstances: 1` on Railway). Migrate to **PostgreSQL** (with read replicas + `SELECT ... FOR UPDATE`) before running 2+ web instances against shared data. |
| **Redis Pub/Sub + Lua Rate Limiter** | Cross-instance WS fan-out and atomic `5 msg / 10s` sliding-window limiting shared across nodes. `REQUIRE_REDIS=true` fails fast in production instead of silently degrading. | Pub/Sub is fire-and-forget (at-most-once); durability comes from SQLite + replay via `?since=<seq>`. At 100k+ fans, add a Redis Streams hot cache in front of DB replay. |
| **DB-backed lease instead of Redis lock** | Eliminates the cross-system race window and survives Redis restarts/key loss. | In a multi-node Postgres deployment, keep this same pattern inside Postgres (`matches` row lock) or use a dedicated single simulator worker process. |
| **Custom HMAC-SHA256 JWT + `scrypt`** | Zero extra auth dependencies, timing-safe signature verification, server re-reads role from DB on every protected request. | No refresh-token revocation list yet; add a token version / session table for instant global logout. |
| **Browser `Notification` API + in-app toast** | Works immediately on HTTPS without managing VAPID keys or push subscription storage. | Fires only while the tab/SW is open. Add Web Push (VAPID) + subscription persistence for background mobile alerts when the browser is closed. |
| **Grounded fallback on LLM outage / `429`** | Guarantees live commentary and Q&A never stall the match feed even under free-tier rate limits. | Fallback text is template-based rather than natural-language prose until quota recovers (exposed via `ai.coolingDown` on `/api/health`). |

---

## What Breaks First at 100,000 Concurrent Fans
1. **Single-node WS egress & CPU serialization**: Pre-serializing JSON once per room helps, but one Node process saturates file descriptors/NIC/CPU well below 100k active sockets. **Next**: stateless horizontally scaled WS gateways (Node cluster or uWebSockets/Go) behind L4/L7 load balancing with Redis Pub/Sub fan-out and CDN-cached `/balls?since=` catch-up.
2. **SQLite write lock & reconnect replay storm**: A mass cellular blip sends thousands of `?since=` queries at once. **Next**: PostgreSQL primary + read replicas + Redis Streams/Sorted Set holding recent deliveries.
3. **LLM rate limits & latency**: Per-user chat moderation and Q&A bursts will saturate Gemini free-tier RPM/TPM. **Next**: cache `MatchFacts` and popular Q&A answers in Redis keyed by `(matchId, lastSeq)`, generate ball commentary once per delivery on a worker queue, and shard chat into rooms.
