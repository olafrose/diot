import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import express from 'express';
import { adminPasswordSet, clearSessionCookie, hasSession, initAuth, roleForPassword, roleOf, setSessionCookie } from './lib/auth.js';
import { createBackup, readBackup } from './lib/backup.js';
import { ensureCert } from './lib/cert.js';
import { codeKind, creatorWords, fold, mainTitleKey, normalizeCode, titleKey } from './lib/codes.js';
import { USER_AGENT, enabledProviders, lookupCode, openLibraryWorkId, searchGames, searchMovies, searchOnline } from './lib/lookup.js';
import {
  PASSWORD_KEY, READER_PASSWORD_KEY, SETTINGS, VIEW_ACCESS, checkPassword, describeSettings, fromEnv, getViewAccess,
  hasPassword, initSettings, replaceSettings, setPassword, setSetting, setViewAccess,
} from './lib/settings.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const COVER_DIR = path.join(DATA_DIR, 'covers');
const HTTP_PORT = Number(process.env.HTTP_PORT || 8380);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
// Always accepted as admin password when set, even after a password was set in the app — so you can't lock yourself out.
const BREAK_GLASS_PASSWORD = process.env.BREAK_GLASS_PASSWORD || '';

fs.mkdirSync(COVER_DIR, { recursive: true });

// ---------- Database ----------

const db = new Database(path.join(DATA_DIR, 'collection.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    type        TEXT NOT NULL DEFAULT 'other',
    title       TEXT NOT NULL,
    creator     TEXT,
    year        TEXT,
    format      TEXT,
    barcode     TEXT,
    publisher   TEXT,
    issue       TEXT,
    cover_url   TEXT,
    location    TEXT,
    notes       TEXT,
    work_id     TEXT,  -- groups editions: ol:<work>, mb:<release-group>, tmdb:<id>, rawg:<id>
    search_text TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS items_barcode ON items(barcode);
  CREATE INDEX IF NOT EXISTS items_type ON items(type);
  CREATE INDEX IF NOT EXISTS items_work ON items(work_id);
`);
initSettings(db);
initAuth(DATA_DIR, BREAK_GLASS_PASSWORD);

const TYPES = ['book', 'movie', 'music', 'game', 'magazine', 'other'];
const FIELDS = ['type', 'title', 'creator', 'year', 'format', 'barcode', 'publisher', 'issue', 'cover_url', 'location', 'notes', 'work_id'];

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function cleanItem(body) {
  const it = {};
  for (const f of FIELDS) {
    const v = body?.[f];
    it[f] = v == null ? null : String(v).trim() || null;
  }
  if (!TYPES.includes(it.type)) it.type = 'other';
  if (it.barcode) it.barcode = normalizeCode(it.barcode) || null;
  if (!it.title) throw httpError(400, 'Title is required');
  it.search_text = fold(
    [it.title, it.creator, it.year, it.format, it.barcode, it.publisher, it.issue, it.location, it.notes]
      .filter(Boolean)
      .join(' '),
  );
  return it;
}

const publicItem = ({ search_text, ...rest }) => rest;
const getItem = (id) => db.prepare('SELECT * FROM items WHERE id = ?').get(id);

const insertItem = db.prepare(`
  INSERT INTO items (type, title, creator, year, format, barcode, publisher, issue, cover_url, location, notes, work_id, search_text)
  VALUES (@type, @title, @creator, @year, @format, @barcode, @publisher, @issue, @cover_url, @location, @notes, @work_id, @search_text)
`);
const updateItem = db.prepare(`
  UPDATE items SET type=@type, title=@title, creator=@creator, year=@year, format=@format, barcode=@barcode,
    publisher=@publisher, issue=@issue, cover_url=@cover_url, location=@location, notes=@notes,
    work_id=@work_id, search_text=@search_text, updated_at=datetime('now')
  WHERE id=@id
`);

// Sort titles naturally, ignoring leading articles ("The Hobbit" sorts under H).
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const sortKey = (s) => String(s ?? '').replace(/^(the|a|an|der|die|das|ein|eine|le|la|les|l')\s+/i, '');
const SORTERS = {
  title: (a, b) => collator.compare(sortKey(a.title), sortKey(b.title)),
  creator: (a, b) => collator.compare(a.creator || '￿', b.creator || '￿') || SORTERS.title(a, b),
  year: (a, b) => String(b.year || '').localeCompare(String(a.year || '')) || SORTERS.title(a, b),
  added: (a, b) => b.id - a.id,
};

// ---------- Other editions ----------

// Items that are probably the same work in a different edition/format/translation:
// same work id, or same normalised title (and compatible creator).
function findSimilar(ref, excludeId = null) {
  const key = titleKey(ref.title);
  const main = mainTitleKey(ref.title);
  const words = creatorWords(ref.creator);
  const creatorsCompatible = (r) => {
    const rw = creatorWords(r.creator);
    return !words.size || !rw.size || [...words].some((w) => rw.has(w));
  };
  const rows = db
    .prepare('SELECT * FROM items WHERE type = ? AND id IS NOT ?')
    .all(ref.type || '', excludeId);
  return rows
    .filter((r) => {
      if (ref.barcode && r.barcode === ref.barcode) return false; // exact copies are reported separately
      if (ref.work_id && r.work_id === ref.work_id) return true;
      if (r.type !== ref.type || !key) return false;
      const rKey = titleKey(r.title);
      if (rKey === key) return creatorsCompatible(r);
      // Some editions drop the subtitle ("Sapiens" vs "Sapiens: A Brief History…"). Only accept that
      // when one of the two has no subtitle at all: "Series: Book 1" and "Series: Book 2" by the same
      // author are different books. And if the catalogue knows both works and they differ, trust it.
      const oneLacksSubtitle = key === main || rKey === mainTitleKey(r.title);
      const knownDifferentWorks = ref.work_id && r.work_id && ref.work_id !== r.work_id;
      return r.type === 'book' && words.size > 0 && main === mainTitleKey(r.title) && oneLacksSubtitle &&
        !knownDifferentWorks && creatorWords(r.creator).size > 0 && creatorsCompatible(r);
    })
    .sort(SORTERS.title)
    .map(publicItem);
}

async function fillWorkId(id) {
  const it = getItem(id);
  if (!it || it.work_id || it.type !== 'book' || !it.barcode || codeKind(it.barcode) !== 'isbn') return;
  const workId = await openLibraryWorkId(it.barcode).catch(() => null);
  if (workId) db.prepare('UPDATE items SET work_id = ? WHERE id = ?').run(workId, id);
}

// After a bulk import, look up work ids in the background (politely, ~1 request/second).
async function backfillWorkIds(ids) {
  for (const id of ids) {
    await fillWorkId(id);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// ---------- Cover images ----------

function deleteCoverFile(url) {
  if (url?.startsWith('/covers/')) fs.rm(path.join(COVER_DIR, path.basename(url)), { force: true }, () => {});
}

function storeCover(id, buf, contentType) {
  const ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[contentType] || 'jpg';
  const file = `${id}-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(COVER_DIR, file), buf);
  const old = getItem(id)?.cover_url;
  db.prepare('UPDATE items SET cover_url = ? WHERE id = ?').run(`/covers/${file}`, id);
  if (old !== `/covers/${file}`) deleteCoverFile(old);
}

