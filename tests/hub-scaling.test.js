import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from '../server/node_modules/ws/wrapper.mjs';
import { createDatabase } from '../server/src/db.js';
import { MemoryPubSub, createPubSub } from '../server/src/pubsub.js';
import { createWsHub } from '../server/src/wsHub.js';
import { createMatchSimulator } from '../server/src/simulator.js';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });
}

function waitForBall(ws, targetSeq, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for seq ${targetSeq}`)), timeoutMs);
    const onMsg = (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'ball' && msg.seq === targetSeq) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

test('G1 scaling: 2 WebSocket hub instances stay in sync via shared pub/sub bus', async () => {
  const db = createDatabase(':memory:');
  const sharedBus = new MemoryPubSub(); // Drop-in substitute for RedisPubSub

  const serverA = http.createServer();
  const serverB = http.createServer();
  const hubA = createWsHub({ server: serverA, db, pubsub: sharedBus, instanceId: 'hub-A' });
  const hubB = createWsHub({ server: serverB, db, pubsub: sharedBus, instanceId: 'hub-B' });

  const portA = await listen(serverA);
  const portB = await listen(serverB);

  const simA = createMatchSimulator({ db, wsHub: hubA, intervalMs: 60000, autoStartMatchId: 'demo' });

  const wsA = new WebSocket(`ws://127.0.0.1:${portA}/ws?matchId=demo&since=0`);
  const wsB = new WebSocket(`ws://127.0.0.1:${portB}/ws?matchId=demo&since=0`);

  await Promise.all([
    new Promise((r) => wsA.once('open', r)),
    new Promise((r) => wsB.once('open', r)),
  ]);

  // Simulate ball on hub A; BOTH client A (on hub A) and client B (on hub B) must receive it fast!
  const pA = waitForBall(wsA, 1);
  const pB = waitForBall(wsB, 1);
  const started = Date.now();
  await simA.simulateBall('demo', { runs: 6 });

  const [msgA, msgB] = await Promise.all([pA, pB]);
  const elapsed = Date.now() - started;

  assert.equal(msgA.seq, 1);
  assert.equal(msgB.seq, 1);
  assert.equal(msgB.runs, 6);
  assert.ok(elapsed < 1000, `Cross-hub fan-out took ${elapsed}ms (>1000ms)`);

  // Shared rate limiter enforces 5 messages / 10s globally across both hubs
  const rlKey = 'chat:demo:shared-user';
  for (let i = 0; i < 5; i++) {
    const r = await sharedBus.checkRateLimit(rlKey, 5, 10_000);
    assert.equal(r.allowed, true);
  }
  const blocked = await sharedBus.checkRateLimit(rlKey, 5, 10_000);
  assert.equal(blocked.allowed, false);

  wsA.close();
  wsB.close();
  await hubA.close();
  await hubB.close();
  serverA.close();
  serverB.close();
  await sharedBus.close();
  db.close();
});

test('production Redis guardrail: fails fast when Redis is required but missing/unavailable', async () => {
  await assert.rejects(
    () => createPubSub('', { requireRedis: true }),
    /REDIS_URL is required/
  );
  await assert.rejects(
    () => createPubSub('redis://127.0.0.1:1', { requireRedis: true }),
    /Redis is required in production/
  );
});

test('distributed simulator leader lock: only one instance generates deliveries, standby fails over cleanly', async () => {
  const db = createDatabase(':memory:');
  const sharedBus = new MemoryPubSub();
  const noopHub = {
    broadcast: async () => {},
    getStats: () => ({ perMatch: {} }),
  };

  const sim1 = createMatchSimulator({
    db,
    wsHub: noopHub,
    pubsub: sharedBus,
    ownerId: 'hub-1',
    intervalMs: 60_000,
    leaderLockTtlMs: 1000,
    autoStartMatchId: 'demo',
  });
  const sim2 = createMatchSimulator({
    db,
    wsHub: noopHub,
    pubsub: sharedBus,
    ownerId: 'hub-2',
    intervalMs: 60_000,
    leaderLockTtlMs: 1000,
    autoStartMatchId: 'demo',
  });

  // Both instances tick simultaneously; only hub-1 should acquire the lease and advance seq by 1
  await Promise.all([sim1.tick(), sim2.tick()]);
  assert.equal(sim1.getIsLeader(), true);
  assert.equal(sim2.getIsLeader(), false);
  const staleFence = sim1.getFencingToken();
  assert.equal(staleFence, 1);
  assert.equal(db.getMatchById('demo').lastSeq, 1);
  assert.equal(db.getMatchById('demo').leaderFence, 1);

  // Subsequent concurrent tick still produces exactly 1 more ball (no duplicate/double speed)
  await sim1.tick();
  await sim2.tick();
  assert.equal(db.getMatchById('demo').lastSeq, 2);

  // Graceful shutdown releases lock so standby hub-2 immediately takes over with higher fencing token
  await sim1.stop();
  await sim2.tick();
  assert.equal(sim2.getIsLeader(), true);
  assert.equal(sim2.getFencingToken(), 2);
  assert.equal(db.getMatchById('demo').lastSeq, 3);
  assert.equal(db.getMatchById('demo').leaderFence, 2);

  // Fencing protection: if paused old leader (hub-1) wakes up with expired token 1, DB rejects the write!
  await assert.rejects(
    () => sim1.simulateBall('demo', { runs: 6 }, { fencingToken: staleFence }),
    (err) => err.code === 'STALE_LEADER'
  );
  assert.equal(db.getMatchById('demo').lastSeq, 3);

  await sim2.stop();
  await sharedBus.close();
  db.close();
});

