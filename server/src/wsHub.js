import { WebSocketServer, WebSocket } from 'ws';
import { URL } from 'node:url';
import { computeScoreboard } from './cricket.js';

/**
 * WebSocket Hub with race-free, paginated replay-before-live delivery and pub/sub fan-out.
 *
 * Replay guarantee (for reconnecting clients):
 * 1. Register client state in room with `replaying = true` and a live buffer queue.
 * 2. Paginate through ALL persisted balls with `seq > since` ordered ASC by `seq`.
 * 3. Emit every replayed ball strictly in ascending order while recording `lastSentSeq`.
 * 4. Drain buffered live balls, skipping any `seq <= lastSentSeq` to prevent duplicates.
 * 5. Emit `synced` with the authoritative current scoreboard and switch `replaying = false`.
 */
export function createWsHub({ server, db, pubsub, instanceId = 'hub-1', replayBatchSize = 1000 }) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const rooms = new Map(); // matchId -> Set<ClientState>
  const roomUnsubs = new Map(); // matchId -> unsubscribe fn

  async function ensureRoomSubscription(matchId) {
    if (roomUnsubs.has(matchId)) return;
    const unsub = await pubsub.subscribe(matchId, (payload) => {
      deliverLocal(matchId, payload);
    });
    roomUnsubs.set(matchId, unsub);
  }

  function deliverLocal(matchId, payload) {
    const room = rooms.get(matchId);
    if (!room || room.size === 0) return;
    const encoded = JSON.stringify(payload);
    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (payload.type === 'ball') {
        if (client.replaying) {
          client.buffer.push(payload);
          continue;
        }
        if (typeof payload.seq === 'number' && payload.seq <= client.lastSentSeq) {
          continue;
        }
        client.lastSentSeq = payload.seq;
      } else if (client.replaying) {
        // Keep non-ball events (commentary, chat, leaderboard) ordered after replay finishes
        client.buffer.push(payload);
        continue;
      }
      safeSend(client.ws, encoded);
    }
  }

  function safeSend(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(typeof data === 'string' ? data : JSON.stringify(data));
      } catch {
        // Ignore broken pipe; close handler cleans up
      }
    }
  }

  async function broadcast(matchId, payload) {
    await pubsub.publish(matchId, payload);
  }

  function sendReplay(client, matchId, sinceSeq) {
    client.replaying = true;
    client.buffer = [];
    const safeSince = Number.isFinite(sinceSeq) && sinceSeq >= 0 ? Math.floor(sinceSeq) : 0;
    const batchSize = Math.min(5000, Math.max(1, Number(replayBatchSize) || 1000));
    client.lastSentSeq = Math.max(client.lastSentSeq, safeSince);

    let cursor = safeSince;
    let replayedCount = 0;

    // Paginate through ALL missed balls in strict ascending order (no 5,000-ball cap)
    while (client.ws.readyState === WebSocket.OPEN) {
      const batch = db.getBallsSince(matchId, cursor, batchSize);
      if (batch.length === 0) break;

      for (const ball of batch) {
        if (client.ws.readyState !== WebSocket.OPEN) break;
        cursor = ball.seq;
        if (ball.seq <= client.lastSentSeq) continue;
        client.lastSentSeq = ball.seq;
        replayedCount += 1;
        safeSend(client.ws, {
          type: 'ball',
          matchId,
          seq: ball.seq,
          isReplay: true,
          ...ball,
        });
      }

      if (batch.length < batchSize) break;
    }

    // Drain events buffered during DB replay while deduplicating seq
    const pending = client.buffer;
    client.buffer = [];
    client.replaying = false;

    for (const evt of pending) {
      if (client.ws.readyState !== WebSocket.OPEN) break;
      if (evt.type === 'ball') {
        if (typeof evt.seq === 'number' && evt.seq <= client.lastSentSeq) continue;
        client.lastSentSeq = evt.seq;
      }
      safeSend(client.ws, evt);
    }

    const match = db.getMatchById(matchId);
    const scoreboard = match
      ? computeScoreboard(match, db.getBallsForCycle(matchId, match.currentCycle), match.currentCycle)
      : null;

    safeSend(client.ws, {
      type: 'synced',
      matchId,
      lastSeq: client.lastSentSeq,
      replayedCount,
      scoreboard,
      instanceId,
    });
  }

  wss.on('connection', async (ws, req) => {
    const parsedUrl = new URL(req.url || '/ws', 'http://localhost');
    const matchId = parsedUrl.searchParams.get('matchId') || 'demo';
    const sinceParam = parsedUrl.searchParams.get('since');
    const hasSince = sinceParam !== null && sinceParam !== '';
    const sinceSeq = hasSince ? Math.max(0, Math.floor(Number(sinceParam) || 0)) : 0;

    if (!db.getMatchById(matchId)) {
      safeSend(ws, { type: 'error', message: `Match '${matchId}' not found` });
      ws.close(1008, 'Match not found');
      return;
    }

    const client = {
      ws,
      matchId,
      isAlive: true,
      replaying: true,
      lastSentSeq: sinceSeq,
      buffer: [],
    };

    if (!rooms.has(matchId)) {
      rooms.set(matchId, new Set());
    }
    rooms.get(matchId).add(client);

    try {
      await ensureRoomSubscription(matchId);
    } catch (err) {
      console.error('[wsHub] pubsub subscribe failed:', err.message);
    }

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'ping') {
          safeSend(ws, { type: 'pong', ts: Date.now() });
        } else if (msg.type === 'sync') {
          const reqSince = Number(msg.since);
          if (Number.isFinite(reqSince) && reqSince >= 0) {
            sendReplay(client, matchId, reqSince);
          }
        }
      } catch {
        // Ignore non-JSON client frames
      }
    });

    const cleanup = () => {
      const room = rooms.get(matchId);
      if (room) {
        room.delete(client);
        if (room.size === 0) {
          rooms.delete(matchId);
          const unsub = roomUnsubs.get(matchId);
          if (unsub) {
            roomUnsubs.delete(matchId);
            Promise.resolve(unsub()).catch(() => {});
          }
        }
      }
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);

    // Replay missed balls before opening live stream.
    // If client explicitly passed ?since=<seq>, replay strictly after <seq>.
    // If client omitted ?since, replay from 0 so even fresh test clients see ordered history + live balls.
    // To keep initial payload fast for huge histories, cap fresh implicit replay at last 60 balls unless since was supplied.
    let effectiveSince = sinceSeq;
    if (!hasSince) {
      const match = db.getMatchById(matchId);
      const maxSeq = match?.lastSeq ?? 0;
      effectiveSince = Math.max(0, maxSeq - 60);
    }

    sendReplay(client, matchId, effectiveSince);
  });

  // Heartbeat to detect dropped mobile connections
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const client of room) {
        if (!client.isAlive) {
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
    }
  }, 30000);
  heartbeat.unref?.();

  function getStats() {
    let totalClients = 0;
    const perMatch = {};
    for (const [matchId, room] of rooms.entries()) {
      perMatch[matchId] = room.size;
      totalClients += room.size;
    }
    return {
      instanceId,
      pubsubMode: pubsub.mode,
      totalClients,
      perMatch,
    };
  }

  async function close() {
    clearInterval(heartbeat);
    for (const unsub of roomUnsubs.values()) {
      await Promise.resolve(unsub()).catch(() => {});
    }
    roomUnsubs.clear();
    await new Promise((resolve) => wss.close(resolve));
  }

  return { wss, broadcast, getStats, close };
}