// Download remote cover art so the collection doesn't depend on third-party hotlinks.
async function cacheRemoteCover(id) {
  const url = getItem(id)?.cover_url;
  if (!url || !/^https?:\/\//i.test(url)) return;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
    const type = (r.headers.get('content-type') || '').split(';')[0];
    if (!r.ok || !type.startsWith('image/')) return;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 500 || buf.length > 15e6) return; // placeholder pixels or absurd sizes
    storeCover(id, buf, type);
  } catch {
    // keep the remote URL; not worth failing the save over
  }
}

// ---------- App ----------

const app = express();
app.disable('x-powered-by');

// ---------- Login (roles: see lib/auth.js) ----------

app.use(express.json({ limit: '25mb' }));

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

app.use((req, res, next) => {
  // Other web apps on the same host count as "same site" for cookies, so refuse changes coming from their pages.
  if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin && hostOf(req.headers.origin) !== req.headers.host) {
    throw httpError(403, 'Request from another site refused');
  }
  if (!/^\/(api|covers)\//.test(req.path) || ['/api/session', '/api/login', '/api/logout'].includes(req.path)) return next();
  const role = roleOf(req);
  if (!role) throw httpError(401, 'Please log in');
  const adminOnly = req.method !== 'GET' || req.path.startsWith('/api/settings') || req.path === '/api/backup'; // backups hold API keys
  if (adminOnly && role !== 'admin') throw httpError(403, 'Only the admin can do this. Log in as admin under ⋯.');
  next();
});

