import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createDatabase } from '../server/src/db.js';
import { RedisPubSub } from '../server/src/pubsub.js';

const redisUrl = process.env.REDIS_URL || '';

test(
  'Redis integration: cross-instance pub/sub, atomic rate limiter, and fenced leader lock',
  { skip: !redisUrl ? 'Set REDIS_URL (e.g. redis://127.0.0.1:6379) to run real Redis integration tests' : false },
  async () => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const matchChannel = `itest-${suffix}`;
    const lockKey = `simulator:itest-${suffix}`;
    const rlKey = `chat:itest-${suffix}:u1`;

    const busA = new RedisPubSub(redisUrl);
    const busB = new RedisPubSub(redisUrl);
    const db = createDatabase(':memory:');

    try {
      await Promise.all([busA.connect(), busB.connect()]);

      // 1. Cross-instance pub/sub delivery (await subscription before publishing)
      let onBall;
      const received = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Redis pub/sub timed out')), 3000);
        onBall = (payload) => {
          clearTimeout(timer);
          resolve(payload);
        };
      });
      await busB.subscribe(matchChannel, onBall);
      await busA.publish(matchChannel, { type: 'ball', seq: 42, runs: 6 });
      const msg = await received;
      assert.equal(msg.seq, 42);
      assert.equal(msg.runs, 6);

      // 2. Atomic sliding-window rate limiter shared across both Redis clients (5 / 10s)
      for (let i = 0; i < 5; i++) {
        const client = i % 2 === 0 ? busA : busB;
        const r = await client.checkRateLimit(rlKey, 5, 10_000);
        assert.equal(r.allowed, true);
      }
      const blocked = await busB.checkRateLimit(rlKey, 5, 10_000);
      assert.equal(blocked.allowed, false);

      // 3. Atomic Redis lease + DB-backed durable monotonic fencing tokens (survives Redis data loss)
      db.activateLeaderFence('demo', 5); // simulate prior DB fence = 5

      const a1 = await busA.acquireLeaderLock(lockKey, 'hub-A', 2000);
      assert.equal(a1.acquired, true);
      assert.equal(a1.isNewLease, true);
      const fenceA = db.allocateLeaderFence('demo');
      assert.equal(fenceA, 6);

      const bDenied = await busB.acquireLeaderLock(lockKey, 'hub-B', 2000);
      assert.equal(bDenied.acquired, false);

      // Renewal reports isNewLease = false (keeps active DB fence token)
      const aRenew = await busA.acquireLeaderLock(lockKey, 'hub-A', 2000);
      assert.equal(aRenew.acquired, true);
      assert.equal(aRenew.isNewLease, false);

      // Wrong owner cannot release hub-A's lock
      const wrongRelease = await busB.releaseLeaderLock(lockKey, 'hub-B');
      assert.equal(wrongRelease, false);

      // Proper owner releases (simulating expiry or Redis restart clearing the lock key)
      const okRelease = await busA.releaseLeaderLock(lockKey, 'hub-A');
      assert.equal(okRelease, true);

      const b2 = await busB.acquireLeaderLock(lockKey, 'hub-B', 2000);
      assert.equal(b2.acquired, true);
      assert.equal(b2.isNewLease, true);
      const fenceB = db.allocateLeaderFence('demo');
      assert.equal(fenceB, 7);

      // Stale token from hub-A (6) is rejected by DB
      assert.throws(
        () => db.activateLeaderFence('demo', fenceA),
        (err) => err.code === 'STALE_LEADER'
      );

      await busB.releaseLeaderLock(lockKey, 'hub-B');
    } finally {
      await Promise.allSettled([busA.close(), busB.close()]);
      db.close();
    }
  }
);
