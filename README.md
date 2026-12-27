# Krikbuzz Live

Live URL - https://krikbuzz-live-production-7a9dff40.up.railway.app

A real-time cricket match centre: live scoreboard, ball-by-ball feed with AI commentary, over predictions + leaderboard,
fan chat with AI moderation, and "Ask the match" that answers only from stored data.

- **Stack:** Node 22.13+ (built and tested on 24), Express, `ws`, SQLite (`node:sqlite`, no native build), vanilla-JS mobile-first client.
  One process serves the API, the WebSocket hub and the web client, so there is a single URL to deploy.
- **Always-live demo match:** match id `demo`, one delivery every 2.5 s (configurable), 5-over innings, loops forever.
  A second match, `derby`, starts when an admin simulates it.

## Run it

```bash
npm install
cp .env.example .env     # optional; loaded automatically (add your LLM key here)
npm start                # http://localhost:3000
npm test                 # 27 tests: unit + contract + WebSocket + 50-client fan-out
```

Docker: `docker build -t krikbuzz . && docker run -p 3000:3000 -v krikbuzz-data:/data -e GROQ_API_KEY=... krikbuzz`
(`fly.toml` is included for Fly.io; keep one always-on machine with a volume so the match keeps looping and data persists).

**Admin login** (seeded on boot, change via `ADMIN_EMAIL` / `ADMIN_PASSWORD`): `admin@krikbuzz.live` / `Admin@12345`.
Everyone who signs up is a `fan`; a role is never accepted from a request body.

### AI configuration
Set any of `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` (or `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL`).
They are tried in that order with a per-provider circuit breaker. With no key the app still works: commentary/summaries use
grounded templates, moderation uses rules, and Ask uses the deterministic answerer. The UI labels each line `AI` or `auto`.

## API contract

| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{status:"ok"}` |
| `POST /api/auth/signup` `{email,password,name}` | 201 `{token,user}`; 400 invalid, 409 duplicate |
| `POST /api/auth/login` `{email,password}` | 200 `{token,user}`; 401 bad credentials; throttled after 10 failures / 5 min per email |
| `GET /api/me` | Bearer token |
| `GET /api/matches`, `GET /api/matches/:id` | match info + scoreboard (`score.predict` = next open over) |
| `GET /api/matches/:id/balls?since=<seq>` | `{balls:[...], latestSeq}` every ball with `seq > since`, ascending |
| `WS /ws?matchId=<id>&since=<seq>` | replay then live. Messages: `ball` (increasing integer `seq`, includes `score`), `commentary`, `chat`, `over_result`, `leaderboard`, `summary`, `match_start`, `match_end`, `state` |
| `POST /api/matches/:id/predictions` `{innings,over,bucket}` | bucket `0-5` / `6-10` / `11+`; 201; 400 invalid; 409 `duplicate` or `locked`; 401 anon. `over` is 0-based, same as the `over` field on a ball |
| `GET /api/matches/:id/predictions` | my predictions |
| `GET /api/matches/:id/leaderboard` | `{leaderboard:[{rank,name,points,correct,...}]}` |
| `GET/POST /api/matches/:id/chat` | POST `{text}`; 201; 422 blocked by moderation; 429 + `Retry-After` over 5 msgs / 10 s |
| `POST /api/matches/:id/ask` `{question}` | `{answer, source: data\|llm\|refusal}` |
| `POST /api/matches/:id/simulate` `{balls?: 1..120}` | **admin only** (401 / 403 otherwise); bowls deliveries immediately |
| `GET /api/matches/:id/summaries` | AI innings summaries (3 highlights each) |

A ball: `{type:"ball", seq, cycle, innings, over, ball, label:"3.4", battingTeam, batter, bowler, runs, extras, extraType, legal, wicket, wicketKind, total, commentary, ts}`.
`over` is 0-based (cricket notation: label `3.4` = 4th over, 4th legal ball). Wides/no-balls are not legal and do not advance the over.

## How it works (and the three walkthrough questions)

### 1. How does a reconnecting fan get missed balls?
Every delivery is written to SQLite with a per-match, monotonically increasing `seq` (assigned from `matches.next_seq`
in the same transaction as the insert). The client keeps the highest `seq` it has and reconnects to `/ws?since=<lastSeq>`.
On connect the server, synchronously: (1) reads all balls `> since` from the DB and sends them in order, (2) only then adds
the socket to the live room, (3) sends a `state` snapshot. Node is single-threaded, so no live ball can interleave between
steps 1 and 2. As a second line of defence every client has a `lastSeq`: a live ball with `seq <= lastSeq` is dropped
(no duplicates) and one with `seq > lastSeq+1` triggers a DB gap-fill first (no holes). The client also de-duplicates by
`seq`, and REST `GET /balls?since=` gives the same guarantee for polling clients.

### 2. How is the AI stopped from inventing stats?
- **Commentary** only receives the single ball's data (names, runs, extra type, wicket), never totals. The output is validated:
  one line, and every number in it must appear in that ball's data; wickets must read like wickets. Otherwise a template line is used.
  It runs *after* the ball is broadcast and is never awaited, so a slow or dead LLM cannot delay or break the feed.
- **Ask the match** is deterministic first: intents such as top scorer, wickets, score, run rate, target, sixes, extras and
  per-player stats are computed from the stored balls by code. A scope guard refuses anything about people or competitions
  not in this match's data (career stats, other tournaments, unknown names) and anything predictive. Only the remainder goes
  to the LLM, which sees a facts JSON built from the balls and must refuse if it isn't answerable; any answer containing a number
  that isn't in the facts is discarded and replaced with a refusal.
- **Innings summaries** use the same facts + number check, with a deterministic fallback.
- Honest limit: the number check blocks invented *numbers*, not every possible wrong *claim* about names or causality. That is why
  common questions never reach the LLM.

### 3. What breaks first at 100,000 fans?
1. **One Node process fanning out** (an O(clients) `send` loop on one thread, plus socket memory/FD limits): about tens of thousands of sockets per instance.
2. **A single SQLite writer/reader**: reconnect storms all replay from the same DB (e.g. after a deploy, everyone reconnects at once).
3. **Cross-instance fan-out**: the room map is in-process, so a second instance would not see balls bowled on the first.
4. **LLM quota/latency**: one call per ball is fine, but chat moderation scales with chat volume.

Path to scale (not implemented here; `Hub.broadcastBall` is the seam): move to Postgres, run N stateless WS instances behind a
load balancer, publish each ball once to Redis pub/sub (the per-client `lastSeq` gap-fill already tolerates reordering), elect one simulator
leader with a Redis lock, serve replay from Redis/a CDN-cached `GET /balls`, add jittered client reconnect backoff (already present), and
batch or sample chat moderation.

## Design decisions
- **Scoreboard is derived, not stored**: computed from the balls (`src/score.js`), so it cannot drift from the feed.
- **Predictions**: one per fan per over (unique index). An over locks when its first delivery (including a wide) is bowled.
  Scored when the over's 6th legal ball is bowled (or the innings ends): 10 points for the exact bucket, 3 for an *adjacent* bucket
  (I read "the next one" as the neighbouring bucket in either direction), else 0. Overs that will never be bowled are voided.
  The leaderboard is cumulative per match id and carries across demo loops.
- **Demo loop**: when a match finishes the next one starts immediately (`cycle` increments, batting order flips); `seq` keeps increasing
  forever so reconnecting clients never see a seq reset. Only the current and previous cycle are retained, so storage stays bounded.
- **Chat limiter** reserves a slot *before* the async moderation call (a burst can't slip past 5/10 s) and refunds it if the message is blocked.
- **Auth**: scrypt (runs on the libuv threadpool, never blocking the realtime loop), JWT (7 d), role read from the DB on every request.
- **Accessibility**: skip link, ARIA tabs with arrow-key navigation, labelled controls, `role=log` chat, a screen-reader live region that
  announces wickets/boundaries/over ends, visible focus, reduced-motion support, 44 px touch targets, no `innerHTML` anywhere.

## Not implemented
G1 (Redis pub/sub across 2 instances; needs a shared DB, see above), PWA/offline, push notifications, voice.

## Layout
```
src/score.js      pure scoring (summaries, buckets, points)      src/engine.js  simulator + state machine + settlement
src/stats.js      facts + deterministic Ask answerer             src/hub.js     WebSocket fan-out + replay
src/ai.js         LLM calls, guardrails, fallbacks               src/app.js     REST API
src/moderation.js rule-based moderation                          src/db.js      SQLite schema + queries
public/           mobile-first client (no build step)            test/          unit + contract tests
```

## Test logins
| Role | Email | Password |
|---|---|---|
| admin | `admin@krikbuzz.live` | `Admin@44` (override with `ADMIN_EMAIL` / `ADMIN_PASSWORD`) |
| fan | sign up in the app, or `POST /api/auth/signup` | any 6+ character password |

## Feature status
| ID | Feature | Status |
|---|---|---|
| M1 | Auth, fan/admin roles enforced on the server | Done |
| M2 | Sequenced balls, correct scoreboard (legal-ball overs, run rate) | Done |
| M3 | WebSocket fan-out, replay from `since` | Done (50-client test < 1 s) |
| M4 | Predictions: lock, one per over, scoring, leaderboard | Done |
| M5 | Chat: realtime, 5 / 10 s limit, AI moderation (422) | Done |
| M6 | Per-ball AI commentary; grounded Ask the match | Done |
| M7 | Responsive UI, loading/empty/error states, a11y basics | Done |
| G1 | 2 instances with Redis pub/sub | Not done (see ARCHITECTURE.md) |
| G2 | AI innings summary, 3 highlights | Done |
| Bonus | Push, PWA/offline, voice | Not done |

See [ARCHITECTURE.md](ARCHITECTURE.md) for the diagram, data model and trade-offs.

## AI usage log
At runtime the app calls an LLM (Groq / Gemini / OpenRouter, whichever key is set) for per-ball commentary, chat moderation,
the Ask-the-match fallback and innings summaries. Every call sits behind the guardrails described above: validated output,
number grounding against stored data, deterministic fallbacks, and never on the live-feed path.
