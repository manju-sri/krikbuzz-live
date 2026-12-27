import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, bucketOf, predictionPoints, oversStr, runRate } from '../src/score.js';

const mk = (o) => ({ innings: 1, over: 0, ball: 1, runs: 0, extras: 0, extraType: null, legal: true, wicket: false, total: 0, ...o });
const meta = { overs: 2, teams: ['A', 'B'] };

test('overs count legal balls only; wides and no-balls do not advance the over', () => {
  const balls = [mk({ total: 1, runs: 1 }), mk({ legal: false, extras: 1, extraType: 'wide', total: 1 }), mk({ legal: false, extras: 1, extraType: 'noball', total: 1 }), mk({ runs: 4, total: 4 })];
  const s = summarize(balls, meta).innings[0];
  assert.equal(s.runs, 7);
  assert.equal(s.legalBalls, 2);
  assert.equal(s.overs, '0.2');
  assert.equal(s.extras, 2);
});
test('run rate is runs per over over legal balls', () => {
  assert.equal(runRate(30, 12), 15);
  assert.equal(runRate(7, 4), 10.5);
  assert.equal(runRate(0, 0), 0);
  assert.equal(oversStr(23), '3.5');
});
test('innings ends on overs, all-out; chase ends on target; result text', () => {
  const inn1 = Array.from({ length: 12 }, (_, i) => mk({ over: Math.floor(i / 6), ball: (i % 6) + 1, runs: 1, total: 1 })); // 12 runs, 2 overs
  let s = summarize(inn1, meta);
  assert.equal(s.innings[0].complete, true);
  assert.equal(s.target, 13);
  assert.equal(s.currentInnings, 2);
  const chase = [mk({ innings: 2, runs: 6, total: 6 }), mk({ innings: 2, ball: 2, runs: 6, total: 6, extraType: null }), mk({ innings: 2, ball: 3, runs: 1, total: 1 })];
  s = summarize([...inn1, ...chase], meta);
  assert.equal(s.complete, true);
  assert.equal(s.result, 'B won by 10 wickets');
  const lose = Array.from({ length: 12 }, (_, i) => mk({ innings: 2, over: Math.floor(i / 6), ball: (i % 6) + 1, total: 0 }));
  assert.equal(summarize([...inn1, ...lose], meta).result, 'A won by 12 runs');
  const allOut = Array.from({ length: 10 }, (_, i) => mk({ wicket: true, ball: (i % 6) + 1, over: Math.floor(i / 6) }));
  assert.equal(summarize(allOut, meta).innings[0].complete, true);
});
test('predict pointer is the first over that has not started', () => {
  assert.deepEqual(summarize([], meta).predict, { innings: 1, over: 0 });
  assert.deepEqual(summarize([mk({})], meta).predict, { innings: 1, over: 1 });
  assert.equal(summarize([mk({ over: 1 })], meta).predict, null); // last over already started
});
test('buckets and points: 10 exact, 3 adjacent, 0 otherwise', () => {
  assert.equal(bucketOf(5), '0-5'); assert.equal(bucketOf(6), '6-10'); assert.equal(bucketOf(10), '6-10'); assert.equal(bucketOf(11), '11+');
  assert.equal(predictionPoints('6-10', 8), 10);
  assert.equal(predictionPoints('0-5', 8), 3);
  assert.equal(predictionPoints('11+', 8), 3);
  assert.equal(predictionPoints('0-5', 14), 0);
});
