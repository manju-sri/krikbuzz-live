// Match statistics derived ONLY from stored balls, plus the deterministic "Ask the match" answerer.
// Anything computed here is a fact; the LLM is only ever allowed to rephrase/answer from these facts.
import { oversStr } from './score.js';

const r1 = (n) => +n.toFixed(1);
const r2 = (n) => +n.toFixed(2);

export function buildFacts(balls, sum, match) {
  const innings = sum.innings.map((inn) => {
    const bs = balls.filter((b) => b.innings === inn.innings);
    const bowlingTeam = sum.teams[inn.innings === 1 ? 1 : 0];
    const batters = new Map();
    const bowlers = new Map();
    const fow = [];
    let runs = 0, wickets = 0, legal = 0, fours = 0, sixes = 0, wides = 0, noballs = 0;
    for (const b of bs) {
      runs += b.total;
      if (b.legal) legal++;
      let bt = batters.get(b.batter);
      if (!bt) batters.set(b.batter, (bt = { name: b.batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: null }));
      bt.runs += b.runs;
      if (b.extraType !== 'wide') bt.balls++;
      if (b.runs === 4) { bt.fours++; fours++; }
      if (b.runs === 6) { bt.sixes++; sixes++; }
      let bw = bowlers.get(b.bowler);
      if (!bw) bowlers.set(b.bowler, (bw = { name: b.bowler, legalBalls: 0, runsConceded: 0, wickets: 0, wides: 0, noBalls: 0 }));
      bw.runsConceded += b.total;
      if (b.legal) bw.legalBalls++;
      if (b.extraType === 'wide') { bw.wides++; wides++; }
      if (b.extraType === 'noball') { bw.noBalls++; noballs++; }
      if (b.wicket) {
        wickets++;
        bt.out = true;
        bt.dismissal = b.wicketKind;
        if (b.wicketKind !== 'run out') bw.wickets++;
        fow.push({ score: `${runs}/${wickets}`, batter: b.batter, over: b.label, kind: b.wicketKind });
      }
    }
    return {
      innings: inn.innings,
      battingTeam: inn.battingTeam,
      bowlingTeam,
      runs: inn.runs,
      wickets: inn.wickets,
      overs: inn.overs,
      runRate: inn.runRate,
      complete: inn.complete,
      extras: { total: inn.extras, wides, noBalls: noballs },
      fours,
      sixes,
      batters: [...batters.values()].map((b) => ({ ...b, strikeRate: b.balls ? r1((b.runs * 100) / b.balls) : 0 })),
      bowlers: [...bowlers.values()].map((b) => ({
        ...b,
        overs: oversStr(b.legalBalls),
        economy: b.legalBalls ? r2((b.runsConceded * 6) / b.legalBalls) : 0,
      })),
      overRuns: inn.overRuns.map((o) => ({ overNumber: o.over + 1, runs: o.runs, wickets: o.wickets })),
      fallOfWickets: fow,
    };
  });
  const last = balls.slice(-6).map((b) => ({
    ball: b.label, batter: b.batter, bowler: b.bowler, runsOffBat: b.runs, extras: b.extras, extraType: b.extraType, wicket: b.wicket, wicketKind: b.wicketKind,
  }));
  return {
    match: { title: match.title, overs: sum.overs },
    status: balls.length === 0 ? 'not started' : sum.complete ? 'completed' : 'live',
    result: sum.result,
    target: sum.target,
    chase: sum.chase,
    ballsBowled: balls.length,
    innings: innings.filter((i) => i.battingTeam && balls.some((b) => b.innings === i.innings)),
    lastBalls: last,
  };
}

const numTokens = (s) => String(s).match(/\d+(?:\.\d+)?/g) || [];
/** Every number an answer may legitimately contain. */
export const allowedNumbers = (facts) => new Set(numTokens(JSON.stringify(facts)));
/** Guardrail: reject an LLM answer that contains a number which is not present in the facts. */
export function numbersGrounded(answer, facts) {
  const allowed = allowedNumbers(facts);
  return numTokens(answer).every((n) => allowed.has(n));
}

const REFUSAL =
  "I can only answer from this match's recorded ball-by-ball data (scores, batters, bowlers, boundaries, extras). I don't have that information.";
export const NO_DATA = 'No balls have been bowled in this match yet, so there is nothing to report.';

const allBatters = (f) => f.innings.flatMap((i) => i.batters.map((b) => ({ ...b, team: i.battingTeam, innings: i.innings })));
const allBowlers = (f) => f.innings.flatMap((i) => i.bowlers.map((b) => ({ ...b, team: i.bowlingTeam, innings: i.innings })));
const cur = (f) => f.innings[f.innings.length - 1];

