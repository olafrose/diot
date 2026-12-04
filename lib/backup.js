// Full backups: one ZIP with every item, all cover images and the settings (API keys,
// access settings with password hashes). Unlike the CSV/JSON export, this is meant for disaster recovery and
// contains secrets – keep backup files somewhere private.
import fs from 'node:fs';
import path from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { exportSettings } from './settings.js';

const FORMAT = 1;
const COVER_NAME = /^[\w.-]+$/;

export function createBackup(db, coverDir) {
  const items = db.prepare('SELECT * FROM items ORDER BY id').all().map(({ search_text, ...item }) => item);
  const covers = {};
  for (const item of items) {
    const name = item.cover_url?.startsWith('/covers/') && path.basename(item.cover_url);
    const file = name && path.join(coverDir, name);
    if (file && COVER_NAME.test(name) && fs.existsSync(file)) covers[name] = [fs.readFileSync(file), { level: 0 }]; // already compressed
  }
  const manifest = {
    app: 'diot',
    format: FORMAT,
    createdAt: new Date().toISOString(),
    counts: { items: items.length, covers: Object.keys(covers).length },
    items,
    settings: exportSettings(db),
  };
  const zip = zipSync({ 'backup.json': strToU8(JSON.stringify(manifest, null, 1)), covers }, { level: 6 });
  return { buffer: Buffer.from(zip), counts: manifest.counts };
}

export function readBackup(buffer) {
  let files;
  try {
    files = unzipSync(new Uint8Array(buffer), {
      filter: (f) => f.originalSize < 50e6 && (f.name === 'backup.json' || /^covers\/[\w.-]+$/.test(f.name)),
    });
  } catch {
    throw new Error('This is not a DIOT backup (not a ZIP file).');
  }
  if (!files['backup.json']) throw new Error('This is not a DIOT backup (backup.json is missing).');
  let manifest;
  try {
    manifest = JSON.parse(strFromU8(files['backup.json']));
  } catch {
    throw new Error('The backup is damaged (backup.json is not valid).');
  }
  if (manifest.app !== 'diot' || !Array.isArray(manifest.items)) throw new Error('This is not a DIOT backup.');
  if (manifest.format !== FORMAT) throw new Error(`Unsupported backup format ${manifest.format}.`);
  const covers = Object.entries(files)
    .filter(([name]) => name.startsWith('covers/'))
    .map(([name, data]) => [name.slice('covers/'.length), data]);
  return { manifest, covers };
}
