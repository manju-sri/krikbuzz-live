// SQLite persistence (node:sqlite, built into Node >= 22.13 - no native build step).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'fan', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS matches(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, team_a TEXT NOT NULL, team_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'upcoming', overs INTEGER NOT NULL, cycle INTEGER NOT NULL DEFAULT 1,
  next_seq INTEGER NOT NULL DEFAULT 1, last_result TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS balls(
  match_id TEXT NOT NULL, seq INTEGER NOT NULL, cycle INTEGER NOT NULL, innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL, ball INTEGER NOT NULL, batting_team TEXT NOT NULL,
  batter TEXT NOT NULL, bowler TEXT NOT NULL, runs INTEGER NOT NULL, extras INTEGER NOT NULL,
  extra_type TEXT, legal INTEGER NOT NULL, wicket INTEGER NOT NULL, wicket_kind TEXT,
  total INTEGER NOT NULL, commentary TEXT, commentary_source TEXT, ts INTEGER NOT NULL,
  PRIMARY KEY(match_id, seq));
CREATE INDEX IF NOT EXISTS balls_cycle ON balls(match_id, cycle, innings, over_no);
CREATE TABLE IF NOT EXISTS predictions(
  id INTEGER PRIMARY KEY, match_id TEXT NOT NULL, user_id INTEGER NOT NULL, cycle INTEGER NOT NULL,
  innings INTEGER NOT NULL, over_no INTEGER NOT NULL, bucket TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', points INTEGER NOT NULL DEFAULT 0, actual_runs INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(match_id, user_id, cycle, innings, over_no));
CREATE INDEX IF NOT EXISTS pred_lookup ON predictions(match_id, cycle, innings, over_no, status);
CREATE TABLE IF NOT EXISTS chat(
  id INTEGER PRIMARY KEY, match_id TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL,
  text TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS chat_match ON chat(match_id, id);
CREATE TABLE IF NOT EXISTS summaries(
  match_id TEXT NOT NULL, cycle INTEGER NOT NULL, innings INTEGER NOT NULL, highlights TEXT NOT NULL,
  source TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(match_id, cycle, innings));
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function openDb(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  return db;
}

/** Row -> API shape for a delivery. Same shape is used for REST and WebSocket. */
export const toBall = (r) => ({
  type: 'ball',
  matchId: r.match_id,
  seq: r.seq,
  cycle: r.cycle,
  innings: r.innings,
  over: r.over_no,
  ball: r.ball,
  label: `${r.over_no}.${r.ball}`,
  battingTeam: r.batting_team,
  batter: r.batter,
  bowler: r.bowler,
  runs: r.runs,
  extras: r.extras,
  extraType: r.extra_type,
  legal: !!r.legal,
  wicket: !!r.wicket,
  wicketKind: r.wicket_kind,
  total: r.total,
  commentary: r.commentary,
  commentarySource: r.commentary_source,
  ts: r.ts,
});

export function createRepo(db) {
  const q = (sql) => db.prepare(sql);
  const tx = (fn) => {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const s = {
    userByEmail: q('SELECT * FROM users WHERE email=?'),
    userById: q('SELECT * FROM users WHERE id=?'),
    insUser: q('INSERT INTO users(email,name,password_hash,role,created_at) VALUES(?,?,?,?,?)'),
    setRole: q('UPDATE users SET role=?, password_hash=? WHERE id=?'),
    metaGet: q('SELECT value FROM meta WHERE key=?'),
    metaSet: q('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
    matches: q('SELECT * FROM matches ORDER BY CASE status WHEN \'live\' THEN 0 WHEN \'upcoming\' THEN 1 ELSE 2 END, created_at'),
    match: q('SELECT * FROM matches WHERE id=?'),
    insMatch: q('INSERT OR IGNORE INTO matches(id,title,team_a,team_b,status,overs,created_at) VALUES(?,?,?,?,?,?,?)'),
    insBall: q(`INSERT INTO balls(match_id,seq,cycle,innings,over_no,ball,batting_team,batter,bowler,runs,extras,
      extra_type,legal,wicket,wicket_kind,total,ts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    nextSeq: q('UPDATE matches SET next_seq=?, status=CASE WHEN status=\'upcoming\' THEN \'live\' ELSE status END WHERE id=?'),
    ballsSince: q('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq LIMIT ?'),
    ballsCycle: q('SELECT * FROM balls WHERE match_id=? AND cycle=? ORDER BY seq'),
    setCommentary: q('UPDATE balls SET commentary=?, commentary_source=? WHERE match_id=? AND seq=?'),
    prune: q('DELETE FROM balls WHERE match_id=? AND cycle<?'),
    insPred: q('INSERT INTO predictions(match_id,user_id,cycle,innings,over_no,bucket,created_at) VALUES(?,?,?,?,?,?,?)'),
    pendingPreds: q('SELECT * FROM predictions WHERE match_id=? AND cycle=? AND innings=? AND over_no=? AND status=\'pending\''),
    settle: q('UPDATE predictions SET status=\'scored\', points=?, actual_runs=? WHERE id=?'),
    voidPreds: q('UPDATE predictions SET status=\'void\' WHERE match_id=? AND cycle=? AND innings=? AND status=\'pending\''),
    myPreds: q('SELECT * FROM predictions WHERE match_id=? AND user_id=? ORDER BY id DESC LIMIT ?'),
    leaderboard: q(`SELECT u.id AS userId, u.name AS name, COALESCE(SUM(p.points),0) AS points,
        COALESCE(SUM(CASE WHEN p.status='scored' AND p.points=10 THEN 1 ELSE 0 END),0) AS correct,
        COALESCE(SUM(CASE WHEN p.status='scored' THEN 1 ELSE 0 END),0) AS scored,
        COUNT(p.id) AS predictions
      FROM predictions p JOIN users u ON u.id=p.user_id WHERE p.match_id=?
      GROUP BY u.id ORDER BY points DESC, correct DESC, u.name ASC LIMIT ?`),
    insChat: q('INSERT INTO chat(match_id,user_id,name,text,ts) VALUES(?,?,?,?,?)'),
    recentChat: q('SELECT id,user_id AS userId,name,text,ts FROM (SELECT * FROM chat WHERE match_id=? AND id>? ORDER BY id DESC LIMIT ?) ORDER BY id'),
    pruneChat: q('DELETE FROM chat WHERE match_id=? AND id<(SELECT COALESCE(MIN(id),0) FROM (SELECT id FROM chat WHERE match_id=? ORDER BY id DESC LIMIT 500))'),
    upsertSummary: q(`INSERT INTO summaries(match_id,cycle,innings,highlights,source,ts) VALUES(?,?,?,?,?,?)
      ON CONFLICT(match_id,cycle,innings) DO UPDATE SET highlights=excluded.highlights, source=excluded.source, ts=excluded.ts`),
    summaries: q('SELECT * FROM summaries WHERE match_id=? ORDER BY cycle DESC, innings DESC LIMIT ?'),
  };

  return {
    db,
    tx,
    getUserByEmail: (e) => s.userByEmail.get(e) || null,
    getUserById: (id) => s.userById.get(id) || null,
    createUser: (email, name, hash, role) => Number(s.insUser.run(email, name, hash, role, Date.now()).lastInsertRowid),
    updateUserAuth: (id, role, hash) => s.setRole.run(role, hash, id),
    getMeta: (k) => s.metaGet.get(k)?.value ?? null,
    setMeta: (k, v) => s.metaSet.run(k, v),

    listMatches: () => s.matches.all(),
    getMatch: (id) => s.match.get(id) || null,
    createMatch: (m) => s.insMatch.run(m.id, m.title, m.teamA, m.teamB, m.status || 'upcoming', m.overs, Date.now()),
    updateMatch(id, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return;
      q(`UPDATE matches SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...keys.map((k) => fields[k]), id);
    },
    latestSeq: (id) => (s.match.get(id)?.next_seq ?? 1) - 1,

    /** Persist a delivery and advance the per-match sequence atomically. */
    insertBall: (b) =>
      tx(() => {
        s.insBall.run(b.matchId, b.seq, b.cycle, b.innings, b.over, b.ball, b.battingTeam, b.batter, b.bowler,
          b.runs, b.extras, b.extraType ?? null, b.legal ? 1 : 0, b.wicket ? 1 : 0, b.wicketKind ?? null, b.total, b.ts);
        s.nextSeq.run(b.seq + 1, b.matchId);
      }),
    ballsSince: (id, since, limit = 5000) => s.ballsSince.all(id, since, limit).map(toBall),
    ballsOfCycle: (id, cycle) => s.ballsCycle.all(id, cycle).map(toBall),
    setCommentary: (id, seq, text, source) => s.setCommentary.run(text, source, id, seq),
    pruneBalls: (id, minCycle) => s.prune.run(id, minCycle),

    addPrediction: (matchId, userId, cycle, innings, over, bucket) =>
      Number(s.insPred.run(matchId, userId, cycle, innings, over, bucket, Date.now()).lastInsertRowid),
    pendingPredictions: (matchId, cycle, innings, over) => s.pendingPreds.all(matchId, cycle, innings, over),
    settlePrediction: (id, points, actual) => s.settle.run(points, actual, id),
    voidPredictions: (matchId, cycle, innings) => s.voidPreds.run(matchId, cycle, innings),
    userPredictions: (matchId, userId, limit = 50) => s.myPreds.all(matchId, userId, limit),
    leaderboard: (matchId, limit = 50) => s.leaderboard.all(matchId, limit),

    addChat(matchId, user, text) {
      const ts = Date.now();
      const id = Number(s.insChat.run(matchId, user.id, user.name, text, ts).lastInsertRowid);
      return { id, userId: user.id, name: user.name, text, ts };
    },
    recentChat: (matchId, afterId = 0, limit = 50) => s.recentChat.all(matchId, afterId, limit),
    pruneChat: (matchId) => s.pruneChat.run(matchId, matchId),

    saveSummary: (matchId, cycle, innings, highlights, source) =>
      s.upsertSummary.run(matchId, cycle, innings, JSON.stringify(highlights), source, Date.now()),
    listSummaries: (matchId, limit = 10) =>
      s.summaries.all(matchId, limit).map((r) => ({ cycle: r.cycle, innings: r.innings, highlights: JSON.parse(r.highlights), source: r.source, ts: r.ts })),
  };
}
