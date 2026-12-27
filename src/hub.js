// WebSocket hub: fan-out + gap-free replay.
//
// Reconnect protocol: client connects to /ws?matchId=<id>&since=<lastSeq>. On connect the server
//   1. synchronously reads every ball with seq > since from the DB and sends them in order,
//   2. only THEN adds the socket to the live room (Node is single-threaded, so no live ball can slip in between),
//   3. sends a `state` snapshot.
// Each client also carries `lastSeq`; a live ball is skipped if already sent and, if a gap is ever detected
// (e.g. with a multi-instance bus), the missing balls are filled from the DB before the live one. So order is
// strictly increasing with no duplicates and no holes.
import { WebSocketServer } from 'ws';

const MAX_BUFFER = 1 << 20; // drop clients that cannot keep up (1 MB queued)

export class Hub {
  constructor({ repo, getState }) {
    this.repo = repo;
    this.getState = getState; // matchId -> { match, score }
    this.rooms = new Map();
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    this.hb = null;
  }

  attach(server) {
    server.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch { return socket.destroy(); }
      if (url.pathname !== '/ws') return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this.#connect(ws, url));
    });
    this.hb = setInterval(() => {
      for (const room of this.rooms.values()) {
        for (const c of room) {
          if (!c.alive) { c.ws.terminate(); continue; }
          c.alive = false;
          try { c.ws.ping(); } catch { /* ignore */ }
        }
      }
    }, 25_000);
    this.hb.unref?.();
  }

  #connect(ws, url) {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceRaw = url.searchParams.get('since');
    if (!this.repo.getMatch(matchId)) return ws.close(4404, 'unknown match');
    let since = null;
    if (sinceRaw !== null && sinceRaw !== '') {
      since = Number(sinceRaw);
      if (!Number.isInteger(since) || since < 0) return ws.close(4400, 'bad since');
    }
    const client = { ws, matchId, lastSeq: 0, alive: true };
    ws.on('pong', () => (client.alive = true));
    ws.on('message', (data) => {
      client.alive = true;
      try { if (JSON.parse(data.toString()).type === 'ping') this.#send(client, '{"type":"pong"}'); } catch { /* ignore junk */ }
    });
    ws.on('close', () => this.rooms.get(matchId)?.delete(client));
    ws.on('error', () => this.rooms.get(matchId)?.delete(client));

    const latest = this.repo.latestSeq(matchId);
    if (since !== null && since < latest) {
      for (const b of this.repo.ballsSince(matchId, since, 100_000)) this.#send(client, JSON.stringify(b));
    }
    client.lastSeq = latest;
    if (!this.rooms.has(matchId)) this.rooms.set(matchId, new Set());
    this.rooms.get(matchId).add(client);
    this.#send(client, JSON.stringify({ type: 'state', matchId, latestSeq: latest, replayedFrom: since, ...this.getState(matchId) }));
  }

  #send(client, str) {
    const ws = client.ws;
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > MAX_BUFFER) return ws.terminate();
    try { ws.send(str); } catch { /* socket closing */ }
  }

  /** Fan one ball out to every fan of the match. */
  broadcastBall(matchId, ball, score) {
    const room = this.rooms.get(matchId);
    if (!room || !room.size) return;
    const msg = JSON.stringify({ ...ball, score });
    for (const c of room) {
      if (ball.seq <= c.lastSeq) continue; // already delivered
      if (ball.seq > c.lastSeq + 1) {
        for (const missed of this.repo.ballsSince(matchId, c.lastSeq, 1000)) {
          if (missed.seq < ball.seq) this.#send(c, JSON.stringify(missed));
        }
      }
      this.#send(c, msg);
      c.lastSeq = ball.seq;
    }
  }

  /** Non-ball events (commentary, chat, leaderboard, over_result, summary...). */
  broadcast(matchId, obj) {
    const room = this.rooms.get(matchId);
    if (!room || !room.size) return;
    const msg = JSON.stringify(obj);
    for (const c of room) this.#send(c, msg);
  }

  size(matchId) { return this.rooms.get(matchId)?.size ?? 0; }

  close() {
    clearInterval(this.hb);
    for (const room of this.rooms.values()) for (const c of room) c.ws.terminate();
    this.wss.close();
  }
}