app.get('/api/session', (req, res) => {
  res.json({ role: roleOf(req), loggedIn: hasSession(req), adminPassword: adminPasswordSet(), viewAccess: getViewAccess() });
});

app.post('/api/login', async (req, res) => {
  const role = roleForPassword(String(req.body?.password ?? ''));
  if (!role) {
    await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
    throw httpError(401, 'Wrong password');
  }
  setSessionCookie(res, role);
  res.json({ role });
});

app.post('/api/logout', (req, res) => {
  clearSessionCookie(res);
  res.status(204).end();
});

app.use(express.static(path.join(ROOT, 'public')));
app.use('/covers', express.static(COVER_DIR, { maxAge: '30d', immutable: true }));
app.get('/vendor/html5-qrcode.min.js', (req, res) =>
  res.sendFile(path.join(ROOT, 'node_modules/html5-qrcode/html5-qrcode.min.js')),
);

app.get('/api/config', (req, res) => {
  res.json({ providers: enabledProviders(), httpsPort: HTTPS_PORT });
});

// ---------- Settings ----------

const settingsPayload = () => ({
  fields: describeSettings(),
  access: {
    adminPassword: hasPassword(PASSWORD_KEY),
    breakGlass: Boolean(BREAK_GLASS_PASSWORD),
    readerPassword: hasPassword(READER_PASSWORD_KEY),
    viewAccess: getViewAccess(),
  },
  providers: enabledProviders(),
});

app.get('/api/settings', (req, res) => res.json(settingsPayload()));

// Body: { key: value } for the settings to change; '' removes a value. Keys not sent stay as they are.
app.put('/api/settings', async (req, res) => {
  const changed = [];
  for (const [key, value] of Object.entries(req.body || {})) {
    if (!SETTINGS[key]) throw httpError(400, `Unknown setting: ${key}`);
    if (fromEnv(key)) throw httpError(400, `${SETTINGS[key].label} is set in the .env file and can only be changed there`);
    setSetting(key, value);
    changed.push(key);
  }
  // Try freshly entered keys right away so a typo shows up here, not later as "no results".
  const warnings = [];
  const tests = { tmdb_api_key: ['TMDB', searchMovies], rawg_api_key: ['RAWG', searchGames] };
  for (const key of changed) {
    if (!tests[key] || !req.body[key]) continue;
    const [name, search] = tests[key];
    try {
      await search('star wars');
    } catch (e) {
      warnings.push(`${name} key didn't work (${e.message}). Check that it was copied completely.`);
    }
  }
  res.json({ ...settingsPayload(), warnings });
});

app.put('/api/settings/password', (req, res) => {
  const password = String(req.body?.password ?? '');
  if (password && password.length < 6) throw httpError(400, 'Use at least 6 characters');
  if (password && checkPassword(READER_PASSWORD_KEY, password)) throw httpError(400, 'Use a different password than the viewer password');
  setPassword(PASSWORD_KEY, password);
  setSessionCookie(res, 'admin'); // the new password ends all admin logins, except this one
  res.json(settingsPayload());
});

// Body: { viewAccess: 'admin' | 'password' | 'open', readerPassword } – an empty readerPassword keeps the saved one.
app.put('/api/settings/access', (req, res) => {
  const viewAccess = req.body?.viewAccess;
  const readerPassword = String(req.body?.readerPassword ?? '');
  if (!VIEW_ACCESS.includes(viewAccess)) throw httpError(400, 'Choose who can view the collection');
  if (!adminPasswordSet() && viewAccess !== 'admin') throw httpError(400, 'Set an admin password first');
  if (viewAccess === 'password') {
    if (!readerPassword && !hasPassword(READER_PASSWORD_KEY)) throw httpError(400, 'Enter a viewer password');
    if (readerPassword && readerPassword.length < 6) throw httpError(400, 'Use at least 6 characters');
    if (readerPassword && roleForPassword(readerPassword) === 'admin') throw httpError(400, 'Use a different password than the admin password');
    if (readerPassword) setPassword(READER_PASSWORD_KEY, readerPassword);
  } else {
    setPassword(READER_PASSWORD_KEY, ''); // not needed any more, and shouldn't quietly come back into use later
  }
  setViewAccess(viewAccess);
  res.json(settingsPayload());
});

app.get('/api/stats', (req, res) => {
  const rows = db.prepare('SELECT type, COUNT(*) AS n FROM items GROUP BY type').all();
  res.json(Object.fromEntries(rows.map((r) => [r.type, r.n])));
});

