// Ball simulator + match state machine. One MatchEngine per match.
// Flow per delivery: generate -> persist (seq assigned) -> broadcast immediately -> (async) commentary, settlement, summaries.
// Nothing slow (LLM) is ever awaited on the broadcast path.
import { predictionPoints, publicScore, summarize, bucketOf } from './score.js';
import { buildFacts } from './stats.js';

const FIRST = ['Rohan', 'Aarav', 'Vikram', 'Ishaan', 'Kabir', 'Dev', 'Arjun', 'Siddharth', 'Neil', 'Yash', 'Tanmay', 'Karthik', 'Surya', 'Harish', 'Pranav', 'Aditya', 'Vishal', 'Manoj', 'Rahul', 'Sanjay', 'Nitin', 'Ajay', 'Imran', 'Faisal', 'Gurpreet', 'Harjit', 'Jasmeet', 'Kunal', 'Lakshay', 'Mohit', 'Naveen', 'Omkar', 'Piyush', 'Qasim', 'Ravi', 'Sameer', 'Tushar', 'Uday', 'Varun', 'Waseem', 'Yuvraj', 'Zaheer', 'Amit', 'Bharat'];
const LAST = ['Mehta', 'Kapoor', 'Rao', 'Nair', 'Sethi', 'Malhotra', 'Pillai', 'Joshi', 'Deshmukh', 'Bhatt', 'Kulkarni', 'Iyer', 'Ramesh', 'Venkat', 'Subramanian', 'Naidu', 'Raman', 'Krishnan', 'Chandran', 'Gopal', 'Varma', 'Menon', 'Khan', 'Siddiqui', 'Singh', 'Gill', 'Bedi', 'Chopra', 'Dahiya', 'Ghosh', 'Hooda', 'Jadhav', 'Kohli', 'Lamba', 'Mishra', 'Nagpal', 'Oberoi', 'Pandey', 'Qureshi', 'Rathore', 'Saini', 'Thakur', 'Uppal', 'Verma'];
const TEAMS = ['Mumbai Monsoon', 'Chennai Chargers', 'Delhi Dynamos', 'Kolkata Knights'];

/** Deterministic 11-man squad per team (fictional players). */
export function rosterFor(team) {
  let k = TEAMS.indexOf(team);
  if (k < 0) k = [...team].reduce((a, c) => a + c.charCodeAt(0), 0) % 4;
  return Array.from({ length: 11 }, (_, i) => `${FIRST[(k * 11 + i) % FIRST.length]} ${LAST[(k * 11 + i * 5 + k) % LAST.length]}`);
}

const RUN_TABLE = [[0, 0.32], [1, 0.3], [2, 0.08], [3, 0.01], [4, 0.15], [6, 0.1]];
const WICKETS = ['bowled', 'caught', 'lbw', 'caught', 'run out', 'caught behind'];

/** One random delivery. `rng` is injectable so tests are deterministic. */
export function rollDelivery(rng = Math.random) {
  const r = rng();
  if (r < 0.035) return { runs: 0, extras: 1, extraType: 'wide', legal: false, wicket: false, wicketKind: null };
  if (r < 0.045) return { runs: [0, 1, 4, 6][Math.floor(rng() * 4)], extras: 1, extraType: 'noball', legal: false, wicket: false, wicketKind: null };
  const x = rng();
  if (x < 0.04) return { runs: 0, extras: 0, extraType: null, legal: true, wicket: true, wicketKind: WICKETS[Math.floor(rng() * WICKETS.length)] };
  let y = (x - 0.04) / 0.96;
  for (const [runs, p] of RUN_TABLE) {
    y -= p / 0.96;
    if (y <= 0) return { runs, extras: 0, extraType: null, legal: true, wicket: false, wicketKind: null };
  }
  return { runs: 1, extras: 0, extraType: null, legal: true, wicket: false, wicketKind: null };
}

