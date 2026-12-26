import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from '../server/node_modules/ws/wrapper.mjs';
import { config } from '../server/src/config.js';
import { createDatabase } from '../server/src/db.js';
import { MemoryPubSub } from '../server/src/pubsub.js';
import { createWsHub } from '../server/src/wsHub.js';
import { createMatchSimulator } from '../server/src/simulator.js';
import { createApp } from '../server/src/app.js';

async function startTestServer() {
  const db = createDatabase(':memory:');
  const pubsub = new MemoryPubSub();
  const server = http.createServer();
  const wsHub = createWsHub({ server, db, pubsub, instanceId: 'test-hub', replayBatchSize: 2 });
  const simulator = createMatchSimulator({ db, wsHub, intervalMs: 60_000, autoStartMatchId: 'demo' });
  const app = createApp({ db, wsHub, simulator, pubsub });
  server.on('request', app);

  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    db,
    wsHub,
    simulator,
    async stop() {
      simulator.stop();
      await wsHub.close();
      await pubsub.close();
      await new Promise((r) => server.close(r));
      db.close();
    },
  };
}

async function apiJson(url, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data, headers: res.headers };
}

test('full contract: auth/roles, 50-client WS fan-out (<1s), replay, predictions, chat rate limit & moderation, grounded AI', async () => {
  const srv = await startTestServer();
  try {
    // 1. Health contract
    const health = await apiJson(`${srv.baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');

    // 2. Auth & RBAC contract (public signup cannot escalate to admin!)
    const signup = await apiJson(`${srv.baseUrl}/api/auth/signup`, {
      method: 'POST',
      body: { email: 'virat.fan@example.com', password: 'Password123', name: 'Aarav', role: 'admin' },
    });
    assert.equal(signup.status, 201);
    assert.ok(signup.data.token);
    assert.equal(signup.data.user.role, 'fan');
    const fanToken = signup.data.token;

    const login = await apiJson(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'virat.fan@example.com', password: 'Password123' },
    });
    assert.equal(login.status, 200);
    assert.ok(login.data.token);

    // Admin login
    const adminLogin = await apiJson(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: config.adminEmail, password: config.adminPassword },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.user.role, 'admin');
    const adminToken = adminLogin.data.token;

    // 3. Simulate endpoint is admin-only
    assert.equal((await apiJson(`${srv.baseUrl}/api/matches/demo/simulate`, { method: 'POST' })).status, 401);
    assert.equal(
      (await apiJson(`${srv.baseUrl}/api/matches/demo/simulate`, { method: 'POST', token: fanToken })).status,
      403
    );

    // 4. Predictions: reject future over (over 5) and future innings (innings 2) before over 1 starts!
    const futureOverPred = await apiJson(`${srv.baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 5, bucket: '6-10' },
    });
    assert.equal(futureOverPred.status, 409);
    assert.equal(futureOverPred.data.code, 'INVALID_PREDICTION_WINDOW');

    const futureInningsPred = await apiJson(`${srv.baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      token: fanToken,
      body: { innings: 2, over: 1, bucket: '6-10' },
    });
    assert.equal(futureInningsPred.status, 409);
    assert.equal(futureInningsPred.data.code, 'INVALID_PREDICTION_WINDOW');

    // Predictions before over 1 starts + duplicate check
    const pred1 = await apiJson(`${srv.baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '6-10' },
    });
    assert.equal(pred1.status, 201);

    const dupPred = await apiJson(`${srv.baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '11+' },
    });
    assert.equal(dupPred.status, 409);

    // 5. Connect 50 concurrent WebSocket clients!
    const clients = [];
    const receivedByClient = Array.from({ length: 50 }, () => []);
    await Promise.all(
      Array.from({ length: 50 }, (_, idx) => {
        return new Promise((resolve, reject) => {
          const ws = new WebSocket(`${srv.wsUrl}?matchId=demo&since=0`);
          clients.push(ws);
          ws.on('message', (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.type === 'ball') {
              receivedByClient[idx].push({ seq: msg.seq, receivedAt: Date.now() });
            } else if (msg.type === 'synced') {
              resolve();
            }
          });
          ws.on('error', reject);
        });
      })
    );

    // Simulate 1st ball (4 runs) via admin API and verify ALL 50 clients receive it within 1s!
    const t0 = Date.now();
    const sim1 = await apiJson(`${srv.baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      token: adminToken,
      body: { runs: 4 },
    });
    assert.equal(sim1.status, 201);
    assert.equal(sim1.data.ball.seq, 1);

    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('50-client fan-out exceeded 1s')), 1000);
      const check = setInterval(() => {
        if (receivedByClient.every((arr) => arr.some((x) => x.seq === 1))) {
          clearTimeout(deadline);
          clearInterval(check);
          resolve();
        }
      }, 10);
    });
    const fanOutMs = Date.now() - t0;
    assert.ok(fanOutMs < 1000, `50-client fan-out took ${fanOutMs}ms`);

    // 6. Prediction for over 1 must now be LOCKED (over started!)
    const lockedPred = await apiJson(`${srv.baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '0-5' },
    });
    assert.equal(lockedPred.status, 409);

    // Complete over 1 (5 more legal balls scoring 1,0,2,0,1 -> total 8 runs => bucket 6-10 => 10 pts!)
    for (const r of [1, 0, 2, 0, 1]) {
      await apiJson(`${srv.baseUrl}/api/matches/demo/simulate`, {
        method: 'POST',
        token: adminToken,
        body: { runs: r },
      });
    }

    // Verify leaderboard scored exact prediction = 10 points!
    const lb = await apiJson(`${srv.baseUrl}/api/matches/demo/leaderboard`);
    assert.equal(lb.status, 200);
    assert.equal(lb.data.leaderboard.length, 1);
    assert.equal(lb.data.leaderboard[0].points, 10);
    assert.equal(lb.data.leaderboard[0].exactHits, 1);

    // 7. REST replay contract: GET /api/matches/demo/balls?since=2 -> seq [3,4,5,6]
    const sinceRes = await apiJson(`${srv.baseUrl}/api/matches/demo/balls?since=2`);
    assert.equal(sinceRes.status, 200);
    assert.deepEqual(
      sinceRes.data.balls.map((b) => b.seq),
      [3, 4, 5, 6]
    );
    // Explicit pagination check
    const page1 = await apiJson(`${srv.baseUrl}/api/matches/demo/balls?since=0&limit=2`);
    assert.equal(page1.data.balls.length, 2);
    assert.equal(page1.data.hasMore, true);
    assert.equal(page1.data.nextSince, 2);

    // 8. WebSocket reconnect replay contract: paginated batchSize=2 still replays ALL [3,4,5,6] in order + scoreboard on synced!
    const replayedSeqs = [];
    let syncedMsg = null;
    const reconnectWs = new WebSocket(`${srv.wsUrl}?matchId=demo&since=2`);
    await new Promise((resolve) => {
      reconnectWs.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'ball') replayedSeqs.push(msg.seq);
        if (msg.type === 'synced') {
          syncedMsg = msg;
          resolve();
        }
      });
    });
    assert.deepEqual(replayedSeqs, [3, 4, 5, 6]);
    assert.equal(syncedMsg.replayedCount, 4);
    assert.ok(syncedMsg.scoreboard, 'synced message must include authoritative scoreboard');
    assert.equal(syncedMsg.scoreboard.runs, 8);
    assert.equal(syncedMsg.scoreboard.overs, '1.0');

    // Trigger live ball seq 7 and verify it arrives after replay
    const wait7 = new Promise((resolve) => {
      reconnectWs.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'ball' && msg.seq === 7) resolve(msg);
      });
    });
    await apiJson(`${srv.baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      token: adminToken,
      body: { runs: 6 },
    });
    const ball7 = await wait7;
    assert.equal(ball7.seq, 7);
    assert.equal(ball7.isReplay, false);
    reconnectWs.close();

    // 9. Matches list contract
    const matchesRes = await apiJson(`${srv.baseUrl}/api/matches`);
    assert.equal(matchesRes.status, 200);
    assert.ok(matchesRes.data.matches.some((m) => m.id === 'demo'));

    // 10. Grounded Ask the Match contract
    const askGood = await apiJson(`${srv.baseUrl}/api/matches/demo/ask`, {
      method: 'POST',
      body: { question: 'Who is the top scorer?' },
    });
    assert.equal(askGood.status, 200);
    assert.equal(typeof askGood.data.answer, 'string');
    assert.equal(askGood.data.refused, false);

    const askOut = await apiJson(`${srv.baseUrl}/api/matches/demo/ask`, {
      method: 'POST',
      body: { question: 'What is the weather and pitch report?' },
    });
    assert.equal(askOut.status, 200);
    assert.equal(askOut.data.refused, true);

    // 11. Fan chat AI moderation (422) & rate limit (5 msgs / 10s -> 6th returns 429)
    const modBlocked = await apiJson(`${srv.baseUrl}/api/matches/demo/chat`, {
      method: 'POST',
      token: fanToken,
      body: { text: 'you are a stupid asshole' },
    });
    assert.equal(modBlocked.status, 422);

    // Send 4 more valid messages (total 5 inside 10s window including the blocked attempt)
    for (let i = 1; i <= 4; i++) {
      const ok = await apiJson(`${srv.baseUrl}/api/matches/demo/chat`, {
        method: 'POST',
        token: fanToken,
        body: { text: `Go India! cheer #${i}` },
      });
      assert.equal(ok.status, 201);
    }

    const rateLimited = await apiJson(`${srv.baseUrl}/api/matches/demo/chat`, {
      method: 'POST',
      token: fanToken,
      body: { text: 'One message too fast!' },
    });
    assert.equal(rateLimited.status, 429);

    for (const ws of clients) ws.close();
  } finally {
    await srv.stop();
  }
});
