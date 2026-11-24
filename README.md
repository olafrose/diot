# DIOT – Do I Own This?

Self-hosted catalogue of the books, movies, music, games and magazines you own, so you can check in a store whether you already have something.

- **Scan a barcode** with the phone camera (EAN/UPC/ISBN). The result is one of:
  - ✅ **You already own this**: same barcode (ISBN-10 and ISBN-13 count as the same)
  - ⚠️ **You own another edition**: same Open Library *work* (this groups editions and translations, e.g. *Der kleine Hobbit* ↔ *The Hobbit*), same MusicBrainz release group, or the same normalised title (DVD vs Blu-ray, "Extended Edition", "GOTY"…)
  - 🆕 **Not in your collection**: details are looked up online, and you can add it with one tap
- Search by title, author or ISBN. Matching ignores accents and case.
- Lookup sources:
  - Books: Open Library, Google Books (needs a free API key in practice), K10plus (German libraries)
  - CDs and vinyl: MusicBrainz
  - DVDs, Blu-rays and games: UPCitemdb (free tier, 100 lookups per day)
  - Magazines: the ISSN is read from the barcode
- "Search online" by title. Movie and game search need free TMDB / RAWG API keys, entered under ⋯ → Settings.
- Take your own cover photos. Remote covers are downloaded and stored locally.
- CSV/JSON import and export. The menu (⋯) explains the CSV format.

## Run

```sh
cp .env.example .env            # optional: break-glass password, API keys
docker compose up -d --build     # http://<host>:8380 and https://<host>:8443
```

Or without Docker (Node 20+): `npm install && npm start`.

Your data lives in the `mediacollection_media-data` Docker volume (`/data`: SQLite DB, covers, TLS cert). The volume name is from before the app was renamed.

### Backup and restore

A full backup is a ZIP containing all items, cover images, API keys (including those from `.env`) and the app password hash. Create one on the server:

```sh
docker exec diot node backup.js > diot-backup-$(date +%F).zip
chmod 600 diot-backup-*.zip     # it contains your API keys
```

Keep it somewhere other than this server. To restore, go to ⋯ → Settings → Backup in the app (on a fresh install too). A restore replaces everything. Afterwards the password from the backup applies; the break-glass password from `.env` keeps working. Before restoring, the app saves the current state to `/data/backups/pre-restore-*.zip` (the last 5 are kept), so a wrong restore can be undone by restoring that file:

```sh
docker cp diot:/data/backups/<file>.zip .
```

The CSV/JSON export in the menu contains only the items, without covers or settings. It's meant for spreadsheets, not for backups.

### Camera and HTTPS

Browsers only allow the camera on HTTPS pages. Open `https://<host>:8443` on your phone and accept the certificate warning once. A self-signed certificate is generated on first start; set `TLS_HOSTNAMES` to your server's IP or hostname. You can also supply a real certificate with `TLS_CERT`/`TLS_KEY`. Over plain HTTP you can still take a photo of the barcode.

Tip: use "Add to Home Screen" so it works like an app.

### Settings, secrets and passwords

- **In the app (⋯ → Settings):** lookup API keys (TMDB for movie search, RAWG for game search, optional Google Books) and the app password. Keys are tested when you save them and are never shown again in full.
- **`.env`** (copy from `.env.example`, never committed): secrets for the server.
  - `BREAK_GLASS_PASSWORD` is always accepted at the login prompt, even after a password was set in the app. Use it if you forget the app password, then set a new one under Settings.
  - API keys can also be put here. A key in `.env` wins over the app and is shown read-only there.
- **`docker-compose.yml`:** deployment only (ports, certificate hostnames, data volume).

After editing `.env` or `docker-compose.yml`, run `docker compose up -d`.

The login prompt is the browser's own dialog. Any username works; only the password is checked. Set a password before making the app reachable from outside your home network.

### Deployment options (`docker-compose.yml`)

| Variable | Purpose |
|---|---|
| `TLS_HOSTNAMES` | Extra names/IPs for the self-signed certificate |
| `TLS_CERT`, `TLS_KEY` | Use your own certificate files |
| `HTTP_PORT`, `HTTPS_PORT`, `DATA_DIR` | Ports and data location |