const freshCrease = () => ({ striker: 0, non: 1, next: 2 });
/** Strike rotation rules. Applied identically live and when rebuilding state from stored balls. */
function applyToCrease(st, b) {
  const swap = () => ([st.striker, st.non] = [st.non, st.striker]);
  if (b.extraType !== 'wide' && b.runs % 2 === 1) swap();
  if (b.wicket) st.striker = st.next++;
  if (b.legal && b.ball === 6) swap();
}

export class MatchEngine {
  constructor({ repo, hub, ai, matchId, rng = Math.random, loops = false }) {
    Object.assign(this, { repo, hub, ai, matchId, rng, loops });
    this.load();
  }

  load() {
    this.match = this.repo.getMatch(this.matchId);
    this.balls = this.repo.ballsOfCycle(this.matchId, this.match.cycle);
    this.crease = freshCrease();
    this.creaseInnings = null;
    for (const b of this.balls) { // rebuild striker state deterministically after a restart
      if (b.innings !== this.creaseInnings) { this.creaseInnings = b.innings; this.crease = freshCrease(); }
      applyToCrease(this.crease, b);
    }
  }

  teams() {
    const { team_a: a, team_b: b, cycle } = this.match;
    return cycle % 2 === 1 ? [a, b] : [b, a];
  }
  summary() { return summarize(this.balls, { overs: this.match.overs, teams: this.teams() }); }
  facts() { return buildFacts(this.balls, this.summary(), this.match); }
  state() {
    return { match: this.matchInfo(), score: publicScore(this.summary()) };
  }
  matchInfo() {
    const m = this.match;
    return { id: m.id, title: m.title, teamA: m.team_a, teamB: m.team_b, status: m.status, overs: m.overs, cycle: m.cycle, lastResult: m.last_result, latestSeq: m.next_seq - 1 };
  }

