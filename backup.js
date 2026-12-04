// Create a full backup (items, covers, API keys, access settings and password hashes) from the command line.
//
//   docker exec diot node backup.js > diot-backup.zip      (from the Docker host)
//   node backup.js diot-backup.zip                          (without Docker)
//
// Restore it in the app under ⋯ → Settings → Backup.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createBackup } from './lib/backup.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const out = process.argv[2];

if (!out && process.stdout.isTTY) {
  console.error('Usage: node backup.js <file.zip>   or   node backup.js > file.zip');
  process.exit(1);
}

const db = new Database(path.join(DATA_DIR, 'collection.db'), { readonly: true, fileMustExist: true });
const { buffer, counts } = createBackup(db, path.join(DATA_DIR, 'covers'));
db.close();

if (out) fs.writeFileSync(out, buffer, { mode: 0o600 });
else process.stdout.write(buffer);
console.error(`DIOT backup: ${counts.items} items, ${counts.covers} covers, ${(buffer.length / 1e6).toFixed(1)} MB`);
