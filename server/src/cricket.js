export const PREDICTION_BUCKETS = ['0-5', '6-10', '11+'];

export const TEAMS = {
  IND: {
    code: 'IND',
    name: 'India',
    color: '#2563eb',
    batters: [
      'Rohit Sharma',
      'Yashasvi Jaiswal',
      'Virat Kohli',
      'Suryakumar Yadav',
      'Hardik Pandya',
      'Rishabh Pant',
      'Ravindra Jadeja',
      'Axar Patel',
      'Jasprit Bumrah',
      'Arshdeep Singh',
      'Mohammed Siraj',
    ],
    bowlers: ['Jasprit Bumrah', 'Arshdeep Singh', 'Mohammed Siraj', 'Hardik Pandya', 'Ravindra Jadeja', 'Axar Patel'],
  },
  AUS: {
    code: 'AUS',
    name: 'Australia',
    color: '#eab308',
    batters: [
      'Travis Head',
      'David Warner',
      'Mitchell Marsh',
      'Glenn Maxwell',
      'Marcus Stoinis',
      'Tim David',
      'Matthew Wade',
      'Pat Cummins',
      'Mitchell Starc',
      'Adam Zampa',
      'Josh Hazlewood',
    ],
    bowlers: ['Mitchell Starc', 'Josh Hazlewood', 'Pat Cummins', 'Adam Zampa', 'Glenn Maxwell', 'Marcus Stoinis'],
  },
  ENG: {
    code: 'ENG',
    name: 'England',
    color: '#dc2626',
    batters: [
      'Phil Salt',
      'Jos Buttler',
      'Will Jacks',
      'Jonny Bairstow',
      'Harry Brook',
      'Liam Livingstone',
      'Moeen Ali',
      'Sam Curran',
      'Jofra Archer',
      'Adil Rashid',
      'Mark Wood',
    ],
    bowlers: ['Jofra Archer', 'Mark Wood', 'Sam Curran', 'Adil Rashid', 'Moeen Ali', 'Liam Livingstone'],
  },
};

export function formatOvers(legalBalls) {
  const safe = Math.max(0, Math.floor(legalBalls || 0));
  const completedOvers = Math.floor(safe / 6);
  const balls = safe % 6;
  return `${completedOvers}.${balls}`;
}

export function calcRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

export function isLegalDelivery(extraType) {
  return extraType !== 'wide' && extraType !== 'no-ball';
}

