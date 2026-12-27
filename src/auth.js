// Password hashing (scrypt, runs on libuv's threadpool so it never blocks the realtime loop),
// JWT bearer tokens, and role enforcement. Roles always come from the DB row, never from the token or request body.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${(await scrypt(pw, salt)).toString('hex')}`;
}
export async function verifyPassword(pw, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const a = await scrypt(pw, Buffer.from(salt, 'hex'));
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createAuth(repo, configuredSecret) {
  let secret = configuredSecret || repo.getMeta('jwt_secret');
  if (!secret) {
    secret = crypto.randomBytes(48).toString('hex');
    repo.setMeta('jwt_secret', secret);
  }
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
  const sign = (u) => jwt.sign({ sub: String(u.id) }, secret, { expiresIn: '7d' });

  const resolve = (req) => {
    const h = req.headers.authorization || '';
    const m = /^Bearer (.+)$/i.exec(h);
    if (!m) return null;
    try {
      const p = jwt.verify(m[1], secret);
      return repo.getUserById(Number(p.sub));
    } catch {
      return null;
    }
  };
  return {
    publicUser,
    sign,
    /** Attach req.user when a valid token is present; never rejects. */
    optional(req, _res, next) { req.user = resolve(req); next(); },
    required(req, res, next) {
      req.user = resolve(req);
      if (!req.user) return res.status(401).json({ error: 'unauthorized', message: 'A valid bearer token is required.' });
      next();
    },
    requireRole: (role) => (req, res, next) => {
      if (!req.user) return res.status(401).json({ error: 'unauthorized', message: 'A valid bearer token is required.' });
      if (req.user.role !== role) return res.status(403).json({ error: 'forbidden', message: `This action requires the ${role} role.` });
      next();
    },
  };
}

/** Sliding-window limiter. acquire() reserves a slot atomically so concurrent requests can't overshoot. */
export class SlidingLimiter {
  constructor(limit, windowMs) { Object.assign(this, { limit, windowMs }); this.hits = new Map(); }
  acquire(key, now = Date.now()) {
    const arr = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (arr.length >= this.limit) {
      this.hits.set(key, arr);
      return { ok: false, retryAfterMs: this.windowMs - (now - arr[0]), token: null };
    }
    arr.push(now);
    this.hits.set(key, arr);
    return { ok: true, retryAfterMs: 0, token: now };
  }
  release(key, token) { // give the slot back (e.g. message was blocked by moderation)
    const arr = this.hits.get(key);
    if (!arr) return;
    const i = arr.indexOf(token);
    if (i >= 0) arr.splice(i, 1);
  }
  sweep(now = Date.now()) {
    for (const [k, arr] of this.hits) {
      const f = arr.filter((t) => now - t < this.windowMs);
      f.length ? this.hits.set(k, f) : this.hits.delete(k);
    }
  }
}
