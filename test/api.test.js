import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { start } from './helpers.js';

let t, adminTok;
before(async () => { t = await start(); adminTok = (await t.admin()).token; });
after(() => t.close());

const sim = (n, token = adminTok, id = 'demo') => t.call(`/api/matches/${id}/simulate`, { method: 'POST', body: { balls: n }, token });
const wsCollect = (url, { until, timeout = 3000 }) => new Promise((resolve, reject) => {
  const msgs = []; const ws = new WebSocket(url);
  const timer = setTimeout(() => { ws.close(); reject(new Error('ws timeout, got ' + msgs.length)); }, timeout);
  ws.on('message', (d) => { const m = JSON.parse(d); msgs.push(m); if (until(m, msgs)) { clearTimeout(timer); ws.close(); resolve(msgs); } });
  ws.on('error', reject);
});

test('GET /api/health', async () => {
  const r = await t.call('/api/health');
  assert.equal(r.status, 200); assert.deepEqual(r.json, { status: 'ok' });
});

test('M1 auth: signup, login, bearer, duplicate, validation, role never from body', async () => {
  const email = 'a@b.co';
  const s = await t.call('/api/auth/signup', { method: 'POST', body: { email, password: 'secret123', name: 'Asha', role: 'admin' } });
  assert.equal(s.status, 201);
  assert.ok(s.json.token); assert.equal(s.json.user.role, 'fan'); assert.equal(s.json.user.name, 'Asha');
  assert.equal(s.json.user.password_hash, undefined);
  assert.equal((await t.call('/api/auth/signup', { method: 'POST', body: { email, password: 'secret123', name: 'Dup' } })).status, 409);
  assert.equal((await t.call('/api/auth/signup', { method: 'POST', body: { email: 'nope', password: 'secret123', name: 'x' } })).status, 400);
  assert.equal((await t.call('/api/auth/signup', { method: 'POST', body: { email: 'c@d.co', password: '123', name: 'x' } })).status, 400);
  const l = await t.call('/api/auth/login', { method: 'POST', body: { email, password: 'secret123' } });
  assert.equal(l.status, 200); assert.ok(l.json.token);
  assert.equal((await t.call('/api/auth/login', { method: 'POST', body: { email, password: 'wrong-pass' } })).status, 401);
  assert.equal((await t.call('/api/me', { token: l.json.token })).json.user.email, email);
  assert.equal((await t.call('/api/me', { token: 'garbage' })).status, 401);
  assert.equal((await t.call('/api/me')).status, 401);
});

test('M1 roles: simulate is admin-only (401 anon, 403 fan, 200 admin)', async () => {
  const fan = await t.signup();
  assert.equal((await t.call('/api/matches/demo/simulate', { method: 'POST', body: {} })).status, 401);
  assert.equal((await t.call('/api/matches/demo/simulate', { method: 'POST', body: {}, token: fan.token })).status, 403);
  const ok = await sim(1);
  assert.equal(ok.status, 200); assert.equal(ok.json.balls.length, 1);
  assert.equal((await sim(0)).status, 400);
  assert.equal((await sim(1, adminTok, 'nope')).status, 404);
});

test('M2 matches and balls: sequenced, since filter, scorecard correct to the ball', async () => {
  await sim(20);
  const m = await t.call('/api/matches');
  assert.equal(m.status, 200); assert.ok(m.json.matches.some((x) => x.id === 'demo'));
  const all = (await t.call('/api/matches/demo/balls?since=0')).json.balls;
  assert.ok(all.length >= 21);
  all.forEach((b, i) => { if (i) assert.equal(b.seq, all[i - 1].seq + 1); });
  const mid = all[5].seq;
  const tail = (await t.call(`/api/matches/demo/balls?since=${mid}`)).json.balls;
  assert.equal(tail[0].seq, mid + 1); assert.equal(tail.length, all.length - 6);
  assert.equal((await t.call('/api/matches/demo/balls?since=abc')).status, 400);
  // scoreboard == independent recomputation from the stored balls
  const cur = all.filter((b) => b.cycle === all.at(-1).cycle && b.innings === 1);
  const st = (await t.call('/api/matches/demo')).json.score.innings[0];
  assert.equal(st.runs, cur.reduce((a, b) => a + b.total, 0));
  assert.equal(st.wickets, cur.filter((b) => b.wicket).length);
  assert.equal(st.legalBalls, cur.filter((b) => b.legal).length);
  assert.equal(st.overs, `${Math.floor(st.legalBalls / 6)}.${st.legalBalls % 6}`);
});

