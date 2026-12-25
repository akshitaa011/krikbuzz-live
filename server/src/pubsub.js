import { EventEmitter } from 'node:events';
import Redis from 'ioredis';

const CHANNEL_PREFIX = 'krikbuzz:match:';

/**
 * In-memory pub/sub bus (single instance default or shared test bus for multi-hub tests).
 */
export class MemoryPubSub {
  constructor() {
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(200);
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

  async close() {
    this.emitter.removeAllListeners();
  }
}

/**
 * Redis pub/sub bus for horizontal WebSocket hub scaling across multiple instances (G1).
 */
export class RedisPubSub {
  constructor(redisUrl) {
    this.mode = 'redis';
    this.pub = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: true });
    this.sub = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: true });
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

  async close() {
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }
}

export async function createPubSub(redisUrl = '') {
  if (redisUrl) {
    const redisBus = new RedisPubSub(redisUrl);
    try {
      await redisBus.connect();
      return redisBus;
    } catch (err) {
      console.warn(`[pubsub] Redis unavailable (${err.message}), falling back to in-memory bus`);
      await redisBus.close().catch(() => {});
    }
  }
  return new MemoryPubSub();
}