/**
 * Deterministic answers for the common questions. Returns a string, or null when the question is not
 * one we can answer by rule (the caller may then try the LLM, whose output is validated against the facts).
 */
export function answerDeterministic(question, facts) {
  const q = question.toLowerCase().replace(/[?!.,]/g, ' ').replace(/\s+/g, ' ').trim();
  if (/\b(will|going to|gonna|chances?|probability|predict|forecast|tomorrow|next match|favou?rite)\b/.test(q)) {
    return "I can't predict the future. I can only report what has happened in this match so far.";
  }
  const outside = outsideScope(question, facts);
  if (outside) return outside;
  if (!facts.innings.length) return NO_DATA;
  const c = cur(facts);

  if (/\b(who won|winner|result|who is winning|who's winning)\b/.test(q)) {
    if (facts.result) return `${facts.result}.`;
    const chase = facts.chase;
    if (chase) return `The match is in progress. ${c.battingTeam} need ${chase.runsNeeded} runs from ${chase.ballsRemaining} balls.`;
    return `The match is in progress. ${c.battingTeam} are ${c.runs}/${c.wickets} after ${c.overs} overs.`;
  }
  if (/\b(target|need|required|require|chasing|chase)\b/.test(q)) {
    if (!facts.target) return 'The first innings is still in progress, so there is no target yet.';
    if (facts.chase) return `The target is ${facts.target}. ${c.battingTeam} need ${facts.chase.runsNeeded} more runs from ${facts.chase.ballsRemaining} balls (required rate ${facts.chase.requiredRate}).`;
    return `The target was ${facts.target}.${facts.result ? ' ' + facts.result + '.' : ''}`;
  }
  if (/(top|highest|leading|best|most).*(scor|bats|run)|most runs|who (has |have )?(scored|made) (the )?most/.test(q)) {
    const bats = allBatters(facts).sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    const top = bats[0];
    const ties = bats.filter((b) => b.runs === top.runs && b.balls === top.balls);
    if (ties.length > 1) return `${ties.map((t) => t.name).join(' and ')} are joint top scorers with ${top.runs} runs off ${top.balls} balls each.`;
    return `${top.name} (${top.team}) is the top scorer with ${top.runs} runs off ${top.balls} balls${top.out ? '' : ' (not out)'}.`;
  }
  if (/(most|top|leading|best).*(wicket|bowl)|who (has |have )?(taken|took) (the )?most|wicket.?taker/.test(q)) {
    const bw = allBowlers(facts).sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded);
    const top = bw[0];
    if (!top || top.wickets === 0) return 'No bowler has taken a wicket yet.';
    return `${top.name} (${top.team}) has the most wickets: ${top.wickets} for ${top.runsConceded} in ${top.overs} overs.`;
  }
  if (/\b(run rate|runrate|rr)\b/.test(q)) {
    return `${c.battingTeam}'s run rate is ${c.runRate} after ${c.overs} overs (${c.runs}/${c.wickets}).`;
  }
  if (/how many wickets|wickets (down|fallen|lost|so far)/.test(q)) {
    return `${c.battingTeam} have lost ${c.wickets} wicket${c.wickets === 1 ? '' : 's'} (${c.runs}/${c.wickets} after ${c.overs} overs).`;
  }
  if (/\b(sixes|six|fours|four|boundaries|boundary)\b/.test(q)) {
    const parts = facts.innings.map((i) => `${i.battingTeam}: ${i.fours} fours and ${i.sixes} sixes`);
    return parts.join('; ') + '.';
  }
  if (/\b(extras|wides?|no.?balls?)\b/.test(q)) {
    return facts.innings.map((i) => `${i.battingTeam} received ${i.extras.total} extras (${i.extras.wides} wides, ${i.extras.noBalls} no-balls)`).join('; ') + '.';
  }
  if (/last over/.test(q)) {
    const o = c.overRuns[c.overRuns.length - 1];
    return o ? `Over ${o.overNumber} of the ${c.battingTeam} innings produced ${o.runs} run${o.runs === 1 ? '' : 's'}${o.wickets ? ` and ${o.wickets} wicket${o.wickets > 1 ? 's' : ''}` : ''}.` : NO_DATA;
  }
  if (/last ball|latest ball|previous ball/.test(q)) {
    const b = facts.lastBalls[facts.lastBalls.length - 1];
    if (!b) return NO_DATA;
    const what = b.wicket ? `a wicket (${b.wicketKind})` : b.extraType ? `a ${b.extraType} (${b.extras} extra)${b.runsOffBat ? ` plus ${b.runsOffBat} off the bat` : ''}` : `${b.runsOffBat} run${b.runsOffBat === 1 ? '' : 's'}`;
    return `On ball ${b.ball}, ${b.bowler} to ${b.batter}: ${what}.`;
  }
  if (/\b(score|scoreboard|total|how many runs)\b/.test(q) && !playerMention(q, facts)) {
    return facts.innings
      .map((i) => `${i.battingTeam} ${i.runs}/${i.wickets} (${i.overs} ov, RR ${i.runRate})${i.complete ? ' - innings complete' : ''}`)
      .join('; ') + '.';
  }
  const p = playerMention(q, facts);
  if (p) return playerAnswer(p, facts);
  return null;
}

