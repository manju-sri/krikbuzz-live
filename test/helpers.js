import { createServer } from '../src/server.js';

export function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Boot an isolated in-memory instance on a random port. No timers, no LLM: fully deterministic. */
export async function start({ seed = 42, overs = 5 } = {}) {
  const cfg = { port: 0, dbPath: ':memory:', jwtSecret: 'test-secret', adminEmail: 'admin@test.dev', adminPassword: 'Admin@12345', ballIntervalMs: 1000, overs, autostart: false };
  const sys = await createServer(cfg, { rng: mulberry32(seed), env: {} });
  await new Promise((r) => sys.server.listen(0, r));
  const port = sys.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await res.json(); } catch {}
    return { status: res.status, json, headers: res.headers };
  };
  let n = 0;
  const signup = async (name = 'Fan') => (await call('/api/auth/signup', { method: 'POST', body: { email: `fan${++n}-${Date.now()}@t.dev`, password: 'secret123', name } })).json;
  const admin = async () => (await call('/api/auth/login', { method: 'POST', body: { email: 'admin@test.dev', password: 'Admin@12345' } })).json;
  return { sys, port, base, call, signup, admin, close: () => sys.close() };
}
