import http from 'node:http';
import { config } from './config.js';
import { createDatabase } from './db.js';
import { createPubSub } from './pubsub.js';
import { createWsHub } from './wsHub.js';
import { createMatchSimulator } from './simulator.js';
import { createApp } from './app.js';
import { getAiProviderInfo } from './ai.js';

async function main() {
  const db = createDatabase(config.dbPath);
  const pubsub = await createPubSub(config.redisUrl);
  const server = http.createServer();

  const wsHub = createWsHub({
    server,
    db,
    pubsub,
    instanceId: config.instanceId,
  });

  const simulator = createMatchSimulator({
    db,
    wsHub,
    intervalMs: config.ballIntervalMs,
    autoStartMatchId: 'demo',
  });

  const app = createApp({ db, wsHub, simulator, pubsub });
  server.on('request', app);

  server.listen(config.port, config.host, () => {
    const aiInfo = getAiProviderInfo();
    console.log(
      `[krikbuzz-live] ${config.instanceId} listening on http://${config.host}:${config.port} (ws: /ws, pubsub: ${pubsub.mode}, ai: ${aiInfo.provider})`
    );
    if (config.enableSimulator) {
      simulator.start();
      console.log(`[simulator] live demo match "demo" running every ${config.ballIntervalMs}ms`);
    }
  });

  const shutdown = async () => {
    simulator.stop();
    await wsHub.close();
    await pubsub.close();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[krikbuzz-live] fatal startup error:', err);
  process.exit(1);
});