const OUT_OF_SCOPE = /\b(career|test (match|cricket|score|record)|odis?|t20is?|ipl|world cup|series|season|tournament|all.?time|record|records|average|averages|history|born|age|salary|net worth|weather|forecast|toss|venue|stadium|captain|coach)\b/i;
const STOP = new Set(['who', 'what', 'how', 'which', 'when', 'where', 'why', 'is', 'are', 'was', 'were', 'the', 'a', 'an', 'in', 'of', 'to', 'tell', 'me', 'about', 'did', 'does', 'do', 'has', 'have', 'many', 'much', 'top', 'over', 'last', 'first', 'second', 'innings', 'match', 'current', 'i', "i'm", 'ok', 'so', 'and', 'or', 'but', 'please', 'can', 'could', 'show', 'give']);

/** Guard: refuse questions about people/competitions that are not in THIS match's data (stops "top scorer" matching "Tendulkar's highest score"). */
function outsideScope(question, facts) {
  if (OUT_OF_SCOPE.test(question)) return REFUSAL;
  const known = new Set();
  const add = (t) => String(t || '').toLowerCase().split(/\s+/).forEach((w) => w && known.add(w));
  for (const i of facts.innings) {
    add(i.battingTeam); add(i.bowlingTeam);
    i.batters.forEach((b) => add(b.name)); i.bowlers.forEach((b) => add(b.name));
  }
  add(facts.match.title);
  const words = question.replace(/[?!.,;:]/g, ' ').split(/\s+/).filter(Boolean);
  const unknown = words.filter((w, idx) => {
    if (idx === 0) return false;
    const base = w.replace(/['\u2019]s$/i, '');
    return /^[A-Z][a-z]{2,}$/.test(base) && !known.has(base.toLowerCase()) && !STOP.has(base.toLowerCase());
  });
  if (unknown.length) return `I don't have any data about ${unknown.map((u) => u.replace(/['\u2019]s$/i, '')).join(' ')} in this match, so I can't answer that.`;
  return null;
}

function playerMention(q, facts) {
  const names = new Set([...allBatters(facts).map((b) => b.name), ...allBowlers(facts).map((b) => b.name)]);
  const hits = [...names].filter((n) => {
    const [first, ...rest] = n.toLowerCase().split(' ');
    const last = rest.join(' ');
    return q.includes(n.toLowerCase()) || (last && q.split(' ').includes(last)) || q.split(' ').includes(first);
  });
  return hits.length === 1 ? hits[0] : null;
}

function playerAnswer(name, facts) {
  const bats = allBatters(facts).filter((b) => b.name === name);
  const bowls = allBowlers(facts).filter((b) => b.name === name);
  const parts = [];
  for (const b of bats) parts.push(`${b.name} scored ${b.runs} off ${b.balls} balls (${b.fours} fours, ${b.sixes} sixes, strike rate ${b.strikeRate})${b.out ? `, out ${b.dismissal}` : ', not out'}`);
  for (const b of bowls) parts.push(`${b.name} has bowled ${b.overs} overs, conceding ${b.runsConceded} runs and taking ${b.wickets} wicket${b.wickets === 1 ? '' : 's'} (economy ${b.economy})`);
  return parts.length ? parts.join('. ') + '.' : null;
}

/** Deterministic innings highlights (used as the fallback when the LLM is unavailable). */
export function templateHighlights(facts, inningsNo) {
  const inn = facts.innings.find((i) => i.innings === inningsNo);
  if (!inn) return [];
  const out = [`${inn.battingTeam} finished on ${inn.runs}/${inn.wickets} in ${inn.overs} overs (run rate ${inn.runRate}).`];
  const top = [...inn.batters].sort((a, b) => b.runs - a.runs)[0];
  if (top) out.push(`${top.name} top-scored with ${top.runs} off ${top.balls} balls, including ${top.fours} fours and ${top.sixes} sixes.`);
  const bw = [...inn.bowlers].sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0];
  if (bw) out.push(`${bw.name} was the pick of the bowlers with ${bw.wickets} wicket${bw.wickets === 1 ? '' : 's'} for ${bw.runsConceded} in ${bw.overs} overs.`);
  return out.slice(0, 3);
}
export { REFUSAL };
