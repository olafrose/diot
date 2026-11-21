# Media Collection

Self-hosted catalogue of the books, movies, music, games and magazines you own, so you can check in a store whether you already have something.

- **Scan a barcode** with the phone camera (EAN/UPC/ISBN). The result is one of:
  - ✅ **You already own this**: same barcode (ISBN-10 and ISBN-13 count as the same)
  - ⚠️ **You own another edition**: same Open Library *work* (this groups editions and translations, e.g. *Der kleine Hobbit* ↔ *The Hobbit*), same MusicBrainz release group, or the same normalised title (DVD vs Blu-ray, "Extended Edition", "GOTY"…)
  - 🆕 **Not in your collection**: details are looked up online, and you can add it with one tap
- Search by title, author or ISBN. Matching ignores accents and case.
- Lookup sources:
  - Books: Open Library, then Google Books
  - CDs and vinyl: MusicBrainz
  - DVDs, Blu-rays and games: UPCitemdb (free tier, 100 lookups per day)
  - Magazines: the ISSN is read from the barcode
- "Search online" by title. Movie search needs `TMDB_API_KEY` and game search needs `RAWG_API_KEY` (both free).
- Take your own cover photos. Remote covers are downloaded and stored locally.
- CSV/JSON import and export. The menu (⋯) explains the CSV format.

## Run

```sh
docker compose up -d --build     # http://<host>:8380 and https://<host>:8443
```

Or without Docker (Node 20+): `npm install && npm start`.

Your data lives in the `media-data` Docker volume (`/data`: SQLite DB, covers, TLS cert). Use **Export JSON** from the menu as a backup.

### Camera and HTTPS

Browsers only allow the camera on HTTPS pages. Open `https://<host>:8443` on your phone and accept the certificate warning once. A self-signed certificate is generated on first start; set `TLS_HOSTNAMES` to your server's IP or hostname. You can also supply a real certificate with `TLS_CERT`/`TLS_KEY`. Over plain HTTP you can still take a photo of the barcode.

Tip: use "Add to Home Screen" so it works like an app.

### Configuration (environment variables)

| Variable | Purpose |
|---|---|
| `APP_PASSWORD` | Require a password (any username). Set this before exposing the app beyond your LAN. |
| `TLS_HOSTNAMES` | Extra names/IPs for the self-signed certificate |
| `TLS_CERT`, `TLS_KEY` | Use your own certificate files |
| `TMDB_API_KEY`, `TMDB_LANGUAGE` | Movie/TV title search (themoviedb.org) |
| `RAWG_API_KEY` | Video game title search (rawg.io) |
| `GOOGLE_BOOKS_API_KEY` | Avoids the shared anonymous Google Books quota |
| `HTTP_PORT`, `HTTPS_PORT`, `DATA_DIR` | Ports and data location |
