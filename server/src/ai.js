import { config } from './config.js';
import { formatBallBadge } from './cricket.js';

// Fast deterministic moderation wordlist (whole-word / normalized substring match)
const ABUSE_PATTERNS = [
  /\b(fuck|fucking|fucker|fuk|f\*ck|shit|shitty|bullshit|bitch|bastard|asshole|dickhead|dumbass|motherfucker|cunt|slut|whore)\b/i,
  /\b(idiot|moron|stupid\s+fool|loser|trash\s+player|garbage\s+fan|kill\s+yourself|kys|die\s+you|go\s+die|murder\s+you|rape)\b/i,
  /\b(nigger|faggot|retard|chutiya|madarchod|behenchod|bhosdike|harami|kamina|mc|bc)\b/i,
  /\b(hope\s+.{0,40}\b(gets?\s+(seriously\s+)?(hurt|injured|killed)|breaks?\s+(his|her|their)\s+\w+|dies?))\b/i,
  /\b(scam|free\s+crypto|click\s+here\s+http|bit\.ly|telegram\s+tips|fixed\s+match\s+bet)\b/i,
];

// Normalize simple leetspeak obfuscations for abuse checks
function normalizeForModeration(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/[1!|]/g, 'i')
    .replace(/[3]/g, 'e')
    .replace(/[0]/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/[._\-*]+/g, '')
    .replace(/(.)\1{2,}/g, '$1$1');
}

function getActiveProvider() {
  if (config.ai.geminiApiKey) return 'gemini';
  if (config.ai.groqApiKey) return 'groq';
  if (config.ai.openRouterApiKey) return 'openrouter';
  return 'grounded-local';
}

let llmCooldownUntil = 0;
let lastCooldownLogAt = 0;

function isLlmCoolingDown() {
  return Date.now() < llmCooldownUntil;
}

function triggerLlmCooldown(res, fallbackMs = 60_000) {
  const retryAfter = Number(res?.headers?.get?.('retry-after'));
  const waitMs =
    Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(300_000, Math.max(15_000, retryAfter * 1000))
      : fallbackMs;
  llmCooldownUntil = Date.now() + waitMs;
  if (Date.now() - lastCooldownLogAt > 30_000) {
    lastCooldownLogAt = Date.now();
    console.warn(`[ai] ${getActiveProvider()} rate-limited (HTTP 429); backing off to grounded-local for ${Math.round(waitMs / 1000)}s`);
  }
}

export function getAiProviderInfo() {
  const provider = getActiveProvider();
  const cooldownRemainingSeconds = Math.max(0, Math.ceil((llmCooldownUntil - Date.now()) / 1000));
  return {
    provider,
    liveLlm: provider !== 'grounded-local',
    coolingDown: cooldownRemainingSeconds > 0,
    cooldownRemainingSeconds,
    model:
      provider === 'gemini'
        ? config.ai.geminiModel
        : provider === 'groq'
        ? config.ai.groqModel
        : provider === 'openrouter'
        ? config.ai.openRouterModel
        : 'deterministic-grounded-v1',
  };
}

