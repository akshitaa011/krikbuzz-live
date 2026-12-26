import { TEAMS, computeScoreboard, formatOvers, isLegalDelivery, scorePrediction } from './cricket.js';
import { generateBallCommentary, generateInningsSummary } from './ai.js';

const DISMISSAL_TYPES = ['caught', 'bowled', 'lbw', 'caught behind', 'run out', 'stumped'];

function pickWeightedOutcome(rand = Math.random()) {
  // Realistic high-energy T20 Blitz distribution
  if (rand < 0.24) return { runs: 0, extraType: null, wicket: false };
  if (rand < 0.56) return { runs: 1, extraType: null, wicket: false };
  if (rand < 0.69) return { runs: 2, extraType: null, wicket: false };
  if (rand < 0.72) return { runs: 3, extraType: null, wicket: false };
  if (rand < 0.85) return { runs: 4, extraType: null, wicket: false };
  if (rand < 0.91) return { runs: 6, extraType: null, wicket: false };
  if (rand < 0.945) return { runs: 0, extraType: 'wide', wicket: false };
  if (rand < 0.965) return { runs: 1, extraType: 'no-ball', wicket: false };
  return {
    runs: 0,
    extraType: null,
    wicket: true,
    dismissal: DISMISSAL_TYPES[Math.floor(Math.random() * DISMISSAL_TYPES.length)],
  };
}

function getNextBatter(battingTeamCode, usedBatters) {
  const roster = TEAMS[battingTeamCode]?.batters || TEAMS.IND.batters;
  for (const name of roster) {
    if (!usedBatters.has(name)) return name;
  }
  return roster[roster.length - 1];
}

function pickBowlerForOver(bowlingTeamCode, overNumber) {
  const bowlers = TEAMS[bowlingTeamCode]?.bowlers || TEAMS.AUS.bowlers;
  return bowlers[(overNumber - 1) % bowlers.length];
}

