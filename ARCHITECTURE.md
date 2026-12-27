# Architecture

## Diagram

```mermaid
flowchart LR
  subgraph Client["Web client (mobile-first, vanilla JS)"]
    UI[Scoreboard / Feed / Predict / Leaders / Chat / Ask]
    WSC[WebSocket client<br/>tracks lastSeq, backoff reconnect]
  end
  subgraph Server["Node process (Express + ws)"]
    API[REST API<br/>auth, matches, predictions, chat, ask]
    HUB[WebSocket hub<br/>rooms per match, replay + gap-fill]
    ENG[Match engine / ball simulator<br/>demo match loops forever]
    AI[AI layer<br/>commentary, moderation, ask, summary<br/>guardrails + fallbacks]
    DB[(SQLite<br/>users, matches, balls, predictions, chat, summaries)]
  end
  LLM[[LLM provider<br/>Groq / Gemini / OpenRouter]]
  UI -- HTTPS --> API
  WSC -- "/ws?matchId&since=seq" --> HUB
  ENG -- "1. insert ball (seq)" --> DB
  ENG -- "2. broadcastBall (sync)" --> HUB
  ENG -. "3. async, never awaited" .-> AI
  AI -. "validated output" .-> DB
  AI --> LLM
  API --> DB
  API --> AI
  HUB -- replay from --> DB
```

## Ball lifecycle (the hot path)
1. Engine rolls a delivery and `INSERT`s it with `seq = matches.next_seq` in one transaction.
2. The ball is broadcast to every socket in the match room immediately (one `JSON.stringify`, N `send`s).
3. Only then: over settlement (predictions scored), innings summary, and the AI commentary call. Commentary arrives later as a separate `commentary` message and is also stored on the ball row, so replays include it.

## Data model

| Table | Key columns | Notes |
|---|---|---|
| `users` | `id`, `email` UNIQUE, `name`, `password_hash` (scrypt), `role` fan/admin | role set server-side only |
| `matches` | `id`, teams, `status`, `overs`, `cycle`, `next_seq`, `last_result` | `next_seq` is the per-match sequence counter |
| `balls` | PK `(match_id, seq)`, `cycle`, `innings`, `over_no`, `ball`, batter, bowler, `runs`, `extras`, `extra_type`, `legal`, `wicket`, `total`, `commentary`, `commentary_source` | scoreboard is derived from these rows |
| `predictions` | UNIQUE `(match_id, user_id, cycle, innings, over_no)`, `bucket`, `status` pending/scored/void, `points`, `actual_runs` | the unique index enforces one per fan per over |
| `chat` | `match_id`, `user_id`, `name`, `text`, `ts` | trimmed to the latest 500 per match each cycle |
| `summaries` | PK `(match_id, cycle, innings)`, `highlights` JSON, `source` | G2 |
| `meta` | `key`, `value` | persisted JWT secret when none is configured |

`cycle` exists because the demo match loops: each loop is a new cycle with innings/over numbering restarting at 1/0, while `seq` keeps increasing forever.

## Key trade-offs

| Decision | Why | Cost |
|---|---|---|
| SQLite (`node:sqlite`) | zero setup, transactional, enough for one instance; no native build | single writer; G1 (2 instances) needs Postgres + Redis |
| Scoreboard derived from balls, not stored counters | cannot drift from the feed; "correct to the ball" by construction | recomputed per ball (≤ ~260 rows, cheap) |
| Replay on connect is synchronous before joining the room | no live ball can interleave: no gaps, no duplicates | a big replay briefly blocks the loop (bounded: only 2 cycles are retained) |
| Per-client `lastSeq` with DB gap-fill | order stays correct even if a bus reorders or drops a message | extra DB read on the rare gap |
| AI strictly off the hot path, with deterministic fallbacks | the LLM can be slow, down or rate-limited without affecting the feed | fallback lines are less varied (labelled `auto`) |
| Ask = rules first, LLM second, numbers validated | common questions can never hallucinate; unusual ones are checked | the check covers numbers, not every wrong claim |
| Chat limiter reserves its slot before async moderation | a burst cannot overshoot 5 / 10 s | in-memory: per instance (use Redis when scaling out) |
| scrypt on the libuv threadpool | login/signup storms never block realtime fan-out | ~50 ms CPU per hash |
| Vanilla JS client, no build | one deploy artefact, fast to load, easy to audit | no component framework |

## Scaling path (not implemented)
Postgres; N stateless WS instances behind a load balancer; Redis pub/sub carrying each ball once (the hub's `lastSeq` gap-fill already tolerates reordering); a Redis-lock leader for the simulator; Redis-backed rate limits; CDN-cache `GET /balls?since=`; sample/batch chat moderation.
