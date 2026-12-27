// Central configuration. Everything is overridable through environment variables.
const num = (v, d) => (Number.isFinite(+v) && v !== undefined && v !== '' ? +v : d);

export const config = {
  port: num(process.env.PORT, 3000),
  dbPath: process.env.DB_PATH || './data/krikbuzz.db',
  jwtSecret: process.env.JWT_SECRET || null, // falls back to a random secret persisted in the DB
  // Seeded admin account (role enforced on the server, never taken from request bodies)
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || 'Admin@12345',
  // Demo match simulator
  ballIntervalMs: num(process.env.BALL_INTERVAL_MS, 2500), // spec: at least one ball every 3s
  overs: num(process.env.MATCH_OVERS, 5),
  autostart: process.env.AUTOSTART !== 'false',
};
