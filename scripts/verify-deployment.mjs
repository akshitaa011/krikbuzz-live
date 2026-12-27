/**
 * End-to-end live deployment verification script for Krikbuzz Live.
 * Usage:
 *   node scripts/verify-deployment.mjs https://your-service.onrender.com
 *   node scripts/verify-deployment.mjs http://localhost:4000
 */
import assert from 'node:assert/strict';
import { WebSocket } from '../server/node_modules/ws/wrapper.mjs';

const rawBase = process.argv[2] || process.env.TARGET_URL || 'http://localhost:4000';
const baseUrl = rawBase.replace(/\/+$/, '');
const wsBaseUrl = baseUrl.replace(/^http/i, 'ws');

async function jsonReq(path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

function waitForLiveBall(ws, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for live ball')), timeoutMs);
    const onMsg = (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'ball' && !msg.isReplay) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

function waitForSynced(ws, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for synced event')), timeoutMs);
    const replayed = [];
    const onMsg = (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'ball') replayed.push(msg.seq);
      if (msg.type === 'synced') {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve({ synced: msg, replayed });
      }
    };
    ws.on('message', onMsg);
  });
}

async function run() {
  console.log(`\nVerifying Krikbuzz Live deployment at: ${baseUrl}\n`);

  // 1. Health & Web UI
  const health = await jsonReq('/api/health');
  assert.equal(health.status, 200, 'health HTTP status');
  assert.equal(health.data.status, 'ok', 'health status ok');
  const uiRes = await fetch(`${baseUrl}/`);
  assert.equal(uiRes.status, 200, 'web UI HTTP status');
  const uiHtml = await uiRes.text();
  assert.ok(uiHtml.includes('id="root"'), 'web UI HTML root missing');
  console.log(`✓ [1/7] Health & Web UI OK (pubsub=${health.data.pubsubMode}, ai=${health.data.ai?.provider})`);

  // 2. Signup & login
  const email = `verify.${Date.now()}@example.com`;
  const password = 'VerifyPass!2026';
  const signup = await jsonReq('/api/auth/signup', {
    method: 'POST',
    body: { email, password, name: 'DeployVerify' },
  });
  assert.equal(signup.status, 201, `signup failed: ${signup.status}`);
  assert.equal(signup.data.user.role, 'fan', 'public signup must be fan');

  const login = await jsonReq('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  assert.equal(login.status, 200, 'login failed');
  const token = login.data.token;
  const me = await jsonReq('/api/auth/me', { token });
  assert.equal(me.status, 200, 'auth/me failed');
  console.log(`✓ [2/7] Signup, login, and Bearer /api/auth/me OK (${email})`);

  // 3. Two WebSocket sessions receiving the same live ball update
  const ws1 = new WebSocket(`${wsBaseUrl}/ws?matchId=demo`);
  const ws2 = new WebSocket(`${wsBaseUrl}/ws?matchId=demo`);
  const [sync1, sync2] = await Promise.all([waitForSynced(ws1), waitForSynced(ws2)]);
  assert.ok(sync1.synced.scoreboard, 'synced event must include scoreboard');
  const [ball1, ball2] = await Promise.all([waitForLiveBall(ws1), waitForLiveBall(ws2)]);
  assert.equal(ball1.seq, ball2.seq, 'both WS sessions must receive identical ball seq');
  ws1.close();
  ws2.close();
  console.log(`✓ [3/7] Two concurrent WS sessions synced & received identical live ball #${ball1.seq}`);

  // 4. Reconnect replay from since = ball1.seq - 2
  const replaySince = Math.max(0, ball1.seq - 2);
  const wsReplay = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=${replaySince}`);
  const replayRes = await waitForSynced(wsReplay);
  wsReplay.close();
  assert.ok(replayRes.replayed.length >= 2, `expected at least 2 replayed balls, got ${replayRes.replayed.length}`);
  assert.equal(replayRes.replayed[0], replaySince + 1, 'replay must start strictly after since seq');
  for (let i = 1; i < replayRes.replayed.length; i++) {
    assert.ok(replayRes.replayed[i] > replayRes.replayed[i - 1], 'replayed balls must be strictly ascending');
  }
  assert.ok(replayRes.synced.scoreboard, 'reconnected synced payload must include authoritative scoreboard');
  console.log(`✓ [4/7] Reconnect replay OK (since=${replaySince} -> [${replayRes.replayed.join(', ')}] + scoreboard)`);

  // 5. Predictions window validation & leaderboard
  const matchRes = await jsonReq('/api/matches/demo');
  assert.equal(matchRes.status, 200);
  const openPred = matchRes.data.scoreboard?.openPrediction;
  if (openPred) {
    const pRes = await jsonReq('/api/matches/demo/predictions', {
      method: 'POST',
      token,
      body: { innings: openPred.innings, over: openPred.over, bucket: '6-10' },
    });
    assert.ok([201, 409].includes(pRes.status), `unexpected prediction status: ${pRes.status}`);
    if (pRes.status === 201) {
      const dupRes = await jsonReq('/api/matches/demo/predictions', {
        method: 'POST',
        token,
        body: { innings: openPred.innings, over: openPred.over, bucket: '0-5' },
      });
      assert.equal(dupRes.status, 409, 'duplicate prediction must be rejected with 409');
    }
  }
  const lb = await jsonReq('/api/matches/demo/leaderboard');
  assert.equal(lb.status, 200);
  assert.ok(Array.isArray(lb.data.leaderboard));
  console.log(`✓ [5/7] Predictions & leaderboard OK (open=${openPred?.label || 'none'}, rows=${lb.data.leaderboard.length})`);

  // 6. Chat moderation (422) & rate limit (5/10s -> 429)
  // Send the 5 window-filling requests concurrently so live LLM moderation latency doesn't outlast the 10s window
  const modBlock = await jsonReq('/api/matches/demo/chat', {
    method: 'POST',
    token,
    body: { text: 'you are a stupid asshole' },
  });
  assert.equal(modBlock.status, 422, `expected 422 moderation block, got ${modBlock.status}`);

  const cleanCheers = await Promise.all(
    [1, 2, 3, 4].map((i) =>
      jsonReq('/api/matches/demo/chat', {
        method: 'POST',
        token,
        body: { text: `What a great shot! Go team #${i}` },
      })
    )
  );
  cleanCheers.forEach((ok, idx) => {
    assert.equal(ok.status, 201, `expected 201 on chat #${idx + 1}, got ${ok.status}`);
  });

  const rl = await jsonReq('/api/matches/demo/chat', {
    method: 'POST',
    token,
    body: { text: 'Brilliant bowling from Bumrah!' },
  });
  assert.equal(rl.status, 429, `expected 429 rate limit, got ${rl.status}`);
  console.log('✓ [6/7] Chat AI moderation (422) & sliding-window rate limit (429) OK');

  // 7. Grounded Ask the Match & out-of-scope refusal
  const askGood = await jsonReq('/api/matches/demo/ask', {
    method: 'POST',
    body: { question: 'Who is the top scorer?' },
  });
  assert.equal(askGood.status, 200);
  assert.equal(askGood.data.refused, false);
  assert.equal(typeof askGood.data.answer, 'string');

  const askRefuse = await jsonReq('/api/matches/demo/ask', {
    method: 'POST',
    body: { question: 'What is the weather forecast today?' },
  });
  assert.equal(askRefuse.status, 200);
  assert.equal(askRefuse.data.refused, true);
  console.log(`✓ [7/7] Ask the Match grounded & refusal OK (engine=${askGood.data.engine})`);

  console.log('\nAll automated live checks passed!');
  console.log(`Manual persistence check: restart/redeploy the service, then confirm login works for "${email}".\n`);
}

run().catch((err) => {
  console.error('\nVerification FAILED:', err.message);
  process.exit(1);
});
