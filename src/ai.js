// AI layer: commentary, moderation, Ask-the-match, innings summary.
// Design rules (these are the answers to "how do you stop the AI inventing stats?"):
//  1. The LLM never sees more than it needs: commentary gets ONE ball; Q&A/summary get a facts JSON computed from stored balls.
//  2. Every LLM output is validated: numbers must exist in the facts the model was given, otherwise we discard it.
//  3. Every feature has a deterministic fallback, so a slow/failed/rate-limited LLM never blocks the feed or hallucinates.
import { moderateByRules } from './moderation.js';
import { answerDeterministic, buildFacts, numbersGrounded, REFUSAL, templateHighlights } from './stats.js';

function providersFromEnv(env) {
  const list = [];
  if (env.GROQ_API_KEY) list.push({ name: 'groq', base: 'https://api.groq.com/openai/v1', key: env.GROQ_API_KEY, fast: env.GROQ_MODEL_FAST || 'llama-3.1-8b-instant', smart: env.GROQ_MODEL || 'llama-3.3-70b-versatile' });
  if (env.GEMINI_API_KEY) list.push({ name: 'gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', key: env.GEMINI_API_KEY, fast: env.GEMINI_MODEL_FAST || 'gemini-3.5-flash-lite', smart: env.GEMINI_MODEL || 'gemini-3.5-flash-lite' });
  if (env.OPENROUTER_API_KEY) list.push({ name: 'openrouter', base: 'https://openrouter.ai/api/v1', key: env.OPENROUTER_API_KEY, fast: env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free', smart: env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free' });
  if (env.LLM_BASE_URL && env.LLM_API_KEY) list.push({ name: 'custom', base: env.LLM_BASE_URL.replace(/\/$/, ''), key: env.LLM_API_KEY, fast: env.LLM_MODEL || 'default', smart: env.LLM_MODEL || 'default' });
  return list.map((p) => ({ ...p, failures: 0, until: 0 }));
}

// ---------- deterministic fallbacks (grounded in the ball itself) ----------
const pick = (arr, seq) => arr[Math.abs(seq) % arr.length];
export function templateCommentary(b) {
  const who = `${b.bowler} to ${b.batter}`;
  if (b.wicket) return pick([`OUT! ${who}, and that's ${b.wicketKind}. The batter has to walk back.`, `Gone! ${b.bowler} strikes - ${b.batter} departs, ${b.wicketKind}.`, `Wicket! ${b.batter} is out ${b.wicketKind}, ${b.bowler} celebrates.`], b.seq);
  if (b.extraType === 'wide') return pick([`${who}: wide down the leg side, an extra run.`, `Wayward from ${b.bowler}, that's a wide.`], b.seq);
  if (b.extraType === 'noball') return pick([`No-ball from ${b.bowler}! ${b.runs ? `${b.batter} makes it count, ${b.runs} off the bat.` : 'Free hit territory.'}`, `${who}: overstepped, a no-ball.`], b.seq);
  if (b.runs === 6) return pick([`SIX! ${b.batter} sends ${b.bowler} sailing over the rope.`, `Massive hit! ${b.batter} clears the boundary for six.`, `${who}: smashed for a maximum!`], b.seq);
  if (b.runs === 4) return pick([`FOUR! ${b.batter} finds the gap, races away to the fence.`, `${who}: crisp shot, four runs.`, `Beautifully timed by ${b.batter}, that's four.`], b.seq);
  if (b.runs === 0) return pick([`${who}: dot ball, well bowled.`, `Defended solidly by ${b.batter}, no run.`, `${b.bowler} keeps it tight, nothing off that ball.`], b.seq);
  return pick([`${who}: ${b.runs} run${b.runs > 1 ? 's' : ''}, worked away.`, `${b.batter} nudges it for ${b.runs}.`, `Quick ${b.runs === 1 ? 'single' : b.runs + ' runs'} taken by ${b.batter}.`], b.seq);
}