async function callLlm(
  systemPrompt,
  userPrompt,
  { timeoutMs = 4500, maxTokens = 200, temperature = 0.2, jsonMode = false } = {}
) {
  const provider = getActiveProvider();
  if (provider === 'grounded-local' || isLlmCoolingDown()) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        config.ai.geminiModel
      )}:generateContent?key=${encodeURIComponent(config.ai.geminiApiKey)}`;
      const generationConfig = { temperature, maxOutputTokens: maxTokens };
      if (jsonMode) generationConfig.responseMimeType = 'application/json';
      // Disable thinking tokens on Gemini 2.5 Flash so short live commentary/moderation stays sub-second and untruncated
      if (/^gemini-2\.5-flash/i.test(config.ai.geminiModel)) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig,
        }),
      });
      if (res.status === 429) {
        triggerLlmCooldown(res, 120_000);
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      return parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim() || null;
    }

    const endpoint =
      provider === 'groq'
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://openrouter.ai/api/v1/chat/completions';
    const apiKey = provider === 'groq' ? config.ai.groqApiKey : config.ai.openRouterApiKey;
    const model = provider === 'groq' ? config.ai.groqModel : config.ai.openRouterModel;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (res.status === 429) {
      triggerLlmCooldown(res, 60_000);
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extracts numeric tokens from a facts object so we can verify an LLM answer never invents a stat.
 */
export function collectGroundedNumbers(facts) {
  const numbers = new Set(['0', '1', '2', '3', '4', '6', '10', '11', '20']); // cricket base constants
  const raw = JSON.stringify(facts);
  const matches = raw.match(/\d+(?:\.\d+)?/g) || [];
  for (const m of matches) {
    numbers.add(m);
    const asNum = Number(m);
    if (Number.isFinite(asNum)) {
      numbers.add(String(asNum));
      if (Number.isInteger(asNum)) numbers.add(String(asNum));
    }
  }
  return numbers;
}

export function verifyNumbersGrounded(answerText, facts) {
  if (!answerText) return false;
  const allowed = collectGroundedNumbers(facts);
  const found = answerText.match(/\d+(?:\.\d+)?/g) || [];
  for (const token of found) {
    const normalized = String(Number(token));
    if (!allowed.has(token) && !allowed.has(normalized)) {
      return false;
    }
  }
  return true;
}

/**
 * M5: Chat Moderation (deterministic fast check + optional LLM pass).
 */
export async function moderateChatMessage(text) {
  const raw = String(text || '').trim();
  if (!raw) {
    return { allowed: false, reason: 'Message cannot be empty.', engine: 'validation' };
  }
  if (raw.length > 300) {
    return { allowed: false, reason: 'Message exceeds 300 characters.', engine: 'validation' };
  }

  const normalized = normalizeForModeration(raw);
  for (const pattern of ABUSE_PATTERNS) {
    if (pattern.test(raw) || pattern.test(normalized)) {
      return {
        allowed: false,
        reason: 'Message blocked by AI moderation for abusive, hateful, or spam content.',
        engine: 'moderation-rules-v1',
      };
    }
  }

  // Optional LLM moderation for subtle toxicity / threats
  if (getActiveProvider() !== 'grounded-local') {
    const verdict = await callLlm(
      'You are a strict live cricket chat moderator. Reply ONLY with JSON: {"allowed": true} or {"allowed": false, "reason": "short reason"}. Block abuse, slurs, harassment, threats, wishes of injury or harm, hate speech, sexual content, or spam. Allow normal sports banter like "what a six!" or "great bowling!".',
      `Message: ${JSON.stringify(raw)}`,
      { timeoutMs: 5000, maxTokens: 100, temperature: 0, jsonMode: true }
    );
    if (verdict) {
      try {
        const cleaned = verdict.replace(/```json|```/g, '').trim();
        const parsed = JSON.parse(cleaned);
        if (typeof parsed.allowed === 'boolean') {
          return {
            allowed: parsed.allowed,
            reason: parsed.reason || (parsed.allowed ? undefined : 'Flagged by AI moderation.'),
            engine: getActiveProvider(),
          };
        }
      } catch {
        // Ignore unparseable LLM moderation output; rules check already passed
      }
    }
  }

  return { allowed: true, engine: getActiveProvider() };
}

/**
 * M6(a): One-line grounded commentary generated strictly from ball data + scoreboard snapshot.
 */
function deterministicCommentary(ball, scoreboard) {
  const score = `${scoreboard.runs}/${scoreboard.wickets} (${scoreboard.overs})`;
  const b = ball.batter;
  const bw = ball.bowler;
  const ov = ball.overLabel;

  if (ball.wicket) {
    return `${ov} WICKET! ${bw} removes ${b} (${ball.dismissal || 'out'}). Score is now ${score}.`;
  }
  if (ball.extraType === 'wide') {
    const add = ball.totalRuns ?? 1;
    return `${ov} Wide from ${bw} to ${b}, ${add} extra run${add > 1 ? 's' : ''} added. ${score}.`;
  }
  if (ball.extraType === 'no-ball') {
    return `${ov} No-ball by ${bw}! Free hit pressure builds, ${ball.totalRuns} run${ball.totalRuns > 1 ? 's' : ''} off it. ${score}.`;
  }
  if (ball.runs === 6) {
    return `${ov} HUGE SIX! ${b} launches ${bw} over the rope! ${scoreboard.battingTeamName} race to ${score}.`;
  }
  if (ball.runs === 4) {
    return `${ov} FOUR! Crisp stroke from ${b} off ${bw} racing to the boundary. ${score}.`;
  }
  if (ball.runs === 0) {
    return `${ov} Dot ball! ${bw} keeps ${b} quiet and builds pressure. ${score}.`;
  }
  if (ball.runs === 3) {
    return `${ov} Good running! ${b} pushes ${bw} into the gap for three. ${score}.`;
  }
  if (ball.runs === 2) {
    return `${ov} Two runs taken by ${b} off ${bw}, keeping the board ticking. ${score}.`;
  }
  return `${ov} Single rotated by ${b} off ${bw}. ${scoreboard.battingTeamName} at ${score}.`;
}

export async function generateBallCommentary(ball, scoreboard, { skipLlm = false } = {}) {
  const fallback = deterministicCommentary(ball, scoreboard);
  if (skipLlm || getActiveProvider() === 'grounded-local' || isLlmCoolingDown()) return fallback;

  const ballFacts = {
    over: ball.overLabel,
    batter: ball.batter,
    bowler: ball.bowler,
    runs: ball.runs,
    totalRuns: ball.totalRuns,
    extraType: ball.extraType,
    wicket: ball.wicket,
    dismissal: ball.dismissal,
    badge: formatBallBadge(ball),
    team: scoreboard.battingTeamName,
    score: `${scoreboard.runs}/${scoreboard.wickets}`,
    overs: scoreboard.overs,
  };

  const line = await callLlm(
    'You are a crisp T20 cricket commentator. Write EXACTLY one energetic sentence (max 22 words) using ONLY the provided ball JSON facts. Do NOT invent shot names like "switch hit" if uncertain, crowd size, speeds, distances, or stats not in the JSON.',
    JSON.stringify(ballFacts),
    { timeoutMs: 3500, maxTokens: 60, temperature: 0.3 }
  );

  if (!line) return fallback;
  const cleaned = line.replace(/\s+/g, ' ').replace(/^["']|["']$/g, '').trim();
  if (!cleaned || cleaned.length > 220 || !verifyNumbersGrounded(cleaned, ballFacts)) {
    return fallback;
  }
  return cleaned;
}

/**
 * G2: AI Innings summary with exactly 3 highlights grounded in innings stats.
 */
function deterministicInningsSummary(inningsSummary) {
  const top = inningsSummary.topScorer;
  const best = inningsSummary.bestBowler;
  const summary = `${inningsSummary.battingTeamName} finished on ${inningsSummary.runs}/${inningsSummary.wickets} in ${inningsSummary.overs} overs (RR ${inningsSummary.runRate}).`;

  const highlights = [
    top
      ? `Top scorer: ${top.name} made ${top.runs} off ${top.balls} ball${top.balls === 1 ? '' : 's'} (SR ${top.strikeRate}, ${top.fours}×4, ${top.sixes}×6).`
      : `Team posted ${inningsSummary.runs} runs in ${inningsSummary.overs} overs.`,
    best
      ? `Pick of the bowlers: ${best.name} took ${best.wickets}/${best.runsConceded} in ${best.overs} overs (Econ ${best.economy}).`
      : `${inningsSummary.bowlingTeamName} claimed ${inningsSummary.wickets} wicket${inningsSummary.wickets === 1 ? '' : 's'}.`,
    `Boundary count: ${inningsSummary.boundaries.fours} four${inningsSummary.boundaries.fours === 1 ? '' : 's'} and ${inningsSummary.boundaries.sixes} six${inningsSummary.boundaries.sixes === 1 ? '' : 'es'}, with ${inningsSummary.extras.total} extra${inningsSummary.extras.total === 1 ? '' : 's'}.`,
  ];

  return { summary, highlights };
}

export async function generateInningsSummary(inningsSummary, { skipLlm = false } = {}) {
  const fallback = deterministicInningsSummary(inningsSummary);
  if (skipLlm || getActiveProvider() === 'grounded-local' || isLlmCoolingDown()) return fallback;

  const facts = {
    team: inningsSummary.battingTeamName,
    bowlingTeam: inningsSummary.bowlingTeamName,
    runs: inningsSummary.runs,
    wickets: inningsSummary.wickets,
    overs: inningsSummary.overs,
    runRate: inningsSummary.runRate,
    boundaries: inningsSummary.boundaries,
    extras: inningsSummary.extras,
    topScorer: inningsSummary.topScorer,
    bestBowler: inningsSummary.bestBowler,
  };

  const raw = await callLlm(
    'Summarize this cricket innings strictly from the JSON facts. Return ONLY valid JSON: {"summary": "one sentence", "highlights": ["point 1", "point 2", "point 3"]}. Never invent numbers or events.',
    JSON.stringify(facts),
    { timeoutMs: 5500, maxTokens: 250, temperature: 0.2, jsonMode: true }
  );

  if (!raw) return fallback;
  try {
    const cleaned = raw.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(cleaned);
    if (
      typeof parsed.summary === 'string' &&
      Array.isArray(parsed.highlights) &&
      parsed.highlights.length === 3 &&
      verifyNumbersGrounded(parsed.summary + ' ' + parsed.highlights.join(' '), facts)
    ) {
      return {
        summary: parsed.summary.trim(),
        highlights: parsed.highlights.map((h) => String(h).trim()),
      };
    }
  } catch {
    // Fall back safely
  }
  return fallback;
}

/**
 * M6(b): Strictly grounded "Ask the match" Q&A.
 * Never invents numbers; refuses questions that cannot be answered from stored ball data.
 */
const REFUSAL_PATTERNS = [
  /\b(weather|rain|temperature|humidity|wind|forecast|cloud)\b/i,
  /\b(pitch|dew|grass|soil|surface\s+report)\b/i,
  /\b(toss|won\s+the\s+toss|elected\s+to)\b/i,
  /\b(umpire|referee|commentator\s+name|broadcaster|tv\s+channel)\b/i,
  /\b(crowd|attendance|ticket|capacity|salary|net\s+worth|wife|age|height|birthday)\b/i,
  /\b(career|world\s+cup|ipl|all[\s-]time|history|ranking|record\s+in|previous\s+match|head\s+to\s+head)\b/i,
  /\b(who\s+will\s+win|predict|prediction\s+for|guarantee|betting|odds|next\s+ball\s+will)\b/i,
  /\b(president|prime\s+minister|movie|recipe|code|python|javascript|stock|bitcoin|crypto)\b/i,
];

function deterministicAskMatch(question, facts) {
  const q = String(question || '').trim().toLowerCase();
  if (!q) {
    return {
      answer: 'Please ask a question about the current match, such as the score, top scorer, best bowler, or run rate.',
      grounded: true,
      refused: true,
      sources: ['validation'],
    };
  }

  for (const pat of REFUSAL_PATTERNS) {
    if (pat.test(q)) {
      return {
        answer:
          "I can't answer that from the stored match data. I only track ball-by-ball records for this match (score, overs, run rate, batters, bowlers, wickets, extras, boundaries, and recent balls).",
        grounded: true,
        refused: true,
        sources: ['guardrail:out-of-scope'],
      };
    }
  }

  if (facts.innings1.overs === '0.0' && facts.innings1.runs === 0 && facts.recentBalls.length === 0) {
    return {
      answer: "No deliveries have been bowled in this match yet, so I don't have stats to report yet.",
      grounded: true,
      refused: true,
      sources: ['stored:balls(0)'],
    };
  }

  // Player-specific lookup
  const allBatters = [
    ...facts.innings1.batters.map((b) => ({ ...b, team: facts.innings1.team })),
    ...facts.innings2.batters.map((b) => ({ ...b, team: facts.innings2.team })),
  ];
  const allBowlers = [
    ...facts.innings1.bowlers.map((bw) => ({ ...bw, team: facts.innings1.team })),
    ...facts.innings2.bowlers.map((bw) => ({ ...bw, team: facts.innings2.team })),
  ];

  // Check if question mentions a known player specifically
  const mentionedBatter = allBatters.find((b) => {
    const parts = b.name.toLowerCase().split(' ');
    return q.includes(b.name.toLowerCase()) || parts.some((p) => p.length > 3 && q.includes(p));
  });
  const mentionedBowler = allBowlers.find((bw) => {
    const parts = bw.name.toLowerCase().split(' ');
    return q.includes(bw.name.toLowerCase()) || parts.some((p) => p.length > 3 && q.includes(p));
  });

  if (mentionedBatter && !q.includes('top scorer') && !q.includes('best bowler')) {
    const status = mentionedBatter.out ? `out (${mentionedBatter.dismissal})` : 'not out';
    const bowlNote = mentionedBowler
      ? ` With the ball: ${mentionedBowler.wickets}/${mentionedBowler.runsConceded} in ${mentionedBowler.overs} overs (Econ ${mentionedBowler.economy}).`
      : '';
    return {
      answer: `${mentionedBatter.name} (${mentionedBatter.team}) has scored ${mentionedBatter.runs} runs off ${mentionedBatter.balls} balls (${mentionedBatter.fours} fours, ${mentionedBatter.sixes} sixes, SR ${mentionedBatter.strikeRate}) — ${status}.${bowlNote}`,
      grounded: true,
      refused: false,
      sources: ['stored:batters', ...(mentionedBowler ? ['stored:bowlers'] : [])],
    };
  }

  if (mentionedBowler && !q.includes('top scorer') && !q.includes('best bowler')) {
    return {
      answer: `${mentionedBowler.name} (${mentionedBowler.team}) has bowled ${mentionedBowler.overs} overs, conceding ${mentionedBowler.runsConceded} runs and taking ${mentionedBowler.wickets} wicket${mentionedBowler.wickets === 1 ? '' : 's'} (Econ ${mentionedBowler.economy}).`,
      grounded: true,
      refused: false,
      sources: ['stored:bowlers'],
    };
  }

  // Top scorer / highest runs / leading batter
  if (/(top\s*scorer|highest\s*(score|run)|most\s*runs|leading\s*(scorer|batter)|best\s*batter|who\s*scored\s*the\s*most)/.test(q)) {
    const t = facts.topScorer;
    if (!t) {
      return {
        answer: 'No batters have scored yet in the stored match data.',
        grounded: true,
        refused: true,
        sources: ['stored:batters'],
      };
    }
    return {
      answer: `The top scorer in the match is ${t.name} (${t.team}) with ${t.runs} runs off ${t.balls} ball${t.balls === 1 ? '' : 's'} (${t.fours} fours, ${t.sixes} sixes, SR ${t.strikeRate}, ${t.out ? t.dismissal : 'not out'}).`,
      grounded: true,
      refused: false,
      sources: ['stored:batters'],
    };
  }

  // Best bowler / most wickets / leading wicket taker
  if (/(best\s*bowler|most\s*wickets|leading\s*wicket|top\s*bowler|highest\s*wicket)/.test(q)) {
    const bw = facts.bestBowler;
    if (!bw) {
      return {
        answer: 'No bowling figures are recorded yet in this match.',
        grounded: true,
        refused: true,
        sources: ['stored:bowlers'],
      };
    }
    return {
      answer: `The best bowler so far is ${bw.name} (${bw.team}) with ${bw.wickets} wicket${bw.wickets === 1 ? '' : 's'} for ${bw.runsConceded} runs in ${bw.overs} overs (Econ ${bw.economy}).`,
      grounded: true,
      refused: false,
      sources: ['stored:bowlers'],
    };
  }

  // Required run rate / target / chase
  if (/(target|need|required|chase|to\s*win|rrr)/.test(q)) {
    if (facts.target !== null) {
      if (facts.result) {
        return {
          answer: `The chase is complete: ${facts.result}. Target was ${facts.target}.`,
          grounded: true,
          refused: false,
          sources: ['stored:scoreboard'],
        };
      }
      return {
        answer: `${facts.battingTeam} need ${facts.requiredRuns} runs from ${facts.ballsRemaining} balls to chase the target of ${facts.target} (RRR ${facts.requiredRunRate}).`,
        grounded: true,
        refused: false,
        sources: ['stored:scoreboard'],
      };
    }
    return {
      answer: `The target isn't set yet — ${facts.battingTeam} are currently batting in Innings 1 at ${facts.score} (${facts.overs} overs).`,
      grounded: true,
      refused: false,
      sources: ['stored:scoreboard'],
    };
  }

  // Run rate
  if (/(run\s*rate|crr|scoring\s*rate)/.test(q)) {
    return {
      answer: `${facts.battingTeam}'s current run rate is ${facts.runRate} runs per over (${facts.score} in ${facts.overs} overs).`,
      grounded: true,
      refused: false,
      sources: ['stored:scoreboard'],
    };
  }

  // Sixes / fours / boundaries
  if (/(six|four|boundar)/.test(q)) {
    return {
      answer: `So far in the match there have been ${facts.totalFours} fours and ${facts.totalSixes} sixes (Inn 1: ${facts.innings1.boundaries.fours}×4, ${facts.innings1.boundaries.sixes}×6; Inn 2: ${facts.innings2.boundaries.fours}×4, ${facts.innings2.boundaries.sixes}×6).`,
      grounded: true,
      refused: false,
      sources: ['stored:balls'],
    };
  }

  // Extras
  if (/(extra|wide|no[\s-]?ball)/.test(q)) {
    const e1 = facts.innings1.extras;
    const e2 = facts.innings2.extras;
    return {
      answer: `Extras so far — Inn 1 (${facts.innings1.team}): ${e1.total} (${e1.wides} wides, ${e1.noBalls} no-balls); Inn 2 (${facts.innings2.team}): ${e2.total} (${e2.wides} wides, ${e2.noBalls} no-balls).`,
      grounded: true,
      refused: false,
      sources: ['stored:balls'],
    };
  }

  // Wickets / fall of wickets
  if (/(wicket|out|dismiss|fall\s*of)/.test(q)) {
    const fow =
      facts.currentInnings === 2 ? facts.innings2.fallOfWickets : facts.innings1.fallOfWickets;
    if (fow.length === 0) {
      return {
        answer: `No wickets have fallen in the current innings yet (${facts.battingTeam} ${facts.score} in ${facts.overs} overs). Total match wickets: ${facts.totalWickets}.`,
        grounded: true,
        refused: false,
        sources: ['stored:fallOfWickets'],
      };
    }
    const list = fow.map((w) => `${w.wicketNumber}-${w.runs} (${w.batter}, ${w.over})`).join(', ');
    return {
      answer: `${facts.battingTeam} have lost ${facts.wickets} wicket${facts.wickets === 1 ? '' : 's'} (match total: ${facts.totalWickets}). Fall of wickets: ${list}.`,
      grounded: true,
      refused: false,
      sources: ['stored:fallOfWickets'],
    };
  }

  // Last ball / recent delivery / what just happened
  if (/(last\s*ball|recent|latest|just\s*happened|previous\s*ball)/.test(q)) {
    const last = facts.recentBalls[0];
    if (!last) {
      return {
        answer: 'No recent deliveries are recorded yet.',
        grounded: true,
        refused: true,
        sources: ['stored:balls'],
      };
    }
    const desc = last.wicket
      ? `a WICKET (${last.dismissal || 'out'})`
      : last.extraType
      ? `${last.extraType} (${last.totalRuns} run${last.totalRuns === 1 ? '' : 's'})`
      : `${last.totalRuns} run${last.totalRuns === 1 ? '' : 's'}`;
    return {
      answer: `Last ball (#${last.seq}, Over ${last.over}): ${last.bowler} to ${last.batter} — ${desc}. Current score: ${facts.score} (${facts.overs}).`,
      grounded: true,
      refused: false,
      sources: ['stored:recentBalls'],
    };
  }

  // Current batters / crease / bowler
  if (/(batting|at\s*the\s*crease|striker|who\s*is\s*bowling|current\s*bowler)/.test(q)) {
    return {
      answer: `At the crease for ${facts.battingTeam}: ${facts.striker.name} ${facts.striker.runs} (${facts.striker.balls})* and ${facts.nonStriker.name} ${facts.nonStriker.runs} (${facts.nonStriker.balls}). Current bowler: ${facts.currentBowler.name} (${facts.currentBowler.wickets}/${facts.currentBowler.runsConceded} in ${facts.currentBowler.overs} overs).`,
      grounded: true,
      refused: false,
      sources: ['stored:scoreboard'],
    };
  }

  // Current score / summary / result / status
  if (/(score|status|winning|won|result|match|how\s*many\s*runs|overs|summary)/.test(q)) {
    const resultLine = facts.result ? ` Result: ${facts.result}.` : '';
    const targetLine = facts.target !== null && !facts.result ? ` Chasing ${facts.target} (${facts.requiredRuns} off ${facts.ballsRemaining} balls).` : '';
    return {
      answer: `${facts.battingTeam} are ${facts.score} in ${facts.overs} overs (RR ${facts.runRate}) against ${facts.bowlingTeam}.${targetLine}${resultLine}`,
      grounded: true,
      refused: false,
      sources: ['stored:scoreboard'],
    };
  }

  // Over-by-over
  if (/(over\s*by\s*over|each\s*over|last\s*over|overs\s*summary)/.test(q)) {
    const activeInn = facts.currentInnings === 2 ? facts.innings2 : facts.innings1;
    if (activeInn.overTotals.length === 0) {
      return {
        answer: 'No completed or active overs are recorded yet in the current innings.',
        grounded: true,
        refused: true,
        sources: ['stored:overTotals'],
      };
    }
    const summary = activeInn.overTotals
      .map((o) => `Ov ${o.over}: ${o.runs}r/${o.wickets}w`)
      .join(', ');
    return {
      answer: `${activeInn.team} over-by-over: ${summary}.`,
      grounded: true,
      refused: false,
      sources: ['stored:overTotals'],
    };
  }

  // Refuse anything outside verifiable match data rather than guessing
  return {
    answer:
      "I can only answer questions supported by this match's stored ball-by-ball data (score, overs, run rate, target, top scorer, best bowler, player figures, boundaries, extras, wickets, or recent deliveries). Try asking 'Who is the top scorer?' or 'What is the current run rate?'",
    grounded: true,
    refused: true,
    sources: ['guardrail:insufficient-data'],
  };
}

