// App settings editable from the settings page, stored in the database.
// A value from the environment (.env file) always wins and is shown read-only.
import crypto from 'node:crypto';

export const SETTINGS = {
  tmdb_api_key: {
    env: 'TMDB_API_KEY',
    secret: true,
    label: 'TMDB API key',
    help: 'Movie/TV title search. Free at themoviedb.org → Settings → API (v3 key or read access token).',
  },
  tmdb_language: {
    env: 'TMDB_LANGUAGE',
    default: 'en-US',
    label: 'TMDB language',
    help: 'Language of movie titles, e.g. de-DE or en-US.',
  },
  rawg_api_key: {
    env: 'RAWG_API_KEY',
    secret: true,
    label: 'RAWG API key',
    help: 'Video game title search. Free at rawg.io/apidocs.',
  },
  google_books_api_key: {
    env: 'GOOGLE_BOOKS_API_KEY',
    secret: true,
    label: 'Google Books API key',
    help: 'Optional. Book lookups work without it, but the shared anonymous quota often runs out.',
  },
};

let db;

export function initSettings(database) {
  db = database;
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
}

const readDb = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? '';

function writeDb(key, value) {
  if (value) db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  else db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

export const fromEnv = (key) => Boolean(process.env[SETTINGS[key].env]);

export function getSetting(key) {
  const def = SETTINGS[key];
  return process.env[def.env] || readDb(key) || def.default || '';
}

export function setSetting(key, value) {
  writeDb(key, String(value ?? '').trim());
}

// What the settings page gets to see: secrets are never sent back, only a masked hint.
export function describeSettings() {
  return Object.entries(SETTINGS).map(([key, def]) => {
    const value = getSetting(key);
    return {
      key,
      label: def.label,
      help: def.help,
      env: def.env,
      secret: Boolean(def.secret),
      fromEnv: fromEnv(key),
      set: Boolean(value) && value !== def.default,
      value: def.secret ? '' : value,
      hint: def.secret && value ? `••••${value.slice(-4)}` : '',
    };
  });
}

// ---------- Passwords and view access (stored as scrypt hashes) ----------

export const PASSWORD_KEY = 'app_password_hash'; // the admin password; key name is from before there were roles
export const READER_PASSWORD_KEY = 'reader_password_hash';
const VIEW_ACCESS_KEY = 'view_access';
// Who may view without being admin: nobody, whoever knows the viewer password, or everyone.
export const VIEW_ACCESS = ['admin', 'password', 'open'];

export const passwordHash = (key) => readDb(key);
export const hasPassword = (key) => Boolean(readDb(key));

export function setPassword(key, password) {
  if (!password) return writeDb(key, '');
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  writeDb(key, `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`);
}

export function checkPassword(key, password) {
  const [scheme, salt, hash] = readDb(key).split(':');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'hex');
  const given = crypto.scryptSync(password, Buffer.from(salt, 'hex'), expected.length);
  return crypto.timingSafeEqual(given, expected);
}

export function getViewAccess() {
  const value = readDb(VIEW_ACCESS_KEY);
  return VIEW_ACCESS.includes(value) ? value : 'admin';
}

export const setViewAccess = (value) => writeDb(VIEW_ACCESS_KEY, value === 'admin' ? '' : value);

// ---------- Backup / restore ----------

// Everything a full backup should carry: the stored settings plus keys that come from .env,
// so that a restore on a fresh server works without the old .env.
export function exportSettings(database = db) {
  const out = Object.fromEntries(database.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
  for (const [key, def] of Object.entries(SETTINGS)) if (process.env[def.env]) out[key] = process.env[def.env];
  return out;
}

// Replaces all stored settings. Only known keys are accepted. Call inside a transaction.
export function replaceSettings(values) {
  db.prepare('DELETE FROM settings').run();
  for (const [key, value] of Object.entries(values || {})) {
    if ((SETTINGS[key] || [PASSWORD_KEY, READER_PASSWORD_KEY, VIEW_ACCESS_KEY].includes(key)) && typeof value === 'string' && value) writeDb(key, value);
  }
}