test('fencing token activation closes race window BEFORE new leader writes a ball', async () => {
  const db = createDatabase(':memory:');
  const sharedBus = new MemoryPubSub();
  const noopHub = {
    broadcast: async () => {},
    getStats: () => ({ perMatch: {} }),
  };

  // hub-1 acquires lease and allocates durable fence token 1 from DB
  const lock1 = await sharedBus.acquireLeaderLock('simulator:demo', 'hub-1', 40);
  assert.equal(lock1.acquired, true);
  assert.equal(lock1.isNewLease, true);
  const fence1 = db.allocateLeaderFence('demo');
  assert.equal(fence1, 1);
  const sim1 = createMatchSimulator({ db, wsHub: noopHub, pubsub: sharedBus, ownerId: 'hub-1', autoStartMatchId: 'demo' });
  await sim1.simulateBall('demo', { runs: 1 }, { fencingToken: fence1 });
  assert.equal(db.getMatchById('demo').lastSeq, 1);
  assert.equal(db.getMatchById('demo').leaderFence, 1);

  // Wait for hub-1's lease to expire
  await new Promise((r) => setTimeout(r, 60));

  // hub-2 acquires lease and allocates durable fence token 2 from DB WITHOUT writing any ball yet
  const lock2 = await sharedBus.acquireLeaderLock('simulator:demo', 'hub-2', 5000);
  assert.equal(lock2.acquired, true);
  assert.equal(lock2.isNewLease, true);
  const fence2 = db.allocateLeaderFence('demo');
  assert.equal(fence2, 2);
  assert.equal(db.getMatchById('demo').leaderFence, 2);
  assert.equal(db.getMatchById('demo').lastSeq, 1); // no new ball written yet!

  // Old leader hub-1 resumes and tries to write using token 1 -> MUST be rejected immediately!
  await assert.rejects(
    () => sim1.simulateBall('demo', { runs: 6 }, { fencingToken: fence1 }),
    (err) => err.code === 'STALE_LEADER'
  );
  assert.equal(db.getMatchById('demo').lastSeq, 1);

  // Stale activation attempt with token 1 must also be rejected
  assert.throws(
    () => db.activateLeaderFence('demo', fence1),
    (err) => err.code === 'STALE_LEADER'
  );

  await sharedBus.close();
  db.close();
});

test('durable DB fencing token survives complete Redis state loss / restart', async () => {
  const db = createDatabase(':memory:');
  const noopHub = {
    broadcast: async () => {},
    getStats: () => ({ perMatch: {} }),
  };

  // Pre-seed DB with leader_fence = 5 (simulating 5 prior leader elections)
  db.activateLeaderFence('demo', 5);
  assert.equal(db.getMatchById('demo').leaderFence, 5);

  // Simulate brand-new empty Redis instance after a crash/restart
  const freshBusAfterRestart = new MemoryPubSub();
  const sim = createMatchSimulator({
    db,
    wsHub: noopHub,
    pubsub: freshBusAfterRestart,
    ownerId: 'hub-restarted',
    intervalMs: 60_000,
    autoStartMatchId: 'demo',
  });

  // Newly elected leader gets durable token 6 from DB (NOT 1!) and writes cleanly
  await sim.tick();
  assert.equal(sim.getIsLeader(), true);
  assert.equal(sim.getFencingToken(), 6);
  assert.equal(db.getMatchById('demo').leaderFence, 6);
  assert.equal(db.getMatchById('demo').lastSeq, 1);

  // Any pre-restart leader holding token 5 is still rejected
  await assert.rejects(
    () => sim.simulateBall('demo', { runs: 4 }, { fencingToken: 5 }),
    (err) => err.code === 'STALE_LEADER'
  );
  assert.equal(db.getMatchById('demo').lastSeq, 1);

  await sim.stop();
  await freshBusAfterRestart.close();
  db.close();
});