export async function answerMatchQuestion(question, facts) {
  const deterministic = deterministicAskMatch(question, facts);

  // Always respect hard out-of-scope refusals without risking LLM hallucination
  if (deterministic.sources.includes('guardrail:out-of-scope') || deterministic.sources.includes('validation')) {
    return { ...deterministic, engine: 'guardrail-v1' };
  }

  if (getActiveProvider() === 'grounded-local') {
    return { ...deterministic, engine: 'grounded-local-v1' };
  }

  const systemPrompt = [
    'You are "Ask the match" for Krikbuzz Live, a strict factual cricket stats assistant.',
    'Answer using ONLY the provided MatchFacts JSON.',
    'NEVER invent, estimate, or extrapolate any number, stat, player, venue detail, weather, toss, or career record not explicitly present in the JSON.',
    'If the question cannot be answered from MatchFacts JSON, clearly refuse and state that the stored match data does not contain that information.',
    'Reply ONLY with valid JSON: {"answer": "...", "refused": false}. Set "refused": true if refusing.',
  ].join(' ');

  const raw = await callLlm(
    systemPrompt,
    `Question: ${String(question).trim()}\nMatchFacts:\n${JSON.stringify(facts)}`,
    { timeoutMs: 6500, maxTokens: 240, temperature: 0, jsonMode: true }
  );

  if (!raw) return { ...deterministic, engine: 'grounded-local-fallback' };

  try {
    const cleaned = raw.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(cleaned);
    if (typeof parsed.answer === 'string' && parsed.answer.trim()) {
      // Post-generation numeric grounding guardrail: reject ANY ungrounded number!
      if (!verifyNumbersGrounded(parsed.answer, facts)) {
        return {
          ...deterministic,
          engine: 'guardrail-replaced-hallucinated-number',
        };
      }
      return {
        answer: parsed.answer.trim(),
        grounded: true,
        refused: Boolean(parsed.refused),
        sources: [`llm:${getActiveProvider()}`, 'verified:numeric-guardrail'],
        engine: getActiveProvider(),
      };
    }
  } catch {
    // Fall back safely
  }

  return { ...deterministic, engine: 'grounded-local-fallback' };
}