export function createMatchSimulator({
  db,
  wsHub,
  pubsub = null,
  ownerId = 'sim-local',
  intervalMs = 2500,
  leaderLockTtlMs = Math.max(8000, intervalMs * 4),
  autoStartMatchId = 'demo',
}) {
  let timer = null;
  let running = false;
  let isLeader = false;
  let currentFencingToken = null;
  const lockKey = `simulator:${autoStartMatchId}`;

  async function simulateBall(matchId, override = null, { forceLlm = false, fencingToken = null } = {}) {
    const match = db.getMatchById(matchId);
    if (!match) {
      throw new Error(`Match '${matchId}' not found`);
    }

    let cycle = match.currentCycle;
    let cycleBalls = db.getBallsForCycle(matchId, cycle);
    let sb = computeScoreboard(match, cycleBalls, cycle);

    // If previous cycle is completed, seamlessly start a new cycle with monotonically increasing seq!
    if (sb.innings2Completed) {
      cycle += 1;
      db.advanceMatchCycle(matchId, cycle, fencingToken);
      cycleBalls = [];
      sb = computeScoreboard({ ...match, currentCycle: cycle }, [], cycle);
      await wsHub.broadcast(matchId, {
        type: 'match_reset',
        matchId,
        cycle,
        scoreboard: sb,
      });
    }

    const innings = sb.innings1Completed && !sb.innings2Completed ? 2 : 1;
    const innSummary = innings === 2 ? sb.innings2 : sb.innings1;
    const battingTeam = innSummary.battingTeam;
    const bowlingTeam = innSummary.bowlingTeam;
    const legalBallsBefore = innSummary.legalBalls;
    const overNumber = Math.floor(legalBallsBefore / 6) + 1;

    // Determine crease pair & bowler
    const lastInningsBall = [...cycleBalls].reverse().find((b) => b.innings === innings) || null;
    const battingRoster = TEAMS[battingTeam]?.batters || TEAMS.IND.batters;
    const usedBatters = new Set(innSummary.batters.map((b) => b.name));

    let striker = lastInningsBall?.nextStriker || battingRoster[0];
    let nonStriker = lastInningsBall?.nextNonStriker || battingRoster[1];
    usedBatters.add(striker);
    usedBatters.add(nonStriker);

    const bowler = pickBowlerForOver(bowlingTeam, overNumber);

    // Determine delivery outcome (manual admin override or realistic random)
    let outcome;
    if (override && typeof override === 'object') {
      const extraType =
        override.extraType || override.extra === 'wide' || override.extra === 'no-ball'
          ? override.extraType || override.extra
          : null;
      const wicket = Boolean(override.wicket);
      const runs = wicket ? 0 : Math.max(0, Math.min(6, Number(override.runs ?? 0)));
      outcome = {
        runs,
        extraType,
        wicket,
        dismissal: wicket ? override.dismissal || 'caught' : null,
      };
    } else {
      outcome = pickWeightedOutcome();
    }

    const legal = isLegalDelivery(outcome.extraType);
    const totalRuns =
      outcome.extraType === 'wide'
        ? 1 + outcome.runs
        : outcome.extraType === 'no-ball'
        ? 1 + outcome.runs
        : outcome.runs;

    const legalBallsAfter = legalBallsBefore + (legal ? 1 : 0);
    const ballInOver = legal ? ((legalBallsAfter - 1) % 6) + 1 : (legalBallsBefore % 6) + 1;
    const overLabel = formatOvers(legalBallsAfter);

    // Compute next striker / non-striker / bowler
    let nextStriker = striker;
    let nextNonStriker = nonStriker;

    if (outcome.wicket) {
      const incoming = getNextBatter(battingTeam, usedBatters);
      nextStriker = incoming;
    } else if (outcome.runs % 2 === 1) {
      nextStriker = nonStriker;
      nextNonStriker = striker;
    }

    const overCompleted = legal && legalBallsAfter % 6 === 0;
    if (overCompleted) {
      // Strike rotates at end of every completed over
      const tmp = nextStriker;
      nextStriker = nextNonStriker;
      nextNonStriker = tmp;
    }

    const nextBowler = overCompleted ? pickBowlerForOver(bowlingTeam, overNumber + 1) : bowler;

    // Persist ball with strictly increasing monotonic seq
    const savedBall = db.recordBall(
      {
        matchId,
        cycle,
        innings,
        overNumber,
        ballInOver,
        overLabel,
        batter: striker,
        nonStriker,
        bowler,
        nextStriker,
        nextNonStriker,
        nextBowler,
        runs: outcome.runs,
        totalRuns,
        extraType: outcome.extraType,
        wicket: outcome.wicket,
        dismissal: outcome.dismissal || null,
        commentary: null, // Generated asynchronously so live feed is NEVER blocked!
      },
      cycle,
      'live',
      fencingToken
    );

    const updatedBalls = [...cycleBalls, savedBall];
    const updatedScoreboard = computeScoreboard({ ...match, currentCycle: cycle }, updatedBalls, cycle);

    // Broadcast live ball IMMEDIATELY (well under 1 second!)
    const ballEvent = {
      type: 'ball',
      matchId,
      seq: savedBall.seq,
      isReplay: false,
      ...savedBall,
      scoreboard: updatedScoreboard,
    };
    await wsHub.broadcast(matchId, ballEvent);

    // If over just completed (or innings ended mid-over), score predictions for this over
    const inningsNowCompleted = innings === 1 ? updatedScoreboard.innings1Completed : updatedScoreboard.innings2Completed;
    if (overCompleted || inningsNowCompleted) {
      const innObj = innings === 2 ? updatedScoreboard.innings2 : updatedScoreboard.innings1;
      const overEntry = innObj.overTotals.find((o) => o.over === overNumber);
      const actualRuns = overEntry ? overEntry.runs : 0;
      const scored = db.scorePredictionsForOver(matchId, cycle, innings, overNumber, actualRuns, scorePrediction);
      if (scored.length > 0) {
        const leaderboard = db.getLeaderboard(matchId);
        await wsHub.broadcast(matchId, {
          type: 'prediction_scored',
          matchId,
          innings,
          over: overNumber,
          actualRuns,
          scored,
          leaderboard,
        });
        await wsHub.broadcast(matchId, {
          type: 'leaderboard',
          matchId,
          leaderboard,
        });
      }
    }

    // Save LLM quota: only call live LLM for background commentary/summaries when at least 1 fan is connected (or admin manual simulate)
    const activeViewers = wsHub.getStats?.()?.perMatch?.[matchId] || 0;
    const skipLlm = !forceLlm && activeViewers === 0;

    // M6(a): Fire-and-forget async AI commentary from ball data ONLY (never blocks live fan-out!)
    generateBallCommentary(savedBall, { skipLlm })
      .then((commentary) => {
        if (!commentary) return;
        db.updateBallCommentary(matchId, savedBall.seq, commentary);
        return wsHub.broadcast(matchId, {
          type: 'commentary',
          matchId,
          seq: savedBall.seq,
          commentary,
        });
      })
      .catch((err) => {
        console.warn('[ai] commentary generation failed:', err.message);
      });

    // G2: Async AI innings summary (3 highlights) whenever an innings ends
    const justFinishedInnings1 = innings === 1 && !sb.innings1Completed && updatedScoreboard.innings1Completed;
    const justFinishedInnings2 = innings === 2 && !sb.innings2Completed && updatedScoreboard.innings2Completed;
    if (justFinishedInnings1 || justFinishedInnings2) {
      const finishedInnNum = justFinishedInnings1 ? 1 : 2;
      const finishedInnObj = finishedInnNum === 1 ? updatedScoreboard.innings1 : updatedScoreboard.innings2;
      generateInningsSummary(finishedInnObj, { skipLlm })
        .then(({ summary, highlights }) => {
          const saved = db.saveInningsSummary({
            matchId,
            cycle,
            innings: finishedInnNum,
            summary,
            highlights,
          });
          return wsHub.broadcast(matchId, {
            type: 'innings_summary',
            matchId,
            ...saved,
          });
        })
        .catch((err) => {
          console.warn('[ai] innings summary failed:', err.message);
        });
    }

    return { ball: savedBall, scoreboard: updatedScoreboard };
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      // Distributed leader lock (Redis lease) + DB-backed durable monotonic fencing token.
      // Because the DB allocates the token on every new lease, Redis restarts/data loss
      // can NEVER reset the fencing token below matches.leader_fence.
      let fence = null;
      if (pubsub?.acquireLeaderLock) {
        const res = await pubsub.acquireLeaderLock(lockKey, ownerId, leaderLockTtlMs);
        const acquired = typeof res === 'boolean' ? res : Boolean(res?.acquired);
        if (!acquired) {
          isLeader = false;
          currentFencingToken = null;
          return;
        }
        const isNewLease = typeof res === 'object' ? Boolean(res?.isNewLease) : !isLeader;
        if (isNewLease || currentFencingToken === null) {
          if (typeof db.allocateLeaderFence === 'function') {
            fence = db.allocateLeaderFence(autoStartMatchId);
          } else if (typeof res === 'object' && res?.fencingToken) {
            fence = res.fencingToken;
          }
          console.log(`[simulator] ${ownerId} acquired leader lock for match "${autoStartMatchId}" (fence=${fence})`);
        } else {
          fence = currentFencingToken;
        }
        isLeader = true;
        currentFencingToken = fence;
      }

      // Loop continuously with no multi-tick pause so cadence always stays <= 3s
      await simulateBall(autoStartMatchId, null, { fencingToken: fence });
    } catch (err) {
      if (err?.code === 'STALE_LEADER') {
        console.warn(`[simulator] ${ownerId} dropped stale write: ${err.message}`);
        isLeader = false;
        currentFencingToken = null;
        return;
      }
      console.error('[simulator] tick failed:', err.message);
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    // Attempt immediate tick on startup so leader starts advancing right away
    void tick();
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref?.();
  }

  async function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (isLeader && pubsub?.releaseLeaderLock) {
      await pubsub.releaseLeaderLock(lockKey, ownerId).catch(() => {});
      isLeader = false;
      currentFencingToken = null;
    }
  }

  return {
    simulateBall,
    start,
    stop,
    tick,
    getIsLeader: () => isLeader,
    getFencingToken: () => currentFencingToken,
  };
}
