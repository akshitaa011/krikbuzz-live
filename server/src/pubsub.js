import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import Redis from 'ioredis';

const CHANNEL_PREFIX = 'krikbuzz:match:';
const RATE_LIMIT_PREFIX = 'krikbuzz:rl:';
const LEADER_LOCK_PREFIX = 'krikbuzz:leader:';

// Atomic sliding-window rate limiter script for Redis (shared across all hub instances)
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local maxReq = tonumber(ARGV[3])
local member = ARGV[4]
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
if count >= maxReq then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestTs = tonumber(oldest[2]) or now
  local retryMs = math.max(100, window - (now - oldestTs))
  return {0, 0, retryMs}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, maxReq - count - 1, 0}
`;

// Atomic leader lease acquire/renew script (Redis coordinates lease ownership only;
// the durable monotonic fencing token is allocated atomically by the database so
// Redis restarts or key loss can never reset the fence below the DB value).
// Returns { acquired (1|0), isNewLease (1|0) }.
const ACQUIRE_LEADER_LUA = `
local lockKey = KEYS[1]
local owner = ARGV[1]
local ttl = tonumber(ARGV[2])
local current = redis.call('GET', lockKey)
if not current then
  redis.call('SET', lockKey, owner, 'PX', ttl)
  return {1, 1}
end
if current == owner then
  redis.call('PEXPIRE', lockKey, ttl)
  return {1, 0}
end
return {0, 0}
`;

// Atomic leader release script (only the current owner can release)
const RELEASE_LEADER_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/**
 * In-memory pub/sub bus (single instance default or shared test bus for multi-hub tests).
 */
export class MemoryPubSub {
  constructor() {
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(200);
    this.rateBuckets = new Map();
    this.leaderLocks = new Map();
    this.mode = 'memory';
  }

  async publish(matchId, payload) {
    const channel = `${CHANNEL_PREFIX}${matchId}`;
    this.emitter.emit(channel, JSON.stringify(payload));
  }

  async subscribe(matchId, handler) {
    const channel = `${CHANNEL_PREFIX}${matchId}`;
    const listener = (raw) => {
      try {
        handler(JSON.parse(raw));
      } catch {
        // Ignore malformed payloads
      }
    };
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  async checkRateLimit(key, maxRequests, windowMs) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = this.rateBuckets.get(key) || [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= maxRequests) {
      this.rateBuckets.set(key, active);
      const oldest = active[0];
      const retryAfterMs = Math.max(100, windowMs - (now - oldest));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    active.push(now);
    this.rateBuckets.set(key, active);
    return {
      allowed: true,
      remaining: maxRequests - active.length,
      retryAfterSeconds: 0,
    };
  }

  async acquireLeaderLock(lockKey, ownerId, ttlMs = 10_000) {
    const now = Date.now();
    const existing = this.leaderLocks.get(lockKey);
    if (!existing || existing.expiresAt <= now) {
      this.leaderLocks.set(lockKey, { ownerId, expiresAt: now + ttlMs });
      return { acquired: true, isNewLease: true };
    }
    if (existing.ownerId === ownerId) {
      existing.expiresAt = now + ttlMs;
      return { acquired: true, isNewLease: false };
    }
    return { acquired: false, isNewLease: false };
  }

  async releaseLeaderLock(lockKey, ownerId) {
    const existing = this.leaderLocks.get(lockKey);
    if (existing && existing.ownerId === ownerId) {
      this.leaderLocks.delete(lockKey);
      return true;
    }
    return false;
  }

  async close() {
    this.emitter.removeAllListeners();
    this.rateBuckets.clear();
    this.leaderLocks.clear();
  }
}

/**
 * Redis pub/sub bus for horizontal WebSocket hub scaling across multiple instances (G1).
 */
export class RedisPubSub {
  constructor(redisUrl) {
    this.mode = 'redis';
    this.pub = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      connectTimeout: 4000,
      retryStrategy: (times) => (times > 2 ? null : Math.min(times * 200, 1000)),
    });
    this.sub = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      connectTimeout: 4000,
      retryStrategy: (times) => (times > 2 ? null : Math.min(times * 200, 1000)),
    });
    this.pub.on('error', (err) => {
      this.lastError = err;
    });
    this.sub.on('error', (err) => {
      this.lastError = err;
    });
    this.handlers = new Map();
    this.sub.on('message', (channel, raw) => {
      const set = this.handlers.get(channel);
      if (!set || set.size === 0) return;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      for (const fn of set) fn(parsed);
    });
  }

  async connect() {
    await Promise.all([this.pub.connect(), this.sub.connect()]);
  }

  async publish(matchId, payload) {
    await this.pub.publish(`${CHANNEL_PREFIX}${matchId}`, JSON.stringify(payload));
  }

  async subscribe(matchId, handler) {
    const channel = `${CHANNEL_PREFIX}${matchId}`;
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
      await this.sub.subscribe(channel);
    }
    set.add(handler);
    return async () => {
      set.delete(handler);
      if (set.size === 0) {
        this.handlers.delete(channel);
        await this.sub.unsubscribe(channel);
      }
    };
  }

  async checkRateLimit(key, maxRequests, windowMs) {
    const now = Date.now();
    const member = `${now}-${crypto.randomBytes(4).toString('hex')}`;
    const [allowed, remaining, retryAfterMs] = await this.pub.eval(
      SLIDING_WINDOW_LUA,
      1,
      `${RATE_LIMIT_PREFIX}${key}`,
      now,
      windowMs,
      maxRequests,
      member
    );
    return {
      allowed: Number(allowed) === 1,
      remaining: Number(remaining) || 0,
      retryAfterSeconds: Number(retryAfterMs) > 0 ? Math.ceil(Number(retryAfterMs) / 1000) : 0,
    };
  }

  async acquireLeaderLock(lockKey, ownerId, ttlMs = 10_000) {
    const res = await this.pub.eval(
      ACQUIRE_LEADER_LUA,
      1,
      `${LEADER_LOCK_PREFIX}${lockKey}`,
      ownerId,
      ttlMs
    );
    return {
      acquired: Number(res?.[0]) === 1,
      isNewLease: Number(res?.[1]) === 1,
    };
  }

  async releaseLeaderLock(lockKey, ownerId) {
    const released = await this.pub.eval(
      RELEASE_LEADER_LUA,
      1,
      `${LEADER_LOCK_PREFIX}${lockKey}`,
      ownerId
    );
    return Number(released) === 1;
  }

  async close() {
    const closeClient = (c) => (c.status === 'ready' ? c.quit() : Promise.resolve(c.disconnect()));
    await Promise.allSettled([closeClient(this.pub), closeClient(this.sub)]);
  }
}

export async function createPubSub(redisUrl = '', { requireRedis = false } = {}) {
  if (!redisUrl) {
    if (requireRedis) {
      throw new Error('REDIS_URL is required when REQUIRE_REDIS=true');
    }
    return new MemoryPubSub();
  }

  const redisBus = new RedisPubSub(redisUrl);
  try {
    await redisBus.connect();
    return redisBus;
  } catch (err) {
    await redisBus.close().catch(() => {});
    if (requireRedis) {
      throw new Error(`Redis is required in production but unavailable: ${err.message}`);
    }
    console.warn(`[pubsub] Redis unavailable (${err.message}), falling back to in-memory bus`);
    return new MemoryPubSub();
  }
}