const COMMENTARY_SYSTEM =
  'You are a live cricket commentator. Write EXACTLY ONE short line (max 22 words) about the single delivery in the JSON. ' +
  'Use only facts present in the JSON (names, runs, extra type, wicket). Do NOT mention team scores, totals, averages, records, ' +
  'milestones or any number that is not in the JSON. No hashtags, no quotes, plain text.';

export function createAI(env = process.env, { fetchImpl = globalThis.fetch, timeoutMs = 3500 } = {}) {
  const providers = providersFromEnv(env);
  const enabled = providers.length > 0;
  let inflight = 0;
  // Token bucket for commentary calls so a free-tier quota is spent on the most interesting balls first.
  const rpm = Math.max(1, Number(env.AI_COMMENTARY_RPM) || 12);
  let tokens = rpm, refilled = Date.now();
  const takeToken = (notable) => {
    const now = Date.now();
    tokens = Math.min(rpm, tokens + ((now - refilled) / 60_000) * rpm);
    refilled = now;
    const reserve = notable ? 1 : Math.ceil(rpm / 2); // routine balls only use the bucket's upper half
    if (tokens < reserve) return false;
    tokens -= 1;
    return true;
  };
  const lastLog = new Map();
  const logFail = (name, msg) => { // throttled: one line per provider/message per minute, never includes keys
    const k = `${name}:${msg}`;
    if (Date.now() - (lastLog.get(k) || 0) < 60_000) return;
    lastLog.set(k, Date.now());
    console.warn(`[ai] ${name} call failed: ${msg}`);
  };

  async function complete({ system, user, tier = 'fast', maxTokens = 120, temperature = 0.7, timeout = timeoutMs }) {
    let lastErr = new Error('no LLM provider configured');
    for (const p of providers) {
      if (Date.now() < p.until) continue; // circuit breaker
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      try {
        const res = await fetchImpl(`${p.base}/chat/completions`, {
          method: 'POST',
          signal: ctl.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
          body: JSON.stringify({
            model: tier === 'smart' ? p.smart : p.fast,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            max_tokens: maxTokens,
            temperature,
            ...(p.name === 'gemini' ? { reasoning_effort: 'none' } : {}), // thinking tokens would eat the small budget
          }),
        });
        if (!res.ok) {
          p.failures++;
          if (res.status === 429 || p.failures >= 4) p.until = Date.now() + (res.status === 429 ? 30_000 : 60_000);
          let detail = '';
          try { detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 200); } catch { /* ignore */ }
          throw new Error(`${p.name} HTTP ${res.status} ${detail}`);
        }
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (!text) throw new Error(`${p.name} empty response`);
        p.failures = 0;
        return text;
      } catch (e) {
        lastErr = e;
        if (e.name === 'AbortError') p.failures++;
        logFail(p.name, e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 240));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr;
  }

  const parseJson = (t) => {
    const m = t.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  };

  return {
    enabled,
    providers: providers.map((p) => p.name),
    complete,

    /** One line per ball, from ball data only. Never throws; always resolves to a usable line. */
    async commentary(ball) {
      const fallback = { text: templateCommentary(ball), source: 'template' };
      if (!enabled || inflight >= 4) return fallback; // shed load rather than queue
      const notable = ball.wicket || ball.runs >= 4 || !!ball.extraType;
      if (!takeToken(notable)) return fallback; // over the per-minute budget: grounded template instead
      inflight++;
      try {
        const input = {
          over: ball.label, bowler: ball.bowler, batter: ball.batter, runsOffBat: ball.runs,
          extras: ball.extras, extraType: ball.extraType, wicket: ball.wicket, wicketKind: ball.wicketKind,
        };
        let text = await complete({ system: COMMENTARY_SYSTEM, user: JSON.stringify(input), tier: 'fast', maxTokens: 100, timeout: 6000 });
        text = text.split('\n')[0].replace(/^["'\s]+|["'\s]+$/g, '');
        // Guardrail: any number in the line must come from this ball's own data.
        if (!text || text.length > 220 || !numbersGrounded(text, input)) return fallback;
        if (ball.wicket && !/out|wicket|gone|dismiss|bowled|caught|lbw|run.?out|departs|falls|trapped/i.test(text)) return fallback;
        return { text, source: 'llm' };
      } catch {
        return fallback;
      } finally {
        inflight--;
      }
    },

    /** Rules first (cheap, deterministic), then the LLM for contextual abuse. Fails open to the rules verdict. */
    async moderate(text) {
      const r = moderateByRules(text);
      if (!r.allowed || !enabled) return r;
      try {
        const out = await complete({
          system:
            'You moderate a live cricket fan chat. Decide if the message is abusive: slurs, hate speech, harassment, personal insults, ' +
            'threats, sexual content or doxxing. Passionate criticism of play ("terrible shot", "worst over") is ALLOWED. ' +
            'Reply with JSON only: {"abusive": true|false, "reason": "<5 words>"}',
          user: text,
          tier: 'fast',
          maxTokens: 40,
          temperature: 0,
          timeout: 2500,
        });
        const j = parseJson(out);
        if (j && j.abusive === true) return { allowed: false, reason: String(j.reason || 'abusive content').slice(0, 60), layer: 'llm' };
      } catch {
        /* LLM unavailable: rules verdict stands */
      }
      return { allowed: true };
    },

    /** "Ask the match": deterministic answers first; LLM only for the rest, validated against the facts. */
    async ask(question, { balls, sum, match }) {
      const facts = buildFacts(balls, sum, match);
      const det = answerDeterministic(question, facts);
      if (det) return { answer: det, source: 'data' };
      if (!enabled) return { answer: REFUSAL, source: 'refusal' };
      try {
        const out = await complete({
          system:
            'You answer questions about ONE live cricket match using ONLY the FACTS JSON provided. ' +
            'Rules: never use outside knowledge; never estimate or invent numbers; every number in your answer must appear in FACTS; ' +
            'if FACTS cannot answer (other matches, players not listed, predictions, opinions, trivia), reply exactly: ' +
            '"I can only answer from this match\'s recorded data, and that is not in it." Keep it under 50 words.',
          user: `FACTS:\n${JSON.stringify(facts)}\n\nQUESTION: ${question}`,
          tier: 'smart',
          maxTokens: 160,
          temperature: 0,
          timeout: 6000,
        });
        if (!numbersGrounded(out, facts)) return { answer: REFUSAL, source: 'refusal' };
        return { answer: out, source: 'llm' };
      } catch {
        return { answer: REFUSAL, source: 'refusal' };
      }
    },

    /** G2: three highlights when an innings ends. */
    async summarize(facts, inningsNo) {
      const fallback = { highlights: templateHighlights(facts, inningsNo), source: 'template' };
      if (!enabled) return fallback;
      const inn = facts.innings.find((i) => i.innings === inningsNo);
      if (!inn) return fallback;
      try {
        const out = await complete({
          system:
            'Write exactly 3 short highlights (one sentence each) of the cricket innings in the FACTS JSON. Use only facts present; ' +
            'every number must appear in FACTS. Reply with JSON only: {"highlights": ["...","...","..."]}',
          user: JSON.stringify(inn),
          tier: 'smart',
          maxTokens: 220,
          temperature: 0.3,
          timeout: 6000,
        });
        const j = parseJson(out);
        const hl = Array.isArray(j?.highlights) ? j.highlights.map(String).slice(0, 3) : [];
        if (hl.length !== 3 || !hl.every((h) => numbersGrounded(h, inn))) return fallback;
        return { highlights: hl, source: 'llm' };
      } catch {
        return fallback;
      }
    },
  };
}
