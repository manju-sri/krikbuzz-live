import http from 'node:http';
import { config } from './config.js';
import { openDb, createRepo } from './db.js';
import { createAI } from './ai.js';
import { Hub } from './hub.js';
import { Engines } from './engine.js';
import { createApp, seedAdmin } from './app.js';

/** Build the whole system. Exported so tests can boot an isolated instance. */
export async function createServer(cfg = config, { rng, env = process.env } = {}) {
  const repo = createRepo(openDb(cfg.dbPath));
  const ai = createAI(env);
  const engines = new Engines({ repo, ai, rng, config: cfg });
  const hub = new Hub({ repo, getState: (id) => engines.get(id)?.state() ?? {} });
  engines.hub = hub;
  engines.seed();
  await seedAdmin(repo, cfg);
  const app = createApp({ repo, engines, hub, ai, config: cfg });
  const server = http.createServer(app);
  hub.attach(server);
  if (cfg.autostart) engines.startDemo();
  else engines.get('demo');
  return {
    server, repo, engines, hub, ai, app,
    close: () => new Promise((resolve) => { engines.stop(); hub.close(); server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sys = await createServer();
  sys.server.listen(config.port, () => {
    console.log(`Krikbuzz Live on :${config.port} | AI: ${sys.ai.enabled ? sys.ai.providers.join('+') : 'disabled (template fallbacks)'} | demo ball every ${config.ballIntervalMs}ms`);
  });
  const stop = () => sys.close().then(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
