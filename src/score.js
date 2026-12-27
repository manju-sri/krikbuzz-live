// Pure scoring logic. No I/O, so it is trivially unit-testable.
// The scoreboard is ALWAYS derived from the stored balls, never from a separately mutated counter,
// so it cannot drift from the ball-by-ball feed.

export const BUCKETS = ['0-5', '6-10', '11+'];

export const bucketOf = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

/** 10 points for the exact bucket, 3 for an adjacent ("next") bucket, otherwise 0. */
export function predictionPoints(predictedBucket, actualRuns) {
  const diff = Math.abs(BUCKETS.indexOf(predictedBucket) - BUCKETS.indexOf(bucketOf(actualRuns)));
  return diff === 0 ? 10 : diff === 1 ? 3 : 0;
}

/** Overs notation counts LEGAL deliveries only: 20 legal balls = "3.2". */
export const oversStr = (legalBalls) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
export const runRate = (runs, legalBalls) => (legalBalls ? +((runs * 6) / legalBalls).toFixed(2) : 0);

/**
 * Build the full match summary from the balls of ONE match cycle.
 * @param balls  deliveries (API shape) of the current cycle
 * @param meta   { overs, teams: [battingFirst, battingSecond] }
 */
export function summarize(balls, { overs, teams }) {
  const inn = [1, 2].map((n) => ({
    innings: n, battingTeam: teams[n - 1], runs: 0, wickets: 0, legalBalls: 0, extras: 0, deliveries: 0, overMap: new Map(),
  }));
  for (const b of balls) {
    const i = inn[b.innings - 1];
    if (!i) continue;
    i.runs += b.total;
    i.extras += b.extras;
    i.deliveries += 1;
    if (b.wicket) i.wickets += 1;
    if (b.legal) i.legalBalls += 1;
    let o = i.overMap.get(b.over);
    if (!o) i.overMap.set(b.over, (o = { over: b.over, runs: 0, legal: 0, wickets: 0 }));
    o.runs += b.total;
    if (b.legal) o.legal += 1;
    if (b.wicket) o.wickets += 1;
  }
  const maxBalls = overs * 6;
  const [first, second] = inn;
  first.complete = first.wickets >= 10 || first.legalBalls >= maxBalls;
  const target = first.complete ? first.runs + 1 : null;
  second.complete =
    second.deliveries > 0 &&
    (second.wickets >= 10 || second.legalBalls >= maxBalls || (target !== null && second.runs >= target));

  let result = null;
  if (second.complete) {
    if (second.runs >= target) result = `${second.battingTeam} won by ${10 - second.wickets} wickets`;
    else if (second.runs === target - 1) result = 'Match tied';
    else result = `${first.battingTeam} won by ${target - 1 - second.runs} runs`;
  }

  const currentInnings = !first.complete ? 1 : !second.complete ? 2 : null;
  for (const i of inn) {
    i.overs = oversStr(i.legalBalls);
    i.runRate = runRate(i.runs, i.legalBalls);
    i.overRuns = [...i.overMap.values()].sort((a, b) => a.over - b.over);
  }
  let predictOver = null;
  let chase = null;
  if (currentInnings) {
    const cur = inn[currentInnings - 1];
    const lastStarted = cur.overRuns.length ? cur.overRuns[cur.overRuns.length - 1].over : -1;
    predictOver = lastStarted + 1 < overs ? lastStarted + 1 : null; // first over that has not started
    if (currentInnings === 2) {
      const ballsRemaining = maxBalls - cur.legalBalls;
      const runsNeeded = target - cur.runs;
      chase = { runsNeeded, ballsRemaining, requiredRate: ballsRemaining ? +((runsNeeded * 6) / ballsRemaining).toFixed(2) : null };
    }
  }
  return {
    overs, teams, innings: inn, currentInnings, target, chase, result,
    complete: currentInnings === null,
    predict: currentInnings && predictOver !== null ? { innings: currentInnings, over: predictOver } : null,
  };
}

/** Strip internal fields for transport. */
export function publicScore(sum) {
  return {
    overs: sum.overs,
    teams: sum.teams,
    innings: sum.innings.map(({ overMap, overRuns, ...rest }) => rest),
    currentInnings: sum.currentInnings,
    target: sum.target,
    chase: sum.chase,
    result: sum.result,
    complete: sum.complete,
    predict: sum.predict,
  };
}
