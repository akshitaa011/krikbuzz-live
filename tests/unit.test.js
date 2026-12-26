import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, signToken, verifyToken } from '../server/src/auth.js';
import {
  formatOvers,
  calcRunRate,
  isLegalDelivery,
  getRunsBucket,
  scorePrediction,
  computeScoreboard,
  buildMatchFacts,
} from '../server/src/cricket.js';
import {
  verifyNumbersGrounded,
  moderateChatMessage,
  answerMatchQuestion,
  generateInningsSummary,
  generateBallCommentary,
} from '../server/src/ai.js';

test('auth: scrypt password hashing and JWT tamper detection', () => {
  const hash = hashPassword('SuperSecret!99');
  assert.equal(verifyPassword('SuperSecret!99', hash), true);
  assert.equal(verifyPassword('WrongPass', hash), false);

  const token = signToken({ id: 'u1', email: 'fan@test.com', name: 'Fan', role: 'fan' }, 60, 'test-secret');
  const decoded = verifyToken(token, 'test-secret');
  assert.equal(decoded.sub, 'u1');
  assert.equal(decoded.role, 'fan');

  // Wrong secret or tampered payload must fail
  assert.equal(verifyToken(token, 'other-secret'), null);
  const tampered = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
  assert.equal(verifyToken(tampered, 'test-secret'), null);
});

test('cricket math: overs, legal deliveries, run rate, and bucket scoring', () => {
  assert.equal(formatOvers(0), '0.0');
  assert.equal(formatOvers(5), '0.5');
  assert.equal(formatOvers(6), '1.0');
  assert.equal(formatOvers(13), '2.1');

  assert.equal(isLegalDelivery(null), true);
  assert.equal(isLegalDelivery('wide'), false);
  assert.equal(isLegalDelivery('no-ball'), false);

  assert.equal(calcRunRate(0, 0), 0);
  assert.equal(calcRunRate(12, 6), 12);
  assert.equal(calcRunRate(25, 12), 12.5);

  assert.equal(getRunsBucket(0), '0-5');
  assert.equal(getRunsBucket(5), '0-5');
  assert.equal(getRunsBucket(6), '6-10');
  assert.equal(getRunsBucket(10), '6-10');
  assert.equal(getRunsBucket(11), '11+');

  // Scoring rules: 10 exact, 3 adjacent, 0 miss
  assert.deepEqual(scorePrediction('0-5', 4), { points: 10, actualBucket: '0-5', outcome: 'exact' });
  assert.deepEqual(scorePrediction('0-5', 8), { points: 3, actualBucket: '6-10', outcome: 'adjacent' });
  assert.deepEqual(scorePrediction('0-5', 14), { points: 0, actualBucket: '11+', outcome: 'miss' });
  assert.deepEqual(scorePrediction('11+', 9), { points: 3, actualBucket: '6-10', outcome: 'adjacent' });
  assert.deepEqual(scorePrediction('6-10', 6), { points: 10, actualBucket: '6-10', outcome: 'exact' });
});

test('scoreboard: excludes wides/no-balls from legal overs count', () => {
  const match = { id: 'demo', title: 'IND vs AUS', teamA: 'IND', teamB: 'AUS', oversPerInnings: 6, currentCycle: 1 };
  const balls = [
    { seq: 1, cycle: 1, innings: 1, overNumber: 1, overLabel: '0.1', batter: 'Rohit Sharma', nonStriker: 'Yashasvi Jaiswal', bowler: 'Mitchell Starc', nextStriker: 'Rohit Sharma', nextNonStriker: 'Yashasvi Jaiswal', nextBowler: 'Mitchell Starc', runs: 4, totalRuns: 4, extraType: null, wicket: false },
    { seq: 2, cycle: 1, innings: 1, overNumber: 1, overLabel: '0.1', batter: 'Rohit Sharma', nonStriker: 'Yashasvi Jaiswal', bowler: 'Mitchell Starc', nextStriker: 'Rohit Sharma', nextNonStriker: 'Yashasvi Jaiswal', nextBowler: 'Mitchell Starc', runs: 0, totalRuns: 1, extraType: 'wide', wicket: false },
    { seq: 3, cycle: 1, innings: 1, overNumber: 1, overLabel: '0.2', batter: 'Rohit Sharma', nonStriker: 'Yashasvi Jaiswal', bowler: 'Mitchell Starc', nextStriker: 'Rohit Sharma', nextNonStriker: 'Yashasvi Jaiswal', nextBowler: 'Mitchell Starc', runs: 6, totalRuns: 6, extraType: null, wicket: false },
    { seq: 4, cycle: 1, innings: 1, overNumber: 1, overLabel: '0.2', batter: 'Rohit Sharma', nonStriker: 'Yashasvi Jaiswal', bowler: 'Mitchell Starc', nextStriker: 'Rohit Sharma', nextNonStriker: 'Yashasvi Jaiswal', nextBowler: 'Mitchell Starc', runs: 1, totalRuns: 2, extraType: 'no-ball', wicket: false },
    { seq: 5, cycle: 1, innings: 1, overNumber: 1, overLabel: '0.3', batter: 'Rohit Sharma', nonStriker: 'Yashasvi Jaiswal', bowler: 'Mitchell Starc', nextStriker: 'Virat Kohli', nextNonStriker: 'Yashasvi Jaiswal', nextBowler: 'Mitchell Starc', runs: 0, totalRuns: 0, extraType: null, wicket: true, dismissal: 'bowled' },
  ];

  const sb = computeScoreboard(match, balls, 1);
  assert.equal(sb.runs, 13);
  assert.equal(sb.wickets, 1);
  assert.equal(sb.legalBalls, 3); // wide + no-ball must NOT count as legal balls
  assert.equal(sb.overs, '0.3');
  assert.equal(sb.runRate, 26); // 13 runs in 0.5 overs = 26.00 CRR
  assert.equal(sb.extras.wides, 1);
  assert.equal(sb.extras.noBalls, 1);
  assert.equal(sb.boundaries.fours, 1);
  assert.equal(sb.boundaries.sixes, 1);
});