  /** Bowl `count` deliveries immediately. Returns the created balls. */
  step(count = 1) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const b = this.#bowl();
      if (!b) break;
      out.push(b);
    }
    return out;
  }

  #newCycle() {
    const cycle = this.match.cycle + 1;
    this.repo.updateMatch(this.matchId, { cycle });
    this.repo.pruneBalls(this.matchId, cycle - 1); // keep current + previous cycle only (bounded storage)
    this.repo.pruneChat(this.matchId);
    this.match = this.repo.getMatch(this.matchId);
    this.balls = [];
    this.crease = freshCrease();
    this.creaseInnings = null;
    this.hub?.broadcast(this.matchId, { type: 'match_start', matchId: this.matchId, cycle, teams: this.teams(), score: publicScore(this.summary()) });
  }

  #bowl() {
    let sum = this.summary();
    if (sum.complete) {
      if (!this.loops) return null; // finished one-off match
      this.#newCycle();
      sum = this.summary();
    }
    const n = sum.currentInnings;
    if (this.creaseInnings !== n) { this.creaseInnings = n; this.crease = freshCrease(); }
    const inn = sum.innings[n - 1];
    const battingTeam = inn.battingTeam;
    const fieldingTeam = sum.teams[n === 1 ? 1 : 0];
    const over = Math.floor(inn.legalBalls / 6);
    const bat = rosterFor(battingTeam);
    const pool = rosterFor(fieldingTeam).slice(6, 11); // five bowlers rotate
    const d = rollDelivery(this.rng);
    const legalAfter = inn.legalBalls + (d.legal ? 1 : 0);
    const ball = {
      type: 'ball', matchId: this.matchId, seq: this.match.next_seq, cycle: this.match.cycle, innings: n, over,
      ball: legalAfter - over * 6, battingTeam,
      batter: bat[this.crease.striker] ?? bat[10], bowler: pool[over % pool.length],
      runs: d.runs, extras: d.extras, extraType: d.extraType, legal: d.legal, wicket: d.wicket, wicketKind: d.wicketKind,
      total: d.runs + d.extras, commentary: null, commentarySource: null, ts: Date.now(),
    };
    ball.label = `${ball.over}.${ball.ball}`;

    this.repo.insertBall(ball);
    this.match = this.repo.getMatch(this.matchId);
    this.balls.push(ball);
    applyToCrease(this.crease, ball);
    const after = this.summary();

    // 1) FAN-OUT FIRST - synchronous, right after the DB write, before anything slow.
    this.hub?.broadcastBall(this.matchId, ball, publicScore(after));
    // 2) Bookkeeping (settlement) then async AI - neither delays the fan-out above.
    this.#afterBall(ball, after); // synchronous bookkeeping is cheap (indexed SQLite); only AI work is async
    return ball;
  }

  #afterBall(ball, after) {
    try {
      const inn = after.innings[ball.innings - 1];
      const overDone = ball.legal && ball.ball === 6;
      if (overDone || inn.complete) this.#settleOver(ball.innings, ball.over, after);
      if (inn.complete) {
        this.repo.voidPredictions(this.matchId, this.match.cycle, ball.innings); // overs that will never be bowled
        this.#summariseInnings(ball.innings, after);
      }
      if (after.complete) {
        this.repo.updateMatch(this.matchId, { last_result: after.result, ...(this.loops ? {} : { status: 'completed' }) });
        this.match = this.repo.getMatch(this.matchId);
        this.hub?.broadcast(this.matchId, { type: 'match_end', matchId: this.matchId, result: after.result, score: publicScore(after) });
      }
    } catch (e) {
      console.error('[engine] post-ball error', e);
    }
    // Per-ball AI commentary (never awaited by the feed).
    this.ai?.commentary(ball).then(({ text, source }) => {
      this.repo.setCommentary(this.matchId, ball.seq, text, source);
      ball.commentary = text;
      ball.commentarySource = source;
      this.hub?.broadcast(this.matchId, { type: 'commentary', matchId: this.matchId, seq: ball.seq, text, source });
    }).catch(() => {});
  }

  #settleOver(innings, over, sum) {
    const o = sum.innings[innings - 1].overMap.get(over);
    if (!o) return;
    const preds = this.repo.pendingPredictions(this.matchId, this.match.cycle, innings, over);
    this.repo.tx(() => {
      for (const p of preds) this.repo.settlePrediction(p.id, predictionPoints(p.bucket, o.runs), o.runs);
    });
    this.hub?.broadcast(this.matchId, { type: 'over_result', matchId: this.matchId, innings, over, runs: o.runs, bucket: bucketOf(o.runs), settled: preds.length });
    if (preds.length) this.hub?.broadcast(this.matchId, { type: 'leaderboard', matchId: this.matchId });
  }

  #summariseInnings(innings, sum) {
    const facts = buildFacts(this.balls, sum, this.match);
    const cycle = this.match.cycle;
    this.ai?.summarize(facts, innings).then(({ highlights, source }) => {
      this.repo.saveSummary(this.matchId, cycle, innings, highlights, source);
      this.hub?.broadcast(this.matchId, { type: 'summary', matchId: this.matchId, cycle, innings, highlights, source });
    }).catch(() => {});
  }
}

/** Owns the engines and the always-on demo timer. */
export class Engines {
  constructor({ repo, hub, ai, rng, config }) {
    Object.assign(this, { repo, hub, ai, rng, config });
    this.map = new Map();
    this.timer = null;
  }
  seed() {
    const o = this.config.overs;
    this.repo.createMatch({ id: 'demo', title: 'Mumbai Monsoon vs Chennai Chargers - Live Demo', teamA: 'Mumbai Monsoon', teamB: 'Chennai Chargers', status: 'live', overs: o });
    this.repo.createMatch({ id: 'derby', title: 'Delhi Dynamos vs Kolkata Knights', teamA: 'Delhi Dynamos', teamB: 'Kolkata Knights', status: 'upcoming', overs: o });
  }
  get(id) {
    if (this.map.has(id)) return this.map.get(id);
    if (!this.repo.getMatch(id)) return null;
    const e = new MatchEngine({ repo: this.repo, hub: this.hub, ai: this.ai, matchId: id, rng: this.rng, loops: id === 'demo' });
    this.map.set(id, e);
    return e;
  }
  startDemo() {
    const demo = this.get('demo');
    this.timer = setInterval(() => demo.step(1), this.config.ballIntervalMs);
    return demo;
  }
  stop() { clearInterval(this.timer); }
}
