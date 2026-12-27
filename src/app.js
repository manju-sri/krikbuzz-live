// HTTP API (Express). The WebSocket hub lives in hub.js and is attached to the same HTTP server.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth, hashPassword, SlidingLimiter, verifyPassword } from './auth.js';
import { BUCKETS } from './score.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

export async function seedAdmin(repo, config) {
  const existing = repo.getUserByEmail(config.adminEmail);
  const hash = await hashPassword(config.adminPassword);
  if (!existing) repo.createUser(config.adminEmail, 'Admin', hash, 'admin');
  else repo.updateUserAuth(existing.id, 'admin', hash);
}

export function createApp({ repo, engines, hub, ai, config }) {
  const app = express();
  const auth = createAuth(repo, config.jwtSecret);
  const chatAccepted = new SlidingLimiter(5, 10_000); // spec: 5 messages / 10 s
  const chatAttempts = new SlidingLimiter(15, 10_000); // protects the moderation LLM from blocked-message floods
  const loginFails = new SlidingLimiter(10, 5 * 60_000);
  const askLimiter = new SlidingLimiter(20, 60_000);
  const sweeper = setInterval(() => [chatAccepted, chatAttempts, loginFails, askLimiter].forEach((l) => l.sweep()), 60_000);
  sweeper.unref?.();
  app.set('trust proxy', true);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '10kb' }));

  const bad = (res, message, status = 400, error = 'bad_request') => res.status(status).json({ error, message });
  const engineOr404 = (req, res) => {
    const e = engines.get(req.params.id);
    if (!e) bad(res, `Match "${req.params.id}" not found.`, 404, 'not_found');
    return e;
  };

  // ---------- health ----------
  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  // ---------- auth (M1) ----------
  app.post('/api/auth/signup', async (req, res, next) => {
    try {
      const { email, password, name } = req.body || {};
      if (typeof email !== 'string' || !EMAIL_RE.test(email.trim())) return bad(res, 'A valid email is required.', 400, 'invalid_email');
      if (typeof password !== 'string' || password.length < 6 || password.length > 200) return bad(res, 'Password must be at least 6 characters.', 400, 'invalid_password');
      const e = email.trim().toLowerCase();
      const n = (typeof name === 'string' && name.trim() ? name.trim() : e.split('@')[0]).slice(0, 40);
      if (repo.getUserByEmail(e)) return bad(res, 'An account with this email already exists.', 409, 'email_taken');
      // NOTE: role is never read from the request. Everyone who signs up is a fan.
      const id = repo.createUser(e, n, await hashPassword(password), 'fan');
      const user = repo.getUserById(id);
      res.status(201).json({ token: auth.sign(user), user: auth.publicUser(user) });
    } catch (err) {
      if (/UNIQUE/i.test(String(err.message))) return bad(res, 'An account with this email already exists.', 409, 'email_taken');
      next(err);
    }
  });

  app.post('/api/auth/login', async (req, res, next) => {
    try {
      const { email, password } = req.body || {};
      if (typeof email !== 'string' || typeof password !== 'string') return bad(res, 'Email and password are required.', 400, 'invalid_credentials');
      const e = email.trim().toLowerCase();
      const gate = loginFails.acquire(e);
      if (!gate.ok) return bad(res, 'Too many failed attempts. Try again later.', 429, 'rate_limited');
      const user = repo.getUserByEmail(e);
      if (!user || !(await verifyPassword(password, user.password_hash))) return bad(res, 'Invalid email or password.', 401, 'invalid_credentials');
      loginFails.release(e, gate.token); // only failures count against the limit
      res.json({ token: auth.sign(user), user: auth.publicUser(user) });
    } catch (err) { next(err); }
  });

  app.get('/api/me', auth.required, (req, res) => res.json({ user: auth.publicUser(req.user) }));

  // ---------- matches & balls (M2) ----------
  app.get('/api/matches', (_req, res) => {
    const matches = repo.listMatches().map((m) => {
      const s = engines.get(m.id).state();
      return { ...s.match, score: s.score };
    });
    res.json({ matches });
  });

  app.get('/api/matches/:id', (req, res) => {
    const e = engineOr404(req, res);
    if (e) res.json(e.state());
  });

  app.get('/api/matches/:id/balls', (req, res) => {
    const e = engineOr404(req, res);
    if (!e) return;
    const raw = req.query.since;
    const since = raw === undefined || raw === '' ? 0 : Number(raw);
    if (!Number.isInteger(since) || since < 0) return bad(res, '`since` must be a non-negative integer.', 400, 'invalid_since');
    res.json({ balls: repo.ballsSince(req.params.id, since, 5000), latestSeq: repo.latestSeq(req.params.id) });
  });

  // Admin only: bowl extra deliveries now (also starts an "upcoming" match).
  app.post('/api/matches/:id/simulate', auth.required, auth.requireRole('admin'), (req, res) => {
    const e = engineOr404(req, res);
    if (!e) return;
    const count = req.body?.balls === undefined ? 1 : Number(req.body.balls);
    if (!Number.isInteger(count) || count < 1 || count > 120) return bad(res, '`balls` must be an integer between 1 and 120.', 400, 'invalid_balls');
    const balls = e.step(count);
    if (!balls.length) return bad(res, 'This match is already complete.', 409, 'match_complete');
    res.json({ simulated: balls.length, balls });
  });

  app.get('/api/matches/:id/summaries', (req, res) => {
    if (!engineOr404(req, res)) return;
    res.json({ summaries: repo.listSummaries(req.params.id) });
  });

  // ---------- predictions & leaderboard (M4) ----------
  app.post('/api/matches/:id/predictions', auth.required, (req, res) => {
    const e = engineOr404(req, res);
    if (!e) return;
    const { innings, over, bucket } = req.body || {};
    if (![1, 2].includes(innings)) return bad(res, '`innings` must be 1 or 2.', 400, 'invalid_innings');
    if (!Number.isInteger(over) || over < 0) return bad(res, '`over` must be a non-negative integer (0-based, same as the `over` field of a ball).', 400, 'invalid_over');
    if (!BUCKETS.includes(bucket)) return bad(res, `\`bucket\` must be one of ${BUCKETS.join(', ')}.`, 400, 'invalid_bucket');

    const sum = e.summary();
    if (sum.complete) return bad(res, 'The match is complete.', 409, 'match_complete');
    if (innings !== sum.currentInnings) return bad(res, 'Predictions are only open for the innings in progress.', 409, innings < sum.currentInnings ? 'locked' : 'not_open');
    if (over >= sum.overs) return bad(res, `This innings only has ${sum.overs} overs.`, 400, 'invalid_over');
    // Lock: an over is locked the moment its first delivery is bowled.
    if (sum.innings[innings - 1].overMap.has(over)) return bad(res, 'This over has already started - predictions are locked.', 409, 'locked');
    try {
      const id = repo.addPrediction(req.params.id, req.user.id, e.match.cycle, innings, over, bucket);
      res.status(201).json({ prediction: { id, matchId: req.params.id, innings, over, bucket, status: 'pending', points: 0 } });
    } catch (err) {
      if (/UNIQUE/i.test(String(err.message))) return bad(res, 'You already predicted this over.', 409, 'duplicate');
      throw err;
    }
  });

  app.get('/api/matches/:id/predictions', auth.required, (req, res) => {
    if (!engineOr404(req, res)) return;
    const predictions = repo.userPredictions(req.params.id, req.user.id).map((p) => ({
      id: p.id, innings: p.innings, over: p.over_no, bucket: p.bucket, status: p.status, points: p.points, actualRuns: p.actual_runs, cycle: p.cycle,
    }));
    res.json({ predictions });
  });

  app.get('/api/matches/:id/leaderboard', (req, res) => {
    if (!engineOr404(req, res)) return;
    let rank = 0, prev = null;
    const rows = repo.leaderboard(req.params.id, 50).map((r, i) => {
      if (r.points !== prev) { rank = i + 1; prev = r.points; }
      return { rank, userId: r.userId, name: r.name, points: r.points, correct: r.correct, scored: r.scored, predictions: r.predictions };
    });
    res.json({ leaderboard: rows });
  });

  // ---------- chat (M5) ----------
  app.get('/api/matches/:id/chat', (req, res) => {
    if (!engineOr404(req, res)) return;
    const after = Number(req.query.after) || 0;
    res.json({ messages: repo.recentChat(req.params.id, after, 50) });
  });

  app.post('/api/matches/:id/chat', auth.required, async (req, res, next) => {
    try {
      if (!engineOr404(req, res)) return;
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text) return bad(res, 'Message text is required.', 400, 'empty_message');
      if (text.length > 280) return bad(res, 'Messages are limited to 280 characters.', 400, 'too_long');

      const uid = `u${req.user.id}`;
      const attempt = chatAttempts.acquire(uid);
      const slot = chatAccepted.acquire(uid); // reserve BEFORE the async moderation call so bursts can't overshoot
      if (!attempt.ok || !slot.ok) {
        if (slot.ok) chatAccepted.release(uid, slot.token);
        const ms = Math.max(attempt.retryAfterMs, slot.retryAfterMs);
        res.setHeader('Retry-After', String(Math.ceil(ms / 1000)));
        return bad(res, 'Slow down: at most 5 messages per 10 seconds.', 429, 'rate_limited');
      }
      const verdict = await ai.moderate(text);
      if (!verdict.allowed) {
        chatAccepted.release(uid, slot.token); // blocked messages don't use up the fan's quota
        return res.status(422).json({ error: 'blocked_by_moderation', message: `Message blocked: ${verdict.reason}.`, reason: verdict.reason });
      }
      const msg = repo.addChat(req.params.id, req.user, text);
      hub.broadcast(req.params.id, { type: 'chat', matchId: req.params.id, ...msg });
      res.status(201).json({ message: msg });
    } catch (err) { next(err); }
  });

  // ---------- Ask the match (M6b) ----------
  app.post('/api/matches/:id/ask', auth.optional, async (req, res, next) => {
    try {
      const e = engineOr404(req, res);
      if (!e) return;
      const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
      if (!question) return bad(res, '`question` is required.', 400, 'empty_question');
      if (question.length > 300) return bad(res, 'Questions are limited to 300 characters.', 400, 'too_long');
      const gate = askLimiter.acquire(req.user ? `u${req.user.id}` : `ip${req.ip}`);
      if (!gate.ok) return bad(res, 'Too many questions, please wait a moment.', 429, 'rate_limited');
      const { answer, source } = await ai.ask(question, { balls: e.balls, sum: e.summary(), match: e.match });
      res.json({ answer, source });
    } catch (err) { next(err); }
  });

  // ---------- static client + errors ----------
  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));
  app.use('/api', (_req, res) => bad(res, 'Not found.', 404, 'not_found'));
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return bad(res, 'Invalid JSON body.', 400, 'invalid_json');
    if (err.type === 'entity.too.large') return bad(res, 'Body too large.', 413, 'too_large');
    console.error('[api] unhandled', err);
    res.status(500).json({ error: 'internal_error', message: 'Something went wrong.' });
  });
  return app;
}
