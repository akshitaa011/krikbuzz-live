import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { createAuthMiddleware, sanitizeUser, signToken, verifyPassword } from './auth.js';
import { PREDICTION_BUCKETS, buildMatchFacts, computeScoreboard } from './cricket.js';
import { answerMatchQuestion, getAiProviderInfo, moderateChatMessage } from './ai.js';

export function createApp({ db, wsHub, simulator, pubsub }) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));

  const { optionalAuth, requireAuth, requireRole } = createAuthMiddleware((id) => db.getUserById(id));
  const checkSharedRateLimit = (key, max, windowMs) =>
    pubsub?.checkRateLimit
      ? pubsub.checkRateLimit(key, max, windowMs)
      : Promise.resolve({ allowed: true, remaining: max, retryAfterSeconds: 0 });

  function getMatchAndScoreboard(matchId) {
    const match = db.getMatchById(matchId);
    if (!match) return null;
    const cycleBalls = db.getBallsForCycle(matchId, match.currentCycle);
    const scoreboard = computeScoreboard(match, cycleBalls, match.currentCycle);
    return { match, cycleBalls, scoreboard };
  }

  // Health
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      instanceId: config.instanceId,
      pubsubMode: pubsub?.mode || 'memory',
      ai: getAiProviderInfo(),
      ws: wsHub?.getStats?.() || null,
      timestamp: new Date().toISOString(),
    });
  });

  // Auth
  app.post('/api/auth/signup', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const name = String(req.body?.name || '').trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Valid email is required.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    if (name.length < 2 || name.length > 50) {
      return res.status(400).json({ error: 'Name must be between 2 and 50 characters.' });
    }
    if (db.getUserByEmail(email)) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    // Server strictly enforces 'fan' role on public signup
    const row = db.createUser({ email, password, name, role: 'fan' });
    const user = sanitizeUser(row);
    const token = signToken(user);
    return res.status(201).json({ token, user });
  });

  app.post('/api/auth/login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    const row = db.getUserByEmail(email);
    if (!row || !verifyPassword(password, row.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const user = sanitizeUser(row);
    const token = signToken(user);
    return res.json({ token, user });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  // Matches
  app.get('/api/matches', (_req, res) => {
    const matches = db.getAllMatches().map((m) => {
      const cycleBalls = db.getBallsForCycle(m.id, m.currentCycle);
      const scoreboard = computeScoreboard(m, cycleBalls, m.currentCycle);
      return {
        ...m,
        scoreboard,
      };
    });
    res.json({ matches });
  });

  app.get('/api/matches/:id', (req, res) => {
    const data = getMatchAndScoreboard(req.params.id);
    if (!data) return res.status(404).json({ error: 'Match not found' });
    const recentBalls = db.getRecentBalls(req.params.id, 60);
    const inningsSummaries = db.getInningsSummaries(req.params.id, data.match.currentCycle);
    res.json({
      match: data.match,
      scoreboard: data.scoreboard,
      recentBalls,
      inningsSummaries,
    });
  });

  // Required contract: GET /api/matches/:id/balls?since=<seq> -> { "balls": [...] }
  app.get('/api/matches/:id/balls', (req, res) => {
    const match = db.getMatchById(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    const sinceRaw = req.query.since;
    const since = sinceRaw !== undefined && sinceRaw !== '' ? Number(sinceRaw) : 0;
    if (!Number.isFinite(since) || since < 0) {
      return res.status(400).json({ error: 'Query param "since" must be a non-negative integer.' });
    }
    const safeSince = Math.floor(since);
    if (req.query.limit !== undefined && req.query.limit !== '') {
      const requestedLimit = Number(req.query.limit);
      if (!Number.isFinite(requestedLimit) || requestedLimit < 1) {
        return res.status(400).json({ error: 'Query param "limit" must be a positive integer.' });
      }
      const pageSize = Math.min(5000, Math.floor(requestedLimit));
      const rows = db.getBallsSince(req.params.id, safeSince, pageSize + 1);
      const hasMore = rows.length > pageSize;
      const balls = hasMore ? rows.slice(0, pageSize) : rows;
      const nextSince = balls.length > 0 ? balls[balls.length - 1].seq : safeSince;
      return res.json({ balls, hasMore, nextSince });
    }
    // No limit param: paginate internally so contract always returns EVERY ball after seq
    const balls = db.getAllBallsSince(req.params.id, safeSince, 1000);
    const nextSince = balls.length > 0 ? balls[balls.length - 1].seq : safeSince;
    return res.json({ balls, hasMore: false, nextSince });
  });

  // Predictions
  app.get('/api/matches/:id/predictions', requireAuth, (req, res) => {
    const data = getMatchAndScoreboard(req.params.id);
    if (!data) return res.status(404).json({ error: 'Match not found' });
    const predictions = db.getUserPredictions(req.params.id, req.user.id);
    res.json({
      predictions,
      openPrediction: data.scoreboard.openPrediction,
      cycle: data.match.currentCycle,
    });
  });

  app.post('/api/matches/:id/predictions', requireAuth, (req, res) => {
    const data = getMatchAndScoreboard(req.params.id);
    if (!data) return res.status(404).json({ error: 'Match not found' });

    const innings = Number(req.body?.innings);
    const over = Number(req.body?.over);
    const bucket = String(req.body?.bucket || '').trim();

    if (![1, 2].includes(innings)) {
      return res.status(400).json({ error: 'innings must be 1 or 2.' });
    }
    if (!Number.isInteger(over) || over < 1 || over > data.match.oversPerInnings) {
      return res.status(400).json({
        error: `over must be an integer between 1 and ${data.match.oversPerInnings}.`,
      });
    }
    if (!PREDICTION_BUCKETS.includes(bucket)) {
      return res.status(400).json({
        error: `bucket must be one of: ${PREDICTION_BUCKETS.join(', ')}.`,
      });
    }

    const sb = data.scoreboard;
    // Strict server-side window enforcement:
    // 1. Only the currently active innings can accept predictions.
    // 2. Only the single NEXT upcoming (unstarted) over can accept predictions.
    // 3. Once the first ball of that over is bowled, predictions lock.
    const openPred = sb.openPrediction;
    if (sb.innings2Completed || !openPred) {
      return res.status(409).json({
        error: 'Predictions are currently closed because no upcoming over is open in the active innings.',
        code: 'OVER_LOCKED',
        openPrediction: null,
      });
    }

    const targetInn = innings === 2 ? sb.innings2 : sb.innings1;
    const overEntry = targetInn.overTotals.find((o) => o.over === over);
    const hasStarted = Boolean(overEntry && overEntry.balls && overEntry.balls.length > 0);
    const isPastInnings = innings === 1 && sb.innings1Completed;
    const isCompletedOver = Boolean(overEntry?.completed);
    const currentOverInTargetInn = Math.floor(targetInn.legalBalls / 6) + 1;
    const isPastOver = targetInn.legalBalls > 0 && over < currentOverInTargetInn;

    if (isPastInnings || hasStarted || isCompletedOver || isPastOver) {
      return res.status(409).json({
        error: `Predictions are locked for innings ${innings}, over ${over} because it has already started or finished.`,
        code: 'OVER_LOCKED',
        openPrediction: openPred,
      });
    }

    if (innings !== openPred.innings || over !== openPred.over) {
      return res.status(409).json({
        error: `Only the next upcoming over (${openPred.label}) in the active innings is open for predictions.`,
        code: 'INVALID_PREDICTION_WINDOW',
        openPrediction: openPred,
      });
    }

    try {
      const prediction = db.createPrediction({
        matchId: req.params.id,
        userId: req.user.id,
        cycle: data.match.currentCycle,
        innings,
        over,
        bucket,
      });
      return res.status(201).json({ prediction });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({
          error: `You already submitted a prediction for innings ${innings}, over ${over}.`,
          code: 'DUPLICATE_PREDICTION',
        });
      }
      throw err;
    }
  });

  // Leaderboard
  app.get('/api/matches/:id/leaderboard', (req, res) => {
    const match = db.getMatchById(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    const leaderboard = db.getLeaderboard(req.params.id);
    res.json({ leaderboard });
  });

  // Fan Chat
  app.get('/api/matches/:id/chat', (req, res) => {
    const match = db.getMatchById(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    const messages = db.getRecentChat(req.params.id, 60);
    res.json({ messages });
  });

  app.post('/api/matches/:id/chat', requireAuth, async (req, res) => {
    const match = db.getMatchById(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });

    const text = String(req.body?.text || '').trim();
    if (!text) {
      return res.status(400).json({ error: 'Chat message text is required.' });
    }

    // M5: 5 messages per 10 seconds per user (shared via Redis when configured)
    const rate = await checkSharedRateLimit(`chat:${req.params.id}:${req.user.id}`, 5, 10_000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({
        error: `Rate limit exceeded: max 5 messages per 10 seconds. Try again in ${rate.retryAfterSeconds}s.`,
        code: 'RATE_LIMITED',
        retryAfterSeconds: rate.retryAfterSeconds,
      });
    }

    // M5: AI moderation blocks abuse with HTTP 422
    const mod = await moderateChatMessage(text);
    if (!mod.allowed) {
      return res.status(422).json({
        error: mod.reason || 'Message blocked by AI moderation.',
        code: 'MODERATION_BLOCKED',
        reason: mod.reason,
      });
    }

    const message = db.createChatMessage({
      matchId: req.params.id,
      userId: req.user.id,
      userName: req.user.name,
      userRole: req.user.role,
      text,
    });

    await wsHub.broadcast(req.params.id, {
      type: 'chat',
      matchId: req.params.id,
      message,
    });

    return res.status(201).json({ message });
  });

  // M6(b): Ask the match (strictly grounded, never invents stats)
  app.post('/api/matches/:id/ask', optionalAuth, async (req, res) => {
    const data = getMatchAndScoreboard(req.params.id);
    if (!data) return res.status(404).json({ error: 'Match not found' });

    const question = String(req.body?.question || '').trim();
    if (!question) {
      return res.status(400).json({ error: 'Question is required.' });
    }
    if (question.length > 300) {
      return res.status(400).json({ error: 'Question must be 300 characters or fewer.' });
    }

    const limiterKey = req.user?.id || req.ip || 'anon';
    const rate = await checkSharedRateLimit(`ask:${limiterKey}`, 20, 60_000);
    if (!rate.allowed) {
      return res.status(429).json({
        error: `Too many questions. Please wait ${rate.retryAfterSeconds}s.`,
      });
    }

    const facts = buildMatchFacts(data.match, data.cycleBalls, data.match.currentCycle);
    const result = await answerMatchQuestion(question, facts);
    return res.json(result);
  });

  // Admin-only simulate endpoint
  app.post('/api/matches/:id/simulate', requireAuth, requireRole('admin'), async (req, res) => {
    const match = db.getMatchById(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });

    const rawCount = req.body?.count !== undefined ? Number(req.body.count) : 1;
    const count = Math.max(1, Math.min(20, Number.isFinite(rawCount) ? Math.floor(rawCount) : 1));
    const hasOverride =
      req.body &&
      (req.body.runs !== undefined ||
        req.body.wicket !== undefined ||
        req.body.extraType !== undefined ||
        req.body.extra !== undefined);

    const simulatedBalls = [];
    let lastScoreboard = null;
    for (let i = 0; i < count; i++) {
      const { ball, scoreboard } = await simulator.simulateBall(
        req.params.id,
        hasOverride ? req.body : null,
        { forceLlm: true }
      );
      simulatedBalls.push(ball);
      lastScoreboard = scoreboard;
    }

    return res.status(201).json({
      ball: simulatedBalls[simulatedBalls.length - 1],
      balls: simulatedBalls,
      scoreboard: lastScoreboard,
    });
  });

  // Serve built client in production / single-port run
  if (fs.existsSync(config.clientDistDir)) {
    app.use(express.static(config.clientDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
      res.sendFile(path.join(config.clientDistDir, 'index.html'));
    });
  }

  // Error handler
  app.use((err, _req, res, _next) => {
    console.error('[server] unhandled error:', err);
    if (res.headersSent) return;
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
