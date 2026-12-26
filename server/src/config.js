import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serverRoot, '..');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvFile(path.join(repoRoot, '.env'));
loadEnvFile(path.join(serverRoot, '.env'));

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';

// Use explicit secret in env; in dev/test generate an ephemeral warning or stable dev fallback only outside prod.
const jwtSecret =
  process.env.JWT_SECRET ||
  (isProd
    ? (() => {
        throw new Error('JWT_SECRET must be set in production');
      })()
    : crypto.createHash('sha256').update(`krikbuzz-dev-${repoRoot}`).digest('hex'));

const adminPasswordGenerated = !process.env.ADMIN_PASSWORD;
const adminPassword =
  process.env.ADMIN_PASSWORD ||
  (isProd
    ? (() => {
        throw new Error('ADMIN_PASSWORD must be set in production');
      })()
    : crypto.randomBytes(12).toString('base64url'));

const rawDbPath = process.env.DB_PATH || path.join(serverRoot, 'data', 'krikbuzz.db');
const dbPath = path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(serverRoot, rawDbPath);

export const config = {
  nodeEnv,
  isProd,
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || '0.0.0.0',
  instanceId: process.env.INSTANCE_ID || `hub-${crypto.randomBytes(3).toString('hex')}`,
  dbPath,
  jwtSecret,
  tokenTtlSeconds: Number(process.env.TOKEN_TTL_SECONDS || 60 * 60 * 24 * 7),
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@krikbuzz.local').toLowerCase(),
  adminPassword,
  adminPasswordGenerated,
  adminName: process.env.ADMIN_NAME || 'Match Admin',
  ballIntervalMs: Math.max(500, Number(process.env.BALL_INTERVAL_MS || 2500)),
  enableSimulator: process.env.ENABLE_SIMULATOR !== 'false',
  redisUrl: process.env.REDIS_URL || '',
  requireRedis: process.env.REQUIRE_REDIS === 'true' || (isProd && Boolean(process.env.REDIS_URL)),
  clientDistDir: path.join(repoRoot, 'client', 'dist'),
  ai: {
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    groqApiKey: process.env.GROQ_API_KEY || '',
    groqModel: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
    openRouterApiKey: process.env.OPENROUTER_API_KEY || '',
    openRouterModel: process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.1-8b-instruct:free',
  },
};