test('AI guardrails: numeric verification, grounded Q&A, refusals, and innings summary', async () => {
  const match = { id: 'demo', title: 'IND vs AUS', teamA: 'IND', teamB: 'AUS', oversPerInnings: 6, currentCycle: 1 };
  const balls = [
    { seq: 1, cycle: 1, innings: 1, overNumber: 1, overLabel: '0.1', batter: 'Rohit Sharma', nonStriker: 'Yashasvi Jaiswal', bowler: 'Mitchell Starc', nextStriker: 'Rohit Sharma', nextNonStriker: 'Yashasvi Jaiswal', nextBowler: 'Mitchell Starc', runs: 6, totalRuns: 6, extraType: null, wicket: false },
    { seq: 2, cycle: 1, innings: 1, overNumber: 1, overLabel: '0.2', batter: 'Rohit Sharma', nonStriker: 'Yashasvi Jaiswal', bowler: 'Mitchell Starc', nextStriker: 'Virat Kohli', nextNonStriker: 'Yashasvi Jaiswal', nextBowler: 'Mitchell Starc', runs: 0, totalRuns: 0, extraType: null, wicket: true, dismissal: 'caught' },
  ];
  const sb = computeScoreboard(match, balls, 1);
  const facts = buildMatchFacts(match, balls, 1);

  assert.equal(verifyNumbersGrounded('Rohit scored 6 runs off 2 balls.', facts), true);
  assert.equal(verifyNumbersGrounded('Rohit scored 94 runs in 2023!', facts), false);

  const topAns = await answerMatchQuestion('Who is the top scorer?', facts);
  assert.equal(topAns.refused, false);
  assert.match(topAns.answer, /Rohit Sharma/);
  assert.match(topAns.answer, /6 runs/);

  const weatherAns = await answerMatchQuestion('What is the weather forecast today?', facts);
  assert.equal(weatherAns.refused, true);

  const careerAns = await answerMatchQuestion('How many IPL centuries does Rohit have?', facts);
  assert.equal(careerAns.refused, true);

  const summary = await generateInningsSummary(sb.innings1);
  assert.equal(summary.highlights.length, 3);
  assert.match(summary.summary, /6\/1/);

  // Ball-only commentary must work with just delivery fields (no scoreboard passed)
  const comm = await generateBallCommentary(balls[0], { skipLlm: true });
  assert.match(comm, /Rohit Sharma/);
  assert.match(comm, /Mitchell Starc/);
  assert.match(comm, /SIX/);
});

test('moderation: allows sports banter and blocks abuse/profanity/spam', async () => {
  assert.equal((await moderateChatMessage('What a massive six by Rohit!!')).allowed, true);
  assert.equal((await moderateChatMessage('Great bowling from Bumrah')).allowed, true);
  assert.equal((await moderateChatMessage('You absolute asshole idiot')).allowed, false);
  assert.equal((await moderateChatMessage('f*ck this team')).allowed, false);
  assert.equal((await moderateChatMessage('free crypto click here http://spam')).allowed, false);
});