app.get('/api/items', (req, res) => {
  const where = [];
  const params = {};
  if (TYPES.includes(req.query.type)) {
    where.push('type = @type');
    params.type = req.query.type;
  }
  const q = String(req.query.q || '').trim();
  if (q) {
    const terms = fold(q).split(/\s+/).filter(Boolean);
    let cond = terms
      .map((t, i) => {
        params[`t${i}`] = `%${t.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
        return `search_text LIKE @t${i} ESCAPE '\\'`;
      })
      .join(' AND ');
    const code = normalizeCode(q);
    if (/^\d{8,13}$/.test(code) && /^[\d\s-]+X?$/i.test(q)) {
      params.code = code;
      cond = `(${cond}) OR barcode = @code`;
    }
    where.push(`(${cond})`);
  }
  const rows = db.prepare(`SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).all(params);
  rows.sort(SORTERS[req.query.sort] || SORTERS.title);
  res.json(rows.map(publicItem));
});

// "Do I already own this?" — used right after scanning a barcode.
app.get('/api/items/check', (req, res) => {
  const code = normalizeCode(req.query.code);
  if (!code) throw httpError(400, 'No barcode given');
  const matches = db.prepare('SELECT * FROM items WHERE barcode = ?').all(code).map(publicItem);
  matches.sort((a, b) => collator.compare(a.issue || '', b.issue || '') || SORTERS.title(a, b));
  res.json({ code, kind: codeKind(code), matches });
});

app.get('/api/items/:id', (req, res) => {
  const it = getItem(req.params.id);
  if (!it) throw httpError(404, 'Not found');
  res.json(publicItem(it));
});

app.post('/api/items', async (req, res) => {
  const it = cleanItem(req.body);
  const { lastInsertRowid: id } = insertItem.run(it);
  await Promise.all([cacheRemoteCover(id), fillWorkId(id)]);
  res.status(201).json(publicItem(getItem(id)));
});

app.put('/api/items/:id', async (req, res) => {
  const old = getItem(req.params.id);
  if (!old) throw httpError(404, 'Not found');
  const it = cleanItem(req.body);
  // A hand-edited barcode invalidates the work id that came from the old barcode's lookup.
  if (it.barcode !== old.barcode && it.work_id === old.work_id) it.work_id = null;
  updateItem.run({ ...it, id: old.id });
  if (old.cover_url !== it.cover_url) deleteCoverFile(old.cover_url);
  await Promise.all([cacheRemoteCover(old.id), fillWorkId(old.id)]);
  res.json(publicItem(getItem(old.id)));
});

app.delete('/api/items/:id', (req, res) => {
  const old = getItem(req.params.id);
  if (!old) throw httpError(404, 'Not found');
  db.prepare('DELETE FROM items WHERE id = ?').run(old.id);
  deleteCoverFile(old.cover_url);
  res.status(204).end();
});

app.post('/api/items/:id/cover', express.raw({ type: 'image/*', limit: '15mb' }), (req, res) => {
  if (!getItem(req.params.id)) throw httpError(404, 'Not found');
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw httpError(400, 'Expected an image body');
  storeCover(Number(req.params.id), req.body, req.headers['content-type']);
  res.json(publicItem(getItem(req.params.id)));
});

app.get('/api/lookup', async (req, res) => {
  const code = normalizeCode(req.query.code);
  if (!/^\d{8,14}$/.test(code)) throw httpError(400, 'That does not look like a barcode/ISBN');
  const result = await lookupCode(code);
  result.similar = result.item?.title || result.item?.work_id ? findSimilar(result.item) : [];
  res.json(result);
});

// "Do I own another edition of this?" — used before saving and when picking a search result.
app.get('/api/similar', (req, res) => {
  const { type, title, creator, work_id, barcode } = req.query;
  const exclude = req.query.exclude ? Number(req.query.exclude) : null;
  res.json(findSimilar({ type, title, creator, work_id, barcode: normalizeCode(barcode) || null }, exclude));
});

app.get('/api/search-online', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) throw httpError(400, 'Enter a title to search for');
  res.json(await searchOnline(q, req.query.type));
});

// ---------- Import / export ----------

const CSV_COLUMNS = ['id', ...FIELDS, 'created_at', 'updated_at'];

