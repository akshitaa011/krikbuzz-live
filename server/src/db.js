import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { hashPassword } from './auth.js';

export function createDatabase(dbPath = config.dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('fan', 'admin')) DEFAULT 'fan',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      venue TEXT NOT NULL DEFAULT 'Wankhede Stadium, Mumbai',
      format TEXT NOT NULL DEFAULT 'T20 Blitz',
      overs_per_innings INTEGER NOT NULL DEFAULT 6,
      status TEXT NOT NULL DEFAULT 'live',
      current_cycle INTEGER NOT NULL DEFAULT 1,
      last_seq INTEGER NOT NULL DEFAULT 0,
      leader_owner TEXT,
      leader_expires_at INTEGER NOT NULL DEFAULT 0,
      leader_fence INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS balls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      cycle INTEGER NOT NULL DEFAULT 1,
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      ball_in_over INTEGER NOT NULL,
      over_label TEXT NOT NULL,
      batter TEXT NOT NULL,
      non_striker TEXT NOT NULL,
      bowler TEXT NOT NULL,
      next_striker TEXT NOT NULL,
      next_non_striker TEXT NOT NULL,
      next_bowler TEXT NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      total_runs INTEGER NOT NULL DEFAULT 0,
      extra_type TEXT,
      wicket INTEGER NOT NULL DEFAULT 0,
      dismissal TEXT,
      commentary TEXT,
      timestamp TEXT NOT NULL,
      UNIQUE(match_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
    CREATE INDEX IF NOT EXISTS idx_balls_match_cycle ON balls(match_id, cycle, seq);

    CREATE TABLE IF NOT EXISTS predictions (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cycle INTEGER NOT NULL DEFAULT 1,
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK(bucket IN ('0-5', '6-10', '11+')),
      actual_runs INTEGER,
      actual_bucket TEXT,
      points INTEGER,
      outcome TEXT,
      scored INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(match_id, cycle, innings, over_number, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_predictions_match_lookup ON predictions(match_id, cycle, innings, over_number);
    CREATE INDEX IF NOT EXISTS idx_predictions_user ON predictions(match_id, user_id);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_name TEXT NOT NULL,
      user_role TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_match_time ON chat_messages(match_id, created_at);

    CREATE TABLE IF NOT EXISTS innings_summaries (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      cycle INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      summary TEXT NOT NULL,
      highlights_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(match_id, cycle, innings)
    );
  `);

  // Safe migrations for existing SQLite files created before leader lease columns existed
  const matchCols = db.prepare('PRAGMA table_info(matches)').all();
  if (!matchCols.some((c) => c.name === 'leader_fence')) {
    db.exec('ALTER TABLE matches ADD COLUMN leader_fence INTEGER NOT NULL DEFAULT 0');
  }
  if (!matchCols.some((c) => c.name === 'leader_owner')) {
    db.exec('ALTER TABLE matches ADD COLUMN leader_owner TEXT');
  }
  if (!matchCols.some((c) => c.name === 'leader_expires_at')) {
    db.exec('ALTER TABLE matches ADD COLUMN leader_expires_at INTEGER NOT NULL DEFAULT 0');
  }

  function mapBallRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      matchId: row.match_id,
      seq: row.seq,
      cycle: row.cycle,
      innings: row.innings,
      overNumber: row.over_number,
      ballInOver: row.ball_in_over,
      overLabel: row.over_label,
      batter: row.batter,
      nonStriker: row.non_striker,
      bowler: row.bowler,
      nextStriker: row.next_striker,
      nextNonStriker: row.next_non_striker,
      nextBowler: row.next_bowler,
      runs: row.runs,
      totalRuns: row.total_runs,
      extraType: row.extra_type || null,
      wicket: Boolean(row.wicket),
      dismissal: row.dismissal || null,
      commentary: row.commentary || null,
      timestamp: row.timestamp,
    };
  }

  function mapMatchRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      teamA: row.team_a,
      teamB: row.team_b,
      venue: row.venue,
      format: row.format,
      oversPerInnings: row.overs_per_innings,
      status: row.status,
      currentCycle: row.current_cycle,
      lastSeq: row.last_seq,
      leaderOwner: row.leader_owner || null,
      leaderExpiresAt: Number(row.leader_expires_at || 0),
      leaderFence: row.leader_fence ?? 0,
      createdAt: row.created_at,
    };
  }

  function mapPredictionRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      matchId: row.match_id,
      userId: row.user_id,
      cycle: row.cycle,
      innings: row.innings,
      over: row.over_number,
      bucket: row.bucket,
      actualRuns: row.actual_runs,
      actualBucket: row.actual_bucket,
      points: row.points,
      outcome: row.outcome,
      scored: Boolean(row.scored),
      createdAt: row.created_at,
    };
  }

  function mapChatRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      matchId: row.match_id,
      userId: row.user_id,
      userName: row.user_name,
      userRole: row.user_role,
      text: row.text,
      createdAt: row.created_at,
    };
  }

  function mapSummaryRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      matchId: row.match_id,
      cycle: row.cycle,
      innings: row.innings,
      summary: row.summary,
      highlights: JSON.parse(row.highlights_json || '[]'),
      createdAt: row.created_at,
    };
  }

  // Prepared statements
  const stmts = {
    getUserByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    getUserById: db.prepare('SELECT * FROM users WHERE id = ?'),
    insertUser: db.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ),
    getAllMatches: db.prepare('SELECT * FROM matches ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, created_at ASC'),
    getMatchById: db.prepare('SELECT * FROM matches WHERE id = ?'),
    upsertMatch: db.prepare(`
      INSERT INTO matches (id, title, team_a, team_b, venue, format, overs_per_innings, status, current_cycle, last_seq, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `),
    updateMatchSeqCycle: db.prepare(
      'UPDATE matches SET last_seq = ?, current_cycle = ?, status = ?, leader_fence = ? WHERE id = ?'
    ),
    updateMatchLeaderFence: db.prepare(
      'UPDATE matches SET leader_fence = ? WHERE id = ? AND leader_fence < ?'
    ),
    updateMatchLeaderLease: db.prepare(
      'UPDATE matches SET leader_owner = ?, leader_expires_at = ?, leader_fence = ? WHERE id = ?'
    ),
    clearMatchLeaderLease: db.prepare(
      'UPDATE matches SET leader_owner = NULL, leader_expires_at = 0 WHERE id = ? AND leader_owner = ?'
    ),
    insertBall: db.prepare(`
      INSERT INTO balls (
        match_id, seq, cycle, innings, over_number, ball_in_over, over_label,
        batter, non_striker, bowler, next_striker, next_non_striker, next_bowler,
        runs, total_runs, extra_type, wicket, dismissal, commentary, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateBallCommentary: db.prepare('UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?'),
    getBallsSince: db.prepare(
      'SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
    ),
    getBallsForCycle: db.prepare(
      'SELECT * FROM balls WHERE match_id = ? AND cycle = ? ORDER BY seq ASC'
    ),
    getRecentBalls: db.prepare(
      'SELECT * FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT ?'
    ),
    getMaxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = ?'),
    insertPrediction: db.prepare(`
      INSERT INTO predictions (id, match_id, user_id, cycle, innings, over_number, bucket, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getUserPredictions: db.prepare(
      'SELECT * FROM predictions WHERE match_id = ? AND user_id = ? ORDER BY cycle DESC, innings DESC, over_number DESC LIMIT 50'
    ),
    getUnscoredPredictionsForOver: db.prepare(
      'SELECT * FROM predictions WHERE match_id = ? AND cycle = ? AND innings = ? AND over_number = ? AND scored = 0'
    ),
    markPredictionScored: db.prepare(
      'UPDATE predictions SET actual_runs = ?, actual_bucket = ?, points = ?, outcome = ?, scored = 1 WHERE id = ?'
    ),
    getLeaderboard: db.prepare(`
      SELECT
        u.id AS user_id,
        u.name AS name,
        COALESCE(SUM(CASE WHEN p.scored = 1 THEN p.points ELSE 0 END), 0) AS points,
        COALESCE(SUM(CASE WHEN p.scored = 1 AND p.outcome = 'exact' THEN 1 ELSE 0 END), 0) AS exact_hits,
        COALESCE(SUM(CASE WHEN p.scored = 1 AND p.outcome = 'adjacent' THEN 1 ELSE 0 END), 0) AS close_hits,
        COUNT(p.id) AS total_predictions
      FROM predictions p
      JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ?
      GROUP BY u.id, u.name
      ORDER BY points DESC, exact_hits DESC, close_hits DESC, u.name ASC
      LIMIT 50
    `),
    insertChat: db.prepare(
      'INSERT INTO chat_messages (id, match_id, user_id, user_name, user_role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ),
    getRecentChat: db.prepare(
      'SELECT * FROM chat_messages WHERE match_id = ? ORDER BY created_at DESC LIMIT ?'
    ),
    insertInningsSummary: db.prepare(`
      INSERT INTO innings_summaries (id, match_id, cycle, innings, summary, highlights_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(match_id, cycle, innings) DO UPDATE SET
        summary = excluded.summary,
        highlights_json = excluded.highlights_json
    `),
    getInningsSummaries: db.prepare(
      'SELECT * FROM innings_summaries WHERE match_id = ? AND cycle = ? ORDER BY innings ASC'
    ),
  };

  function seed() {
    const now = new Date().toISOString();
    // Seed admin user if missing
    if (!stmts.getUserByEmail.get(config.adminEmail)) {
      stmts.insertUser.run(
        `usr_${crypto.randomUUID().slice(0, 12)}`,
        config.adminEmail,
        hashPassword(config.adminPassword),
        config.adminName,
        'admin',
        now
      );
      if (!config.isProd && config.adminPasswordGenerated && config.nodeEnv !== 'test') {
        console.warn(
          `[auth] Seeded dev admin "${config.adminEmail}" with generated password: ${config.adminPassword} (set ADMIN_PASSWORD in .env to override)`
        );
      }
    }

    // Seed demo always-live match
    stmts.upsertMatch.run(
      'demo',
      'India vs Australia · Live Blitz',
      'IND',
      'AUS',
      'Wankhede Stadium, Mumbai',
      'T20 Blitz (6 ov)',
      6,
      'live',
      1,
      0,
      now
    );

    // Seed secondary match for realistic match lobby
    stmts.upsertMatch.run(
      'ind-eng-2',
      'India vs England · Super Sixes',
      'IND',
      'ENG',
      'M. Chinnaswamy Stadium, Bengaluru',
      'T20 Blitz (6 ov)',
      6,
      'scheduled',
      1,
      0,
      now
    );
  }

  seed();

  /**
   * Validates ALL THREE lease invariants inside the same BEGIN IMMEDIATE transaction:
   * 1. leader_owner matches the writing simulator
   * 2. leader_expires_at > now (blocks expired leaders even before a new leader acquires)
   * 3. supplied fencingToken === leader_fence (exact match)
   */
  function assertActiveLeaderLease(matchRow, leaderLease, nowMs = Date.now()) {
    if (leaderLease === null || leaderLease === undefined) {
      return Number(matchRow.leader_fence || 0);
    }

    const isObj = typeof leaderLease === 'object';
    const expectedOwner = isObj ? leaderLease.ownerId : null;
    const rawToken = isObj ? leaderLease.fencingToken : leaderLease;
    const now = Number(isObj && leaderLease.nowMs !== undefined ? leaderLease.nowMs : nowMs);

    if (rawToken === null || rawToken === undefined) {
      return Number(matchRow.leader_fence || 0);
    }

    const token = Number(rawToken);
    const currentOwner = matchRow.leader_owner || null;
    const expiresAt = Number(matchRow.leader_expires_at || 0);
    const currentFence = Number(matchRow.leader_fence || 0);

    if (!expectedOwner || currentOwner !== expectedOwner) {
      const err = new Error(
        `Leader lease owner mismatch: expected "${expectedOwner || 'none'}", stored "${currentOwner || 'none'}"`
      );
      err.code = 'STALE_LEADER';
      throw err;
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      const err = new Error(
        `Leader lease expired for "${expectedOwner}" (expiresAt=${expiresAt}, now=${now})`
      );
      err.code = 'STALE_LEADER';
      throw err;
    }
    if (!Number.isFinite(token) || token !== currentFence) {
      const err = new Error(
        `Stale or mismatched leader fencing token ${rawToken} rejected (current fence is ${currentFence})`
      );
      err.code = 'STALE_LEADER';
      throw err;
    }

    return currentFence;
  }

  return {
    raw: db,
    close() {
      db.close();
    },
    getUserByEmail(email) {
      return stmts.getUserByEmail.get(String(email).toLowerCase()) || null;
    },
    getUserById(id) {
      return stmts.getUserById.get(id) || null;
    },
    createUser({ email, password, name, role = 'fan' }) {
      const id = `usr_${crypto.randomUUID().slice(0, 12)}`;
      const safeRole = role === 'admin' ? 'admin' : 'fan';
      const normalizedEmail = String(email).trim().toLowerCase();
      const now = new Date().toISOString();
      stmts.insertUser.run(id, normalizedEmail, hashPassword(password), String(name).trim(), safeRole, now);
      return stmts.getUserById.get(id);
    },
    getAllMatches() {
      return stmts.getAllMatches.all('demo').map(mapMatchRow);
    },
    getMatchById(id) {
      return mapMatchRow(stmts.getMatchById.get(id));
    },
    /**
     * Single atomic authority for BOTH leader lease acquisition/renewal AND monotonic fencing token bump.
     * Because lease ownership and leader_fence update happen inside ONE BEGIN IMMEDIATE transaction
     * (no separate Redis round-trip), there is ZERO race window where a previous leader can slip a
     * stale write in between acquiring the lease and updating the database fence.
     */
    acquireSimulatorLease(matchId, ownerId, ttlMs = 10_000, nowMs = Date.now()) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const matchRow = stmts.getMatchById.get(matchId);
        if (!matchRow) {
          throw new Error(`Match not found: ${matchId}`);
        }
        const currentOwner = matchRow.leader_owner || null;
        const expiresAt = Number(matchRow.leader_expires_at || 0);
        const currentFence = Number(matchRow.leader_fence || 0);
        const now = Number(nowMs);
        const nextExpiresAt = now + Math.max(1, Number(ttlMs) || 10_000);

        if (!currentOwner || expiresAt <= now) {
          const nextFence = currentFence + 1;
          stmts.updateMatchLeaderLease.run(ownerId, nextExpiresAt, nextFence, matchId);
          db.exec('COMMIT');
          return { acquired: true, isNewLease: true, fencingToken: nextFence, expiresAt: nextExpiresAt };
        }
        if (currentOwner === ownerId) {
          stmts.updateMatchLeaderLease.run(ownerId, nextExpiresAt, currentFence, matchId);
          db.exec('COMMIT');
          return { acquired: true, isNewLease: false, fencingToken: currentFence, expiresAt: nextExpiresAt };
        }
        db.exec('COMMIT');
        return { acquired: false, isNewLease: false, fencingToken: 0, expiresAt };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    releaseSimulatorLease(matchId, ownerId) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const info = stmts.clearMatchLeaderLease.run(matchId, ownerId);
        db.exec('COMMIT');
        return Number(info?.changes || 0) > 0;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    /**
     * Atomically allocates the next durable, strictly monotonic fencing token in the database.
     * Because the DB is the source of truth, a Redis restart or key eviction can NEVER reset
     * the token below the stored leader_fence value.
     */
    allocateLeaderFence(matchId) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const matchRow = stmts.getMatchById.get(matchId);
        if (!matchRow) {
          throw new Error(`Match not found: ${matchId}`);
        }
        const currentFence = Number(matchRow.leader_fence || 0);
        const nextFence = currentFence + 1;
        stmts.updateMatchLeaderFence.run(nextFence, matchId, nextFence);
        db.exec('COMMIT');
        return nextFence;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    /**
     * Immediately persists/activates an externally supplied fencing token before any ball is simulated,
     * closing the race window where an old leader could write before the new leader's first delivery.
     */
    activateLeaderFence(matchId, fencingToken) {
      const token = Number(fencingToken);
      if (!Number.isFinite(token) || token < 0) {
        const err = new Error(`Invalid leader fencing token: ${fencingToken}`);
        err.code = 'STALE_LEADER';
        throw err;
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const matchRow = stmts.getMatchById.get(matchId);
        if (!matchRow) {
          const err = new Error(`Match not found: ${matchId}`);
          throw err;
        }
        const currentFence = Number(matchRow.leader_fence || 0);
        if (token < currentFence) {
          const err = new Error(
            `Stale leader fencing token ${token} rejected during activation (current fence is ${currentFence})`
          );
          err.code = 'STALE_LEADER';
          throw err;
        }
        if (token > currentFence) {
          stmts.updateMatchLeaderFence.run(token, matchId, token);
        }
        db.exec('COMMIT');
        return { activated: true, leaderFence: Math.max(currentFence, token) };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    recordBall(ballData, nextCycle = null, nextStatus = 'live', leaderLease = null) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const matchRow = stmts.getMatchById.get(ballData.matchId);
        if (!matchRow) throw new Error(`Match not found: ${ballData.matchId}`);
        const nextFence = assertActiveLeaderLease(matchRow, leaderLease);

        const maxRow = stmts.getMaxSeq.get(ballData.matchId);
        const seq = Math.max(matchRow.last_seq, maxRow.max_seq) + 1;
        const cycle = ballData.cycle ?? matchRow.current_cycle;
        const timestamp = ballData.timestamp || new Date().toISOString();

        stmts.insertBall.run(
          ballData.matchId,
          seq,
          cycle,
          ballData.innings,
          ballData.overNumber,
          ballData.ballInOver,
          ballData.overLabel,
          ballData.batter,
          ballData.nonStriker,
          ballData.bowler,
          ballData.nextStriker,
          ballData.nextNonStriker,
          ballData.nextBowler,
          ballData.runs,
          ballData.totalRuns,
          ballData.extraType || null,
          ballData.wicket ? 1 : 0,
          ballData.dismissal || null,
          ballData.commentary || null,
          timestamp
        );

        const updatedCycle = nextCycle !== null ? nextCycle : cycle;
        stmts.updateMatchSeqCycle.run(seq, updatedCycle, nextStatus, nextFence, ballData.matchId);
        db.exec('COMMIT');

        return {
          ...ballData,
          seq,
          cycle,
          timestamp,
          wicket: Boolean(ballData.wicket),
          extraType: ballData.extraType || null,
          dismissal: ballData.dismissal || null,
          commentary: ballData.commentary || null,
        };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    advanceMatchCycle(matchId, newCycle, leaderLease = null) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const matchRow = stmts.getMatchById.get(matchId);
        if (!matchRow) {
          db.exec('COMMIT');
          return;
        }
        const nextFence = assertActiveLeaderLease(matchRow, leaderLease);
        stmts.updateMatchSeqCycle.run(matchRow.last_seq, newCycle, 'live', nextFence, matchId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    updateBallCommentary(matchId, seq, commentary) {
      stmts.updateBallCommentary.run(commentary, matchId, seq);
    },
    getBallsSince(matchId, since = 0, limit = 1000) {
      const safeSince = Number.isFinite(Number(since)) ? Math.max(0, Math.floor(Number(since))) : 0;
      const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 1000));
      return stmts.getBallsSince.all(matchId, safeSince, safeLimit).map(mapBallRow);
    },
    getAllBallsSince(matchId, since = 0, batchSize = 1000) {
      let cursor = Number.isFinite(Number(since)) ? Math.max(0, Math.floor(Number(since))) : 0;
      const size = Math.min(5000, Math.max(1, Number(batchSize) || 1000));
      const all = [];
      while (true) {
        const batch = stmts.getBallsSince.all(matchId, cursor, size).map(mapBallRow);
        if (batch.length === 0) break;
        for (const ball of batch) all.push(ball);
        cursor = batch[batch.length - 1].seq;
        if (batch.length < size) break;
      }
      return all;
    },
    getBallsForCycle(matchId, cycle) {
      return stmts.getBallsForCycle.all(matchId, cycle).map(mapBallRow);
    },
    getRecentBalls(matchId, limit = 60) {
      return stmts.getRecentBalls.all(matchId, Math.min(500, Math.max(1, limit))).map(mapBallRow).reverse();
    },
    createPrediction({ matchId, userId, cycle, innings, over, bucket }) {
      const id = `prd_${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      stmts.insertPrediction.run(id, matchId, userId, cycle, innings, over, bucket, now);
      return {
        id,
        matchId,
        userId,
        cycle,
        innings,
        over,
        bucket,
        actualRuns: null,
        actualBucket: null,
        points: null,
        outcome: null,
        scored: false,
        createdAt: now,
      };
    },
    getUserPredictions(matchId, userId) {
      return stmts.getUserPredictions.all(matchId, userId).map(mapPredictionRow);
    },
    scorePredictionsForOver(matchId, cycle, innings, overNumber, actualRuns, scorerFn) {
      const pending = stmts.getUnscoredPredictionsForOver.all(matchId, cycle, innings, overNumber);
      if (pending.length === 0) return [];
      const scored = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of pending) {
          const result = scorerFn(row.bucket, actualRuns);
          stmts.markPredictionScored.run(actualRuns, result.actualBucket, result.points, result.outcome, row.id);
          scored.push({
            id: row.id,
            userId: row.user_id,
            innings,
            over: overNumber,
            bucket: row.bucket,
            actualRuns,
            actualBucket: result.actualBucket,
            points: result.points,
            outcome: result.outcome,
          });
        }
        db.exec('COMMIT');
        return scored;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    getLeaderboard(matchId) {
      const rows = stmts.getLeaderboard.all(matchId);
      return rows.map((r, idx) => ({
        rank: idx + 1,
        userId: r.user_id,
        name: r.name,
        points: Number(r.points || 0),
        exactHits: Number(r.exact_hits || 0),
        closeHits: Number(r.close_hits || 0),
        totalPredictions: Number(r.total_predictions || 0),
      }));
    },
    createChatMessage({ matchId, userId, userName, userRole, text }) {
      const id = `msg_${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      stmts.insertChat.run(id, matchId, userId, userName, userRole, text, now);
      return { id, matchId, userId, userName, userRole, text, createdAt: now };
    },
    getRecentChat(matchId, limit = 50) {
      return stmts.getRecentChat.all(matchId, Math.min(200, Math.max(1, limit))).map(mapChatRow).reverse();
    },
    saveInningsSummary({ matchId, cycle, innings, summary, highlights }) {
      const id = `sum_${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      stmts.insertInningsSummary.run(id, matchId, cycle, innings, summary, JSON.stringify(highlights || []), now);
      return { id, matchId, cycle, innings, summary, highlights: highlights || [], createdAt: now };
    },
    getInningsSummaries(matchId, cycle) {
      return stmts.getInningsSummaries.all(matchId, cycle).map(mapSummaryRow);
    },
  };
}