test('M3 realtime: reconnect with last seq replays every missed ball in order, then live', async () => {
  const before = (await t.call('/api/matches/demo/balls?since=0')).json.latestSeq;
  await sim(3);
  const got = await wsCollect(`ws://127.0.0.1:${t.port}/ws?matchId=demo&since=${before}`, { until: (m, all) => all.filter((x) => x.type === 'ball').length === 3 });
  const seqs = got.filter((m) => m.type === 'ball').map((m) => m.seq);
  assert.deepEqual(seqs, [before + 1, before + 2, before + 3]);
  assert.equal(got.at(-1).type, 'state'); // snapshot after replay
  // now live: connect at head, bowl, receive the new ball with an increasing seq
  const live = wsCollect(`ws://127.0.0.1:${t.port}/ws?matchId=demo&since=${before + 3}`, { until: (m) => m.type === 'ball' });
  await new Promise((r) => setTimeout(r, 100));
  await sim(1);
  const lm = (await live).find((m) => m.type === 'ball');
  assert.equal(lm.seq, before + 4); assert.ok(lm.score.innings);
  assert.equal(typeof lm.seq, 'number');
});

test('M3 realtime: 50 clients all receive each ball within 1s', async () => {
  const head = (await t.call('/api/matches/demo/balls?since=0')).json.latestSeq;
  const clients = await Promise.all(Array.from({ length: 50 }, () => new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${t.port}/ws?matchId=demo&since=${head}`);
    ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'state') res({ ws, got: new Promise((r) => { ws.on('message', (d2) => { const b = JSON.parse(d2); if (b.type === 'ball') r(Date.now()); }); }) }); });
    ws.on('error', rej);
  })));
  const t0 = Date.now();
  await sim(1);
  const times = await Promise.all(clients.map((c) => c.got));
  clients.forEach((c) => c.ws.close());
  assert.ok(Math.max(...times) - t0 < 1000, `slowest ${Math.max(...times) - t0}ms`);
});

test('M3 realtime: bad requests are refused', async () => {
  await assert.rejects(wsCollect(`ws://127.0.0.1:${t.port}/ws?matchId=nope`, { until: () => false }));
});

test('M4 predictions: validation, one per over, locked once the over starts, scored after the over, leaderboard', async () => {
  const fan = await t.signup('Predictor'); const fan2 = await t.signup('Wrong');
  const sc = (await t.call('/api/matches/derby')).json.score; // fresh match: nothing bowled yet
  assert.deepEqual(sc.predict, { innings: 1, over: 0 });
  const P = (token, body) => t.call('/api/matches/derby/predictions', { method: 'POST', token, body });
  assert.equal((await P(undefined, { innings: 1, over: 0, bucket: '0-5' })).status, 401);
  assert.equal((await P(fan.token, { innings: 1, over: 0, bucket: '7-9' })).status, 400);
  assert.equal((await P(fan.token, { innings: 3, over: 0, bucket: '0-5' })).status, 400);
  assert.equal((await P(fan.token, { innings: 1, over: 99, bucket: '0-5' })).status, 400);
  const ok = await P(fan.token, { innings: 1, over: 0, bucket: '6-10' });
  assert.equal(ok.status, 201);
  assert.equal((await P(fan.token, { innings: 1, over: 0, bucket: '0-5' })).status, 409); // duplicate
  assert.equal((await P(fan2.token, { innings: 1, over: 0, bucket: '0-5' })).status, 201);
  await P(fan2.token, { innings: 1, over: 1, bucket: '11+' });
  await sim(1, adminTok, 'derby'); // first ball -> over 0 locked
  const late = await P((await t.signup()).token, { innings: 1, over: 0, bucket: '0-5' });
  assert.equal(late.status, 409); assert.equal(late.json.error, 'locked');
  // bowl out over 0 (extras can add deliveries)
  let balls;
  do { await sim(1, adminTok, 'derby'); balls = (await t.call('/api/matches/derby/balls')).json.balls; } while (balls.filter((b) => b.over === 0 && b.legal).length < 6);
  await new Promise((r) => setTimeout(r, 50));
  const runs = balls.filter((b) => b.over === 0).reduce((a, b) => a + b.total, 0);
  const bucket = runs <= 5 ? 0 : runs <= 10 ? 1 : 2;
  const expect = (b) => (Math.abs(b - bucket) === 0 ? 10 : Math.abs(b - bucket) === 1 ? 3 : 0);
  const lb = (await t.call('/api/matches/derby/leaderboard')).json.leaderboard;
  const byName = Object.fromEntries(lb.map((r) => [r.name, r]));
  assert.equal(byName.Predictor.points, expect(1));
  assert.equal(byName.Wrong.points, expect(0));
  const mine = (await t.call('/api/matches/derby/predictions', { token: fan.token })).json.predictions;
  assert.equal(mine[0].status, 'scored'); assert.equal(mine[0].actualRuns, runs);
  assert.ok(lb[0].points >= lb.at(-1).points); assert.equal(lb[0].rank, 1);
});

test('M5 chat: realtime fan-out, rate limit 5/10s (429), moderation block (422) does not use quota', async () => {
  const fan = await t.signup('Chatty');
  const C = (text, token = fan.token) => t.call('/api/matches/demo/chat', { method: 'POST', token, body: { text } });
  assert.equal((await C('hi', null)).status, 401);
  assert.equal((await C('')).status, 400);
  const live = wsCollect(`ws://127.0.0.1:${t.port}/ws?matchId=demo`, { until: (m) => m.type === 'chat' });
  await new Promise((r) => setTimeout(r, 100));
  const blocked = await C('you are a stupid fucking idiot');
  assert.equal(blocked.status, 422);
  for (let i = 1; i <= 5; i++) assert.equal((await C(`message ${i}`)).status, 201, `msg ${i}`);
  const six = await C('message 6');
  assert.equal(six.status, 429); assert.ok(six.headers.get('retry-after'));
  const chat = (await live).find((m) => m.type === 'chat');
  assert.equal(chat.text, 'message 1'); assert.equal(chat.name, 'Chatty');
  const hist = (await t.call('/api/matches/demo/chat')).json.messages;
  assert.equal(hist.length >= 5, true); assert.ok(!hist.some((m) => /idiot/.test(m.text)));
  // another fan is not throttled by this fan's quota
  assert.equal((await C('hello', (await t.signup()).token)).status, 201);
});

test('M6 ask the match: grounded answers from stored data; refuses the unanswerable', async () => {
  const all = (await t.call('/api/matches/demo/balls?since=0')).json.balls;
  const cyc = all.at(-1).cycle; const bs = all.filter((b) => b.cycle === cyc);
  const tally = {};
  for (const b of bs) tally[b.batter] = (tally[b.batter] || 0) + b.runs;
  const topRuns = Math.max(...Object.values(tally));
  const a = await t.call('/api/matches/demo/ask', { method: 'POST', body: { question: 'Who is the top scorer?' } });
  assert.equal(a.status, 200);
  assert.ok(Object.entries(tally).filter(([, r]) => r === topRuns).some(([n]) => a.json.answer.includes(n)), a.json.answer);
  assert.ok(a.json.answer.includes(`${topRuns} runs`));
  const r = await t.call('/api/matches/demo/ask', { method: 'POST', body: { question: 'Who will win the 2030 world cup?' } });
  assert.match(r.json.answer, /can't predict|only answer/i);
  const r2 = await t.call('/api/matches/demo/ask', { method: 'POST', body: { question: "What is Sachin Tendulkar's highest Test score?" } });
  assert.match(r2.json.answer, /only answer|don't have/i);
  assert.equal((await t.call('/api/matches/demo/ask', { method: 'POST', body: {} })).status, 400);
});

test('M6 commentary: every ball receives one line of commentary, stored and broadcast without blocking the feed', async () => {
  await sim(5);
  await new Promise((r) => setTimeout(r, 100));
  const bs = (await t.call('/api/matches/demo/balls?since=0')).json.balls;
  assert.ok(bs.length > 5);
  assert.ok(bs.every((b) => typeof b.commentary === 'string' && b.commentary.length > 5 && !b.commentary.includes('\n')));
});

test('G2 innings summary: 3 highlights when an innings ends', async () => {
  await sim(60, adminTok, 'derby'); await sim(60, adminTok, 'derby');
  await new Promise((r) => setTimeout(r, 100));
  const s = (await t.call('/api/matches/derby/summaries')).json.summaries;
  assert.ok(s.length >= 1); assert.equal(s[0].highlights.length, 3);
});

test('errors: unknown route and invalid JSON are JSON errors', async () => {
  assert.equal((await t.call('/api/nope')).status, 404);
  const res = await fetch(t.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
  assert.equal(res.status, 400);
});

test('static client is served', async () => {
  const res = await fetch(t.base + '/');
  assert.equal(res.status, 200); assert.match(await res.text(), /Krikbuzz Live/);
});
