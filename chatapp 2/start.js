// Persistent storage wrapper. Run this instead of server.js ("npm start" does).
//
// Render's free disk is wiped on every redeploy. If DATABASE_URL is set, this
// keeps a copy of every JSON data file (accounts, messages, rooms, ...) in a
// free external Postgres database (Supabase / Neon):
//   - on startup it restores those files from the database BEFORE the server loads them
//   - whenever the server saves one of them, the same content is saved to the database
// server.js itself is unchanged. With no DATABASE_URL it behaves exactly as before.
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || __dirname;
// Saved to the database: accounts (passwords, profiles, friends + friend requests),
// rooms (public/private chats and who is in them) and suggestions.
// Chat HISTORY (messages.json, room_messages.json, unread.json) is NOT saved, so
// messages reset on redeploy. Set SAVE_CHAT_HISTORY=true in Render to save those too.
const FILES = ['accounts.json', 'rooms.json', 'suggestions.json', 'bans.json'];
if (process.env.SAVE_CHAT_HISTORY === 'true') FILES.push('messages.json', 'room_messages.json', 'unread.json');
const DATABASE_URL = process.env.DATABASE_URL;

async function main() {
  if (!DATABASE_URL) {
    console.log('[storage] DATABASE_URL not set - using local files only (data is lost on redeploy).');
    return require('./server.js');
  }

  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 3,
  });
  pool.on('error', e => console.error('[storage] pool error:', e.message));

  await pool.query('CREATE TABLE IF NOT EXISTS app_data (name text PRIMARY KEY, content text NOT NULL, updated_at timestamptz DEFAULT now())');

  // 1. Restore
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const { rows } = await pool.query('SELECT name, content FROM app_data');
  for (const r of rows) {
    if (FILES.includes(r.name)) {
      fs.writeFileSync(path.join(DATA_DIR, r.name), r.content);
      console.log(`[storage] restored ${r.name} (${r.content.length} bytes)`);
    }
  }
  if (!rows.length) console.log('[storage] database is empty - starting fresh.');

  // 2. Mirror every save the server makes
  const pending = new Map();
  let flushing = false;
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      while (pending.size) {
        const [name, content] = pending.entries().next().value;
        pending.delete(name);
        try {
          await pool.query(
            'INSERT INTO app_data (name, content, updated_at) VALUES ($1, $2, now()) ON CONFLICT (name) DO UPDATE SET content = EXCLUDED.content, updated_at = now()',
            [name, content]
          );
        } catch (e) {
          console.error(`[storage] failed to save ${name}:`, e.message);
          if (!pending.has(name)) pending.set(name, content); // retry later
          break;
        }
      }
    } finally { flushing = false; }
  }
  setInterval(flush, 2000).unref();

  const realWriteFile = fs.writeFile;
  fs.writeFile = function (file, data, ...rest) {
    try {
      if (typeof file === 'string' && path.dirname(path.resolve(file)) === path.resolve(DATA_DIR)) {
        const name = path.basename(file);
        if (FILES.includes(name)) pending.set(name, String(data));
      }
    } catch (e) { /* never block the real write */ }
    return realWriteFile.call(fs, file, data, ...rest);
  };

  // Save anything pending when Render stops the old instance on a redeploy
  const shutdown = async () => { try { await flush(); await pool.end(); } catch (e) {} process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  require('./server.js');
}

main().catch(err => {
  console.error('[storage] FAILED to start with database:', err.message);
  console.error('[storage] Not starting, so an empty database cannot overwrite your data. Check DATABASE_URL.');
  process.exit(1);
});