function toCsv(rows) {
  const esc = (v) => (v == null ? '' : /[",\n\r;]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [CSV_COLUMNS.join(','), ...rows.map((r) => CSV_COLUMNS.map((c) => esc(r[c])).join(','))].join('\r\n');
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === ';' || ch === '\t') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows.filter((r) => r.some((c) => c.trim()));
  if (!header) return [];
  const cols = header.map((h) => h.trim().toLowerCase());
  return body.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
}

app.get('/api/export', (req, res) => {
  const rows = db.prepare('SELECT * FROM items ORDER BY id').all().map(publicItem);
  const stamp = new Date().toISOString().slice(0, 10);
  if (req.query.format === 'csv') {
    res.attachment(`diot-${stamp}.csv`).type('text/csv; charset=utf-8').send('﻿' + toCsv(rows));
  } else {
    res.attachment(`diot-${stamp}.json`).json(rows);
  }
});

// Accepts either a JSON array (as exported) or CSV text with a header row.
app.post('/api/import', express.text({ type: ['text/*', 'application/csv'], limit: '25mb' }), (req, res) => {
  const list = typeof req.body === 'string' ? parseCsv(req.body.replace(/^﻿/, '')) : req.body;
  if (!Array.isArray(list)) throw httpError(400, 'Expected a JSON array or CSV file');
  const ids = [];
  const skipped = [];
  db.transaction(() => {
    list.forEach((raw, i) => {
      try {
        ids.push(insertItem.run(cleanItem(raw)).lastInsertRowid);
      } catch (e) {
        skipped.push(`row ${i + 1}: ${e.message}`);
      }
    });
  })();
  backfillWorkIds(ids);
  res.json({ imported: ids.length, skipped });
});

// ---------- Full backup download and restore (same format as `node backup.js`) ----------

app.get('/api/backup', (req, res) => {
  const { buffer } = createBackup(db, COVER_DIR);
  res.set('Cache-Control', 'no-store').attachment(`diot-backup-${new Date().toISOString().slice(0, 10)}.zip`).type('application/zip').send(buffer);
});

const insertItemWithId = db.prepare(`
  INSERT INTO items (id, type, title, creator, year, format, barcode, publisher, issue, cover_url, location, notes,
    work_id, search_text, created_at, updated_at)
  VALUES (@id, @type, @title, @creator, @year, @format, @barcode, @publisher, @issue, @cover_url, @location, @notes,
    @work_id, @search_text, @created_at, @updated_at)
`);

// Before a restore overwrites everything, keep the current state so a wrong file can be undone.
function savePreRestoreBackup() {
  const dir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`;
  fs.writeFileSync(path.join(dir, file), createBackup(db, COVER_DIR).buffer, { mode: 0o600 });
  const old = fs.readdirSync(dir).filter((f) => f.startsWith('pre-restore-')).sort().slice(0, -5);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return file;
}

app.post('/api/restore', express.raw({ type: () => true, limit: '500mb' }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw httpError(400, 'No backup file received');
  let backup;
  try {
    backup = readBackup(req.body);
  } catch (e) {
    throw httpError(400, e.message);
  }
  const { manifest, covers } = backup;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const items = manifest.items.map((raw, i) => {
    try {
      return { ...cleanItem(raw), id: Number(raw.id) || null, created_at: raw.created_at || now, updated_at: raw.updated_at || now };
    } catch (e) {
      throw httpError(400, `Item ${i + 1} in the backup is invalid: ${e.message}`);
    }
  });

  const safetyCopy = savePreRestoreBackup();
  db.transaction(() => {
    db.prepare('DELETE FROM items').run();
    for (const it of items) insertItemWithId.run(it);
    replaceSettings(manifest.settings);
  })();
  for (const f of fs.readdirSync(COVER_DIR)) fs.rmSync(path.join(COVER_DIR, f), { force: true });
  for (const [name, data] of covers) fs.writeFileSync(path.join(COVER_DIR, name), data);
  setSessionCookie(res, 'admin'); // the restored admin password may differ; keep the person who restored logged in

  res.json({
    items: items.length,
    covers: covers.length,
    createdAt: manifest.createdAt,
    passwordSet: adminPasswordSet(),
    safetyCopy,
  });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Server error' });
});

// ---------- Start ----------

http.createServer(app).listen(HTTP_PORT, () => console.log(`HTTP  on http://0.0.0.0:${HTTP_PORT}`));
if (HTTPS_PORT) {
  const tls = await ensureCert(path.join(DATA_DIR, 'certs'));
  https.createServer(tls, app).listen(HTTPS_PORT, () => console.log(`HTTPS on https://0.0.0.0:${HTTPS_PORT}`));
}