export function getRunsBucket(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function scorePrediction(predictedBucket, actualRuns) {
  const predIdx = PREDICTION_BUCKETS.indexOf(predictedBucket);
  if (predIdx === -1) return { points: 0, actualBucket: getRunsBucket(actualRuns), outcome: 'invalid' };
  const actualBucket = getRunsBucket(actualRuns);
  const actualIdx = PREDICTION_BUCKETS.indexOf(actualBucket);
  const diff = Math.abs(predIdx - actualIdx);
  if (diff === 0) return { points: 10, actualBucket, outcome: 'exact' };
  if (diff === 1) return { points: 3, actualBucket, outcome: 'adjacent' };
  return { points: 0, actualBucket, outcome: 'miss' };
}

export function formatBallBadge(ball) {
  if (ball.wicket) return 'W';
  if (ball.extraType === 'wide') {
    const extraRuns = Math.max(0, (ball.totalRuns ?? 1) - 1);
    return extraRuns > 0 ? `${extraRuns}Wd` : 'Wd';
  }
  if (ball.extraType === 'no-ball') {
    return (ball.runs ?? 0) > 0 ? `${ball.runs}Nb` : 'Nb';
  }
  if (ball.runs === 0) return '•';
  return String(ball.runs ?? 0);
}

function emptyInningsState(inningsNum, battingTeamCode, bowlingTeamCode, oversPerInnings) {
  const battingTeam = TEAMS[battingTeamCode] || TEAMS.IND;
  const bowlingTeam = TEAMS[bowlingTeamCode] || TEAMS.AUS;
  return {
    innings: inningsNum,
    battingTeam: battingTeamCode,
    battingTeamName: battingTeam.name,
    bowlingTeam: bowlingTeamCode,
    bowlingTeamName: bowlingTeam.name,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    oversPerInnings,
    extras: { wides: 0, noBalls: 0, total: 0 },
    boundaries: { fours: 0, sixes: 0 },
    completed: false,
    overTotals: {}, // { [overNum1Based]: { over, runs, wickets, legalBalls, completed, bucket } }
    batterMap: new Map(),
    bowlerMap: new Map(),
    fallOfWickets: [],
    currentOverBalls: [],
    currentOverNum: 1,
    currentOverRuns: 0,
  };
}

function ensureBatter(state, name) {
  if (!state.batterMap.has(name)) {
    state.batterMap.set(name, {
      name,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      strikeRate: 0,
      out: false,
      dismissal: 'not out',
      order: state.batterMap.size + 1,
    });
  }
  return state.batterMap.get(name);
}

function ensureBowler(state, name) {
  if (!state.bowlerMap.has(name)) {
    state.bowlerMap.set(name, {
      name,
      legalBalls: 0,
      overs: '0.0',
      runsConceded: 0,
      wickets: 0,
      wides: 0,
      noBalls: 0,
      economy: 0,
    });
  }
  return state.bowlerMap.get(name);
}

export function computeInningsSummary(state) {
  const batters = Array.from(state.batterMap.values())
    .map((b) => ({
      ...b,
      strikeRate: b.balls > 0 ? Number(((b.runs * 100) / b.balls).toFixed(1)) : 0,
    }))
    .sort((a, b) => a.order - b.order);

  const bowlers = Array.from(state.bowlerMap.values())
    .map((bw) => ({
      ...bw,
      overs: formatOvers(bw.legalBalls),
      economy: bw.legalBalls > 0 ? Number(((bw.runsConceded * 6) / bw.legalBalls).toFixed(2)) : 0,
    }))
    .sort((a, b) => b.wickets - a.wickets || a.economy - b.economy);

  const topScorer = [...batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const bestBowler = [...bowlers].sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0] || null;

  return {
    innings: state.innings,
    battingTeam: state.battingTeam,
    battingTeamName: state.battingTeamName,
    bowlingTeam: state.bowlingTeam,
    bowlingTeamName: state.bowlingTeamName,
    runs: state.runs,
    wickets: state.wickets,
    legalBalls: state.legalBalls,
    overs: formatOvers(state.legalBalls),
    runRate: calcRunRate(state.runs, state.legalBalls),
    extras: state.extras,
    boundaries: state.boundaries,
    completed: state.completed,
    overTotals: Object.values(state.overTotals).sort((a, b) => a.over - b.over),
    batters,
    bowlers,
    topScorer,
    bestBowler,
    fallOfWickets: state.fallOfWickets,
  };
}

/**
 * Computes authoritative scoreboard from persisted balls for a given match & cycle.
 */
export function computeScoreboard(match, balls, cycle = null) {
  const oversPerInnings = Number(match.oversPerInnings || match.overs_per_innings || 6);
  const maxLegalBalls = oversPerInnings * 6;
  const teamA = match.teamA || match.team_a || 'IND';
  const teamB = match.teamB || match.team_b || 'AUS';

  const activeCycle =
    cycle !== null
      ? cycle
      : balls.length > 0
      ? Math.max(...balls.map((b) => b.cycle ?? 1))
      : Number(match.currentCycle || match.current_cycle || 1);

  const cycleBalls = balls
    .filter((b) => (b.cycle ?? 1) === activeCycle)
    .sort((a, b) => a.seq - b.seq);

  const inn1 = emptyInningsState(1, teamA, teamB, oversPerInnings);
  const inn2 = emptyInningsState(2, teamB, teamA, oversPerInnings);
  const inningsStates = { 1: inn1, 2: inn2 };

  let lastBall = null;
  let activeInningsNum = 1;

  for (const ball of cycleBalls) {
    const innNum = ball.innings === 2 ? 2 : 1;
    const state = inningsStates[innNum];
    activeInningsNum = innNum;
    lastBall = ball;

    const totalRuns = Number(ball.totalRuns ?? ball.runs ?? 0);
    const batRuns = Number(ball.runs ?? 0);
    const legal = isLegalDelivery(ball.extraType);

    state.runs += totalRuns;
    if (legal) state.legalBalls += 1;

    if (ball.extraType === 'wide') {
      state.extras.wides += Math.max(1, totalRuns);
      state.extras.total += Math.max(1, totalRuns);
    } else if (ball.extraType === 'no-ball') {
      state.extras.noBalls += 1;
      state.extras.total += 1;
    }

    if (batRuns === 4 && !ball.extraType) state.boundaries.fours += 1;
    if (batRuns === 6 && !ball.extraType) state.boundaries.sixes += 1;
    if (ball.extraType === 'no-ball' && batRuns === 4) state.boundaries.fours += 1;
    if (ball.extraType === 'no-ball' && batRuns === 6) state.boundaries.sixes += 1;

    const batter = ensureBatter(state, ball.batter);
    if (ball.nonStriker) ensureBatter(state, ball.nonStriker);
    if (ball.extraType !== 'wide') {
      batter.runs += batRuns;
      batter.balls += 1;
      if (batRuns === 4) batter.fours += 1;
      if (batRuns === 6) batter.sixes += 1;
    }

    const bowler = ensureBowler(state, ball.bowler);
    bowler.runsConceded += totalRuns;
    if (legal) bowler.legalBalls += 1;
    if (ball.extraType === 'wide') bowler.wides += 1;
    if (ball.extraType === 'no-ball') bowler.noBalls += 1;

    if (ball.wicket) {
      state.wickets += 1;
      batter.out = true;
      batter.dismissal = ball.dismissal || 'out';
      if (ball.dismissal !== 'run out') {
        bowler.wickets += 1;
      }
      state.fallOfWickets.push({
        wicketNumber: state.wickets,
        runs: state.runs,
        over: ball.overLabel || formatOvers(state.legalBalls),
        batter: ball.batter,
        dismissal: ball.dismissal || 'out',
        seq: ball.seq,
      });
    }

    const overNum = Number(ball.overNumber || Math.floor((state.legalBalls - (legal ? 1 : 0)) / 6) + 1);
    if (!state.overTotals[overNum]) {
      state.overTotals[overNum] = {
        over: overNum,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        completed: false,
        bucket: '0-5',
        balls: [],
      };
    }
    const overEntry = state.overTotals[overNum];
    overEntry.runs += totalRuns;
    if (ball.wicket) overEntry.wickets += 1;
    if (legal) overEntry.legalBalls += 1;
    overEntry.bucket = getRunsBucket(overEntry.runs);
    overEntry.balls.push({
      seq: ball.seq,
      badge: formatBallBadge(ball),
      runs: totalRuns,
      wicket: Boolean(ball.wicket),
      extraType: ball.extraType || null,
    });
    if (overEntry.legalBalls >= 6) {
      overEntry.completed = true;
    }

    state.overs = formatOvers(state.legalBalls);
    state.runRate = calcRunRate(state.runs, state.legalBalls);
    state.currentOverNum = overNum;
    state.currentOverBalls = overEntry.balls;
    state.currentOverRuns = overEntry.runs;

    if (state.legalBalls >= maxLegalBalls || state.wickets >= 10) {
      state.completed = true;
    }
    if (innNum === 2 && state.runs > inn1.runs) {
      state.completed = true;
    }
  }

  const target = inn1.completed ? inn1.runs + 1 : null;
  const activeState = inningsStates[activeInningsNum];

  // If innings 1 completed and no innings 2 ball yet, next delivery starts innings 2
  const displayInningsNum = inn1.completed && inn2.legalBalls === 0 && !lastBall?.innings2Started ? 1 : activeInningsNum;
  const displayState = inningsStates[displayInningsNum];
  const nextInnings = inn1.completed && !inn2.completed ? 2 : 1;
  const nextState = inningsStates[nextInnings];
  const nextOverToPlay = nextState.completed
    ? null
    : Math.floor(nextState.legalBalls / 6) + 1;

  // Open prediction over is the NEXT over that has NOT started yet
  let openPrediction = null;
  if (nextInnings === 1 && !inn1.completed) {
    const currentOver1 = Math.floor(inn1.legalBalls / 6) + 1;
    const currentStarted = Boolean(inn1.overTotals[currentOver1] && inn1.overTotals[currentOver1].balls.length > 0);
    const candidateOver = currentStarted ? currentOver1 + 1 : currentOver1;
    if (candidateOver <= oversPerInnings) {
      openPrediction = { innings: 1, over: candidateOver, label: `Inn 1 · Over ${candidateOver}` };
    } else if (oversPerInnings >= 1) {
      openPrediction = { innings: 2, over: 1, label: 'Inn 2 · Over 1' };
    }
  } else if (nextInnings === 2 && !inn2.completed) {
    const currentOver2 = Math.floor(inn2.legalBalls / 6) + 1;
    const currentStarted = Boolean(inn2.overTotals[currentOver2] && inn2.overTotals[currentOver2].balls.length > 0);
    const candidateOver = currentStarted ? currentOver2 + 1 : currentOver2;
    if (candidateOver <= oversPerInnings) {
      openPrediction = { innings: 2, over: candidateOver, label: `Inn 2 · Over ${candidateOver}` };
    }
  }

  let result = null;
  if (inn2.completed) {
    if (inn2.runs > inn1.runs) {
      result = `${inn2.battingTeamName} won by ${10 - inn2.wickets} wicket${10 - inn2.wickets === 1 ? '' : 's'}`;
    } else if (inn1.runs > inn2.runs) {
      const margin = inn1.runs - inn2.runs;
      result = `${inn1.battingTeamName} won by ${margin} run${margin === 1 ? '' : 's'}`;
    } else {
      result = 'Match Tied!';
    }
  }

  const ballsRemaining = target !== null ? Math.max(0, maxLegalBalls - inn2.legalBalls) : maxLegalBalls - inn1.legalBalls;
  const requiredRuns = target !== null && !inn2.completed ? Math.max(0, target - inn2.runs) : null;
  const requiredRunRate =
    requiredRuns !== null && ballsRemaining > 0 ? Number(((requiredRuns * 6) / ballsRemaining).toFixed(2)) : null;

  const inn1Summary = computeInningsSummary(inn1);
  const inn2Summary = computeInningsSummary(inn2);
  const activeSummary = displayInningsNum === 2 ? inn2Summary : inn1Summary;

  const strikerName = lastBall?.nextStriker || lastBall?.batter || (TEAMS[displayState.battingTeam]?.batters[0] ?? 'Batter 1');
  const nonStrikerName =
    lastBall?.nextNonStriker || lastBall?.nonStriker || (TEAMS[displayState.battingTeam]?.batters[1] ?? 'Batter 2');
  const currentBowlerName =
    lastBall?.nextBowler || lastBall?.bowler || (TEAMS[displayState.bowlingTeam]?.bowlers[0] ?? 'Bowler 1');

  const striker = activeSummary.batters.find((b) => b.name === strikerName) || {
    name: strikerName,
    runs: 0,
    balls: 0,
    fours: 0,
    sixes: 0,
    strikeRate: 0,
    out: false,
  };
  const nonStriker = activeSummary.batters.find((b) => b.name === nonStrikerName) || {
    name: nonStrikerName,
    runs: 0,
    balls: 0,
    fours: 0,
    sixes: 0,
    strikeRate: 0,
    out: false,
  };
  const currentBowler = activeSummary.bowlers.find((bw) => bw.name === currentBowlerName) || {
    name: currentBowlerName,
    legalBalls: 0,
    overs: '0.0',
    runsConceded: 0,
    wickets: 0,
    economy: 0,
  };

  return {
    matchId: match.id,
    cycle: activeCycle,
    oversPerInnings,
    status: inn2.completed ? 'completed' : cycleBalls.length > 0 ? 'live' : 'scheduled',
    result,
    innings: displayInningsNum,
    nextInnings,
    nextOverToPlay,
    battingTeam: displayState.battingTeam,
    battingTeamName: displayState.battingTeamName,
    bowlingTeam: displayState.bowlingTeam,
    bowlingTeamName: displayState.bowlingTeamName,
    runs: displayState.runs,
    wickets: displayState.wickets,
    legalBalls: displayState.legalBalls,
    overs: displayState.overs,
    runRate: displayState.runRate,
    target,
    requiredRuns,
    requiredRunRate,
    ballsRemaining,
    extras: displayState.extras,
    boundaries: displayState.boundaries,
    currentOver: displayState.currentOverNum,
    currentOverRuns: displayState.currentOverRuns,
    currentOverBalls: displayState.currentOverBalls,
    striker,
    nonStriker,
    currentBowler,
    openPrediction,
    lastSeq: lastBall?.seq ?? 0,
    totalBallsInCycle: cycleBalls.length,
    innings1: inn1Summary,
    innings2: inn2Summary,
    innings1Completed: inn1.completed,
    innings2Completed: inn2.completed,
    activeInningsNum,
    activeStateCompleted: activeState.completed,
  };
}

/**
 * Builds strictly grounded JSON facts snapshot from stored balls for AI commentary and Ask the Match.
 */
export function buildMatchFacts(match, balls, cycle = null) {
  const sb = computeScoreboard(match, balls, cycle);
  const allBatters = [
    ...sb.innings1.batters.map((b) => ({ ...b, team: sb.innings1.battingTeamName, innings: 1 })),
    ...sb.innings2.batters.map((b) => ({ ...b, team: sb.innings2.battingTeamName, innings: 2 })),
  ];
  const allBowlers = [
    ...sb.innings1.bowlers.map((bw) => ({ ...bw, team: sb.innings1.bowlingTeamName, innings: 1 })),
    ...sb.innings2.bowlers.map((bw) => ({ ...bw, team: sb.innings2.bowlingTeamName, innings: 2 })),
  ];

  const topScorerOverall =
    [...allBatters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const bestBowlerOverall =
    [...allBowlers].sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded || a.economy - b.economy)[0] ||
    null;

  const recentBalls = balls
    .filter((b) => (b.cycle ?? 1) === sb.cycle)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, 6)
    .map((b) => ({
      seq: b.seq,
      innings: b.innings,
      over: b.overLabel,
      batter: b.batter,
      bowler: b.bowler,
      runs: b.runs,
      totalRuns: b.totalRuns,
      extraType: b.extraType || null,
      wicket: Boolean(b.wicket),
      dismissal: b.dismissal || null,
    }));

  const totalSixes = sb.innings1.boundaries.sixes + sb.innings2.boundaries.sixes;
  const totalFours = sb.innings1.boundaries.fours + sb.innings2.boundaries.fours;
  const totalWickets = sb.innings1.wickets + sb.innings2.wickets;

  return {
    matchId: match.id,
    title: match.title,
    format: `${sb.oversPerInnings}-over T20 Blitz`,
    cycle: sb.cycle,
    status: sb.status,
    result: sb.result,
    currentInnings: sb.innings,
    battingTeam: sb.battingTeamName,
    bowlingTeam: sb.bowlingTeamName,
    score: `${sb.runs}/${sb.wickets}`,
    runs: sb.runs,
    wickets: sb.wickets,
    overs: sb.overs,
    runRate: sb.runRate,
    target: sb.target,
    requiredRuns: sb.requiredRuns,
    requiredRunRate: sb.requiredRunRate,
    ballsRemaining: sb.ballsRemaining,
    totalFours,
    totalSixes,
    totalWickets,
    topScorer: topScorerOverall,
    bestBowler: bestBowlerOverall,
    striker: sb.striker,
    nonStriker: sb.nonStriker,
    currentBowler: sb.currentBowler,
    innings1: {
      team: sb.innings1.battingTeamName,
      runs: sb.innings1.runs,
      wickets: sb.innings1.wickets,
      overs: sb.innings1.overs,
      runRate: sb.innings1.runRate,
      extras: sb.innings1.extras,
      boundaries: sb.innings1.boundaries,
      topScorer: sb.innings1.topScorer,
      bestBowler: sb.innings1.bestBowler,
      fallOfWickets: sb.innings1.fallOfWickets,
      batters: sb.innings1.batters,
      bowlers: sb.innings1.bowlers,
      overTotals: sb.innings1.overTotals.map((o) => ({ over: o.over, runs: o.runs, wickets: o.wickets, bucket: o.bucket })),
    },
    innings2: {
      team: sb.innings2.battingTeamName,
      runs: sb.innings2.runs,
      wickets: sb.innings2.wickets,
      overs: sb.innings2.overs,
      runRate: sb.innings2.runRate,
      extras: sb.innings2.extras,
      boundaries: sb.innings2.boundaries,
      topScorer: sb.innings2.topScorer,
      bestBowler: sb.innings2.bestBowler,
      fallOfWickets: sb.innings2.fallOfWickets,
      batters: sb.innings2.batters,
      bowlers: sb.innings2.bowlers,
      overTotals: sb.innings2.overTotals.map((o) => ({ over: o.over, runs: o.runs, wickets: o.wickets, bucket: o.bucket })),
    },
    recentBalls,
  };
}
