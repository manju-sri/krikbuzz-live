import test from 'node:test';
import assert from 'node:assert/strict';
import { moderateByRules } from '../src/moderation.js';
import { createAI, templateCommentary } from '../src/ai.js';
import { answerDeterministic, buildFacts, numbersGrounded } from '../src/stats.js';
import { summarize } from '../src/score.js';

const mk = (o) => ({ innings: 1, over: 0, ball: 1, label: '0.1', battingTeam: 'A', batter: 'Asha Rao', bowler: 'Ben Kay', runs: 0, extras: 0, extraType: null, legal: true, wicket: false, wicketKind: null, total: 0, ...o });
const balls = [mk({ runs: 6, total: 6 }), mk({ ball: 2, label: '0.2', runs: 4, total: 4 }), mk({ ball: 3, label: '0.3', batter: 'Cy Dun', wicket: true, wicketKind: 'bowled' }), mk({ ball: 4, label: '0.4', batter: 'Eve Lal', runs: 1, total: 1 })];
const sum = summarize(balls, { overs: 5, teams: ['A', 'B'] });
const facts = buildFacts(balls, sum, { title: 'A v B' });

test('moderation rules catch abuse, obfuscation, threats; allow passionate cricket talk', () => {
  for (const bad of ['you are a fucking idiot', 'f u c k this', 'sh1t bowler', 'chutiya umpire', 'I will kill you', 'go die', 'fuuuuuck']) assert.equal(moderateByRules(bad).allowed, false, bad);
  for (const ok of ['What a shot!', 'terrible bowling, worst over of the day', 'Kohli is a legend', 'assess the situation', 'Great six!']) assert.equal(moderateByRules(ok).allowed, true, ok);
});

test('ask: deterministic answers come straight from stored balls', () => {
  assert.match(answerDeterministic('Who is the top scorer?', facts), /Asha Rao.*10 runs off 2 balls/);
  assert.match(answerDeterministic('what is the score', facts), /A 11\/1 \(0\.4 ov/);
  assert.match(answerDeterministic('how many sixes?', facts), /1 sixes/);
  assert.match(answerDeterministic('who has taken the most wickets', facts), /Ben Kay.*1 for 11/);
  assert.match(answerDeterministic('How many runs did Asha Rao score?', facts), /Asha Rao scored 10 off 2/);
});
test('ask: refuses what the data cannot answer (future, other matches, no data)', () => {
  assert.match(answerDeterministic('Who will win the match?', facts), /can't predict/);
  assert.match(answerDeterministic("What is Virat Kohli's career average?", facts), /only answer|don't have/);
  assert.match(answerDeterministic("What is Sachin Tendulkar's highest Test score?", facts), /only answer|don't have/);
  assert.match(answerDeterministic('How many runs has Kohli scored?', facts), /don't have any data about Kohli/);
  assert.match(answerDeterministic('Who won the IPL in 2019?', facts), /only answer/);
  assert.match(answerDeterministic('How many runs did Asha Rao score?', facts), /Asha Rao scored 10/); // known names are fine
  const empty = buildFacts([], summarize([], { overs: 5, teams: ['A', 'B'] }), { title: 'x' });
  assert.match(answerDeterministic('who is the top scorer', empty), /No balls/);
});
test('hallucination guard: numbers not present in the facts are rejected', () => {
  assert.equal(numbersGrounded('Asha Rao has 10 runs off 2 balls', facts), true);
  assert.equal(numbersGrounded('Asha Rao has 87 runs', facts), false);
});

const llmReturns = (content) => ({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) }) });
test('ask: an LLM answer with an invented number is replaced by a refusal', async () => {
  const ai = createAI({ LLM_BASE_URL: 'http://x', LLM_API_KEY: 'k' }, llmReturns('Their partnership was worth 143 runs.'));
  const r = await ai.ask("What was the partnership like?", { balls, sum, match: { title: 'x' } });
  assert.equal(r.source, 'refusal');
});
test('ask: a grounded LLM answer is passed through', async () => {
  const ai = createAI({ LLM_BASE_URL: 'http://x', LLM_API_KEY: 'k' }, llmReturns('Ben Kay took the wicket of Cy Dun, bowled.'));
  const r = await ai.ask('Tell me about the dismissal', { balls, sum, match: { title: 'x' } });
  assert.equal(r.source, 'llm');
});
test('commentary: never blocks and falls back to a template when the LLM fails or invents numbers', async () => {
  const b = mk({ runs: 4, total: 4, seq: 9 });
  const failing = createAI({ LLM_BASE_URL: 'http://x', LLM_API_KEY: 'k' }, { fetchImpl: async () => { throw new Error('down'); } });
  assert.equal((await failing.commentary(b)).source, 'template');
  const lying = createAI({ LLM_BASE_URL: 'http://x', LLM_API_KEY: 'k' }, llmReturns('Four! That takes him to a fifty and 99 for the innings.'));
  assert.equal((await lying.commentary(b)).source, 'template');
  const good = createAI({ LLM_BASE_URL: 'http://x', LLM_API_KEY: 'k' }, llmReturns('Asha Rao drives Ben Kay through the covers for four.'));
  assert.equal((await good.commentary(b)).source, 'llm');
  assert.ok(templateCommentary(mk({ wicket: true, wicketKind: 'lbw', seq: 1 })).length > 10);
});
test('moderation: LLM layer can block what rules miss; failure fails open to rules', async () => {
  const ai = createAI({ LLM_BASE_URL: 'http://x', LLM_API_KEY: 'k' }, llmReturns('{"abusive": true, "reason": "personal attack"}'));
  assert.equal((await ai.moderate('nobody likes you, just quit')).allowed, false);
  const down = createAI({ LLM_BASE_URL: 'http://x', LLM_API_KEY: 'k' }, { fetchImpl: async () => { throw new Error('down'); } });
  assert.equal((await down.moderate('nice over')).allowed, true);
});
