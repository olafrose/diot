// Online metadata lookups. All providers are free; the ones that need an API key
// are only used when the key is configured (settings page or .env).
import { codeKind, issnFromEan } from './codes.js';
import { getSetting } from './settings.js';

export const USER_AGENT = 'DIOT/1.0 (Do I Own This? - self-hosted personal catalogue)';

export function enabledProviders() {
  return {
    books: ['Open Library', 'Google Books', 'K10plus (German libraries)'],
    music: ['MusicBrainz'],
    barcode: ['UPCitemdb (100 lookups/day)'],
    movies: getSetting('tmdb_api_key') ? ['TMDB'] : [],
    games: getSetting('rawg_api_key') ? ['RAWG'] : [],
  };
}

// fetch with a timeout that retries once when the connection itself fails
// (Open Library regularly drops connections; a second attempt usually works).
async function fetchRetry(url, options = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
    } catch (e) {
      if (attempt >= 2 || e.name === 'TimeoutError') throw new Error(`${new URL(url).host} unreachable (${e.message})`);
      await new Promise((res) => setTimeout(res, 700));
    }
  }
}

async function getJson(url, headers = {}, retries = 2) {
  const r = await fetchRetry(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers },
  });
  // MusicBrainz answers 503 when called more than once per second; wait and retry.
  if (r.status === 503 && retries > 0) {
    await new Promise((res) => setTimeout(res, 1500));
    return getJson(url, headers, retries - 1);
  }
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
  return r.json();
}

const yearOf = (s) => (String(s ?? '').match(/\b(1[5-9]\d\d|20\d\d)\b/) || [])[1] || null;

// Merge several partial results; earlier ones win per field.
function merge(results) {
  const out = {};
  for (const r of results) {
    if (!r) continue;
    for (const [k, v] of Object.entries(r)) if (out[k] == null && v != null && v !== '') out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

// Run lookups in parallel, swallowing individual provider failures.
async function settle(promises) {
  const res = await Promise.allSettled(promises);
  const errors = res.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
  return { values: res.map((r) => (r.status === 'fulfilled' ? r.value : null)), errors };
}

// ---------- Books ----------

// Open Library groups all editions and translations of a book under one "work".
export async function openLibraryWorkId(isbn) {
  const r = await fetchRetry(`https://openlibrary.org/isbn/${isbn}.json`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!r.ok) return null;
  const key = (await r.json()).works?.[0]?.key;
  return key ? `ol:${key.replace('/works/', '')}` : null;
}

async function openLibraryIsbn(isbn) {
  const [j, work_id] = await Promise.all([
    getJson(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`),
    openLibraryWorkId(isbn).catch(() => null),
  ]);
  const b = j[`ISBN:${isbn}`];
  if (!b) return work_id ? { work_id } : null;
  return {
    work_id,
    type: 'book',
    title: b.subtitle ? `${b.title}: ${b.subtitle}` : b.title,
    creator: (b.authors || []).map((a) => a.name).join(', ') || null,
    year: yearOf(b.publish_date),
    publisher: b.publishers?.[0]?.name || null,
    cover_url: b.cover?.large || b.cover?.medium || null,
    source: 'Open Library',
  };
}

// K10plus: union catalogue of ~1000 German libraries (GBV/SWB). No key needed, good coverage of
// German-language books that Open Library lacks. Answers in XML (Dublin Core).
async function k10plusIsbn(isbn) {
  const url = `https://sru.k10plus.de/opac-de-627?version=1.1&operation=searchRetrieve&query=pica.isb%3D${isbn}&maximumRecords=1&recordSchema=dc`;
  const r = await fetchRetry(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!r.ok) throw new Error(`${r.status} from sru.k10plus.de`);
  const xml = await r.text();
  const field = (name) =>
    [...xml.matchAll(new RegExp(`<dc:${name}[^>]*>([^<]*)</dc:${name}>`, 'g'))].map((m) => decodeXml(m[1]).trim());
  const [title] = field('title');
  if (!title) return null;
  const contributors = field('contributor');
  // "Jacka, Benedict , 1980- (VerfasserIn)" -> "Benedict Jacka"
  const person = (c) => {
    const [last, first] = c.replace(/\s*\([^)]*\)\s*$/, '').split(',').map((x) => x.trim());
    return first && !/^\d/.test(first) ? `${first} ${last}` : last;
  };
  const authors = contributors.filter((c) => /\((?:VerfasserIn|Verfasser|Autor|AutorIn)\)$/.test(c)).map(person);
  const publisher = contributors.find((c) => /\(Verlag\)$/.test(c))?.replace(/\s*\(Verlag\)$/, '');
  return {
    type: 'book',
    // "Haus Ashford - Magie verpflichtet: Roman" -> drop the genre label publishers append
    // ("…: Roman", "…: ein Nordsee-Krimi", "…: Kriminalroman", "…: Thriller")
    title: title.replace(/\s*:\s*(?:(?:ein|eine)\s+)?[\p{L}-]*(?:roman|krimi|thriller|erzählung|erzählungen|novelle|sachbuch)$/iu, ''),
    creator: authors.join(', ') || null,
    year: yearOf(field('date')[0]),
    publisher: publisher || null,
    source: 'K10plus',
  };
}

function decodeXml(s) {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (m, e) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
    if (named) return named;
    return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
}

// Open Library often has a cover for an ISBN even when it has no other data about the book.
async function openLibraryCoverByIsbn(isbn) {
  const url = `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`;
  const r = await fetchRetry(url, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT } });
  return r.ok ? { cover_url: url.replace('?default=false', '') } : null;
}

async function googleBooksIsbn(isbn) {
  const apiKey = getSetting('google_books_api_key');
  const key = apiKey ? `&key=${encodeURIComponent(apiKey)}` : '';
  const j = await getJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}${key}`);
  const v = j.items?.[0]?.volumeInfo;
  if (!v) return null;
  return googleVolume(v);
}

function googleVolume(v) {
  return {
    type: 'book',
    title: v.subtitle ? `${v.title}: ${v.subtitle}` : v.title,
    creator: (v.authors || []).join(', ') || null,
    year: yearOf(v.publishedDate),
    publisher: v.publisher || null,
    cover_url: (v.imageLinks?.thumbnail || v.imageLinks?.smallThumbnail || '').replace(/^http:/, 'https:') || null,
    barcode: v.industryIdentifiers?.find((i) => i.type === 'ISBN_13')?.identifier || null,
    source: 'Google Books',
  };
}

// ---------- Music ----------

function mbRelease(r) {
  return {
    type: 'music',
    title: r.title,
    creator: (r['artist-credit'] || []).map((a) => a.name + (a.joinphrase || '')).join('') || null,
    year: yearOf(r.date),
    format: r.media?.[0]?.format?.replace(/^12" /, '') || null,
    publisher: r['label-info']?.[0]?.label?.name || null,
    barcode: r.barcode || null,
    work_id: r['release-group']?.id ? `mb:${r['release-group'].id}` : null,
    cover_url: r['release-group']?.id
      ? `https://coverartarchive.org/release-group/${r['release-group'].id}/front-500`
      : null,
    source: 'MusicBrainz',
  };
}

async function musicBrainzBarcode(code) {
  const q = code.startsWith('0') ? `barcode:${code} OR barcode:${code.slice(1)}` : `barcode:${code}`;
  const j = await getJson(`https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(q)}&fmt=json&limit=5`);
  const r = (j.releases || []).find((x) => x.score >= 90);
  return r ? mbRelease(r) : null;
}

// ---------- Generic product barcodes (movies, games, ...) ----------

const FORMAT_RULES = [
  [/\b4k\b|ultra hd|\buhd\b/, 'movie', '4K UHD'],
  [/blu-?ray/, 'movie', 'Blu-ray'],
  [/\bdvd\b/, 'movie', 'DVD'],
  [/\bvhs\b/, 'movie', 'VHS'],
  [/playstation 5|\bps5\b/, 'game', 'PS5'],
  [/playstation 4|\bps4\b/, 'game', 'PS4'],
  [/playstation 3|\bps3\b/, 'game', 'PS3'],
  [/playstation 2|\bps2\b/, 'game', 'PS2'],
  [/\bps vita\b|playstation vita/, 'game', 'PS Vita'],
  [/\bpsp\b/, 'game', 'PSP'],
  [/switch 2/, 'game', 'Nintendo Switch 2'],
  [/nintendo switch|\bswitch\b/, 'game', 'Nintendo Switch'],
  [/xbox series/, 'game', 'Xbox Series X|S'],
  [/xbox one/, 'game', 'Xbox One'],
  [/xbox 360/, 'game', 'Xbox 360'],
  [/\bxbox\b/, 'game', 'Xbox'],
  [/\bwii u\b/, 'game', 'Wii U'],
  [/\bwii\b/, 'game', 'Wii'],
  [/gamecube/, 'game', 'GameCube'],
  [/\b3ds\b/, 'game', 'Nintendo 3DS'],
  [/nintendo ds|\bnds\b/, 'game', 'Nintendo DS'],
  [/vinyl|\blp\b/, 'music', 'Vinyl'],
  [/audio cd|\bcd\b/, 'music', 'CD'],
];

function guessTypeAndFormat(title, category) {
  const t = `${title} ${category}`.toLowerCase();
  for (const [re, type, format] of FORMAT_RULES) if (re.test(t)) return { type, format };
  const c = String(category).toLowerCase();
  if (/video game/.test(c)) return { type: 'game', format: null };
  if (/dvd|movie|video|film/.test(c)) return { type: 'movie', format: null };
  if (/music|cd/.test(c)) return { type: 'music', format: null };
  if (/book/.test(c)) return { type: 'book', format: null };
  return { type: null, format: null };
}

function cleanProductTitle(title) {
  return String(title)
    .replace(/\s*[[(](?:blu-?ray|dvd|4k|uhd|ultra hd|cd|vinyl|import|region[^)\]]*|widescreen|special edition)[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+(?:playstation|xbox|nintendo|ps\d|pc)\b.*$/i, '')
    .replace(/\s+\|.*$/, '') // marketplace noise: "Title | Dvd | Condition Very Good"
    .replace(/\s{2,}/g, ' ')
    .trim();
}

async function upcItemDb(code) {
  const r = await fetch(`https://api.upcitemdb.com/prod/trial/lookup?upc=${code}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (r.status === 429) throw new Error('UPCitemdb daily limit reached');
  if (!r.ok) return null; // 400 = unknown/invalid code
  const j = await r.json();
  const it = j.items?.[0];
  if (!it) return null;
  const { type, format } = guessTypeAndFormat(it.title, it.category || '');
  return {
    type,
    title: cleanProductTitle(it.title),
    format,
    publisher: it.brand || it.publisher || null,
    cover_url: it.images?.[0] || null,
    source: 'UPCitemdb',
  };
}

// ---------- Barcode entry point ----------

export async function lookupCode(code) {
  const kind = codeKind(code);

  if (kind === 'isbn') {
    const { values, errors } = await settle([
      openLibraryIsbn(code),
      googleBooksIsbn(code),
      k10plusIsbn(code),
      openLibraryCoverByIsbn(code),
    ]);
    // Only a cover found, no title anywhere: treat as not found (but keep the cover for the form).
    const item = merge(values);
    if (item && !item.title) item.source = 'cover only';
    return { code, kind, item: item && { ...item, barcode: code, type: 'book' }, errors };
  }

  if (kind === 'issn') {
    const issn = issnFromEan(code);
    return {
      code,
      kind,
      issn,
      item: { type: 'magazine', barcode: code, notes: `ISSN ${issn}`, source: 'barcode' },
      errors: [],
    };
  }

  const { values, errors } = await settle([musicBrainzBarcode(code), upcItemDb(code)]);
  const [mb, upc] = values;
  // MusicBrainz is authoritative for music; UPCitemdb fills in for everything else.
  const item = mb ? merge([mb, upc && { cover_url: upc.cover_url }]) : upc;
  return { code, kind, item: item && { ...item, barcode: code }, errors };
}

// ---------- Search by title ----------

async function searchBooks(q) {
  const fields = 'key,title,subtitle,author_name,first_publish_year,cover_i,publisher';
  const j = await getJson(`https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=12&fields=${fields}`);
  return (j.docs || []).map((d) => ({
    type: 'book',
    title: d.subtitle ? `${d.title}: ${d.subtitle}` : d.title,
    creator: (d.author_name || []).slice(0, 3).join(', ') || null,
    year: d.first_publish_year ? String(d.first_publish_year) : null,
    publisher: d.publisher?.[0] || null,
    work_id: d.key ? `ol:${d.key.replace('/works/', '')}` : null,
    cover_url: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : null,
    source: 'Open Library',
  }));
}

async function searchMusic(q) {
  // Every word must match either the album or the artist ("homework daft punk").
  const terms = q.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, ' ').split(/\s+/).filter(Boolean);
  const query = terms.map((t) => `(release:${t} OR artist:${t})`).join(' AND ');
  const j = await getJson(`https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(query)}&fmt=json&limit=25`);
  const seen = new Set();
  return (j.releases || [])
    .map(mbRelease)
    .filter((r) => {
      const key = [r.title, r.creator, r.format, r.year].join('|');
      return !seen.has(key) && seen.add(key);
    })
    .slice(0, 12);
}

export async function searchMovies(q) {
  const TMDB_API_KEY = getSetting('tmdb_api_key');
  if (!TMDB_API_KEY) return [];
  const auth = TMDB_API_KEY.length > 40 ? { Authorization: `Bearer ${TMDB_API_KEY}` } : {};
  const key = TMDB_API_KEY.length > 40 ? '' : `&api_key=${encodeURIComponent(TMDB_API_KEY)}`;
  const j = await getJson(
    `https://api.themoviedb.org/3/search/multi?query=${encodeURIComponent(q)}&language=${encodeURIComponent(getSetting('tmdb_language'))}${key}`,
    auth,
  );
  return (j.results || [])
    .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
    .slice(0, 12)
    .map((r) => ({
      type: 'movie',
      title: r.title || r.name,
      year: yearOf(r.release_date || r.first_air_date),
      notes: r.media_type === 'tv' ? 'TV series' : null,
      work_id: `tmdb:${r.media_type}/${r.id}`,
      cover_url: r.poster_path ? `https://image.tmdb.org/t/p/w500${r.poster_path}` : null,
      source: 'TMDB',
    }));
}

export async function searchGames(q) {
  const RAWG_API_KEY = getSetting('rawg_api_key');
  if (!RAWG_API_KEY) return [];
  const j = await getJson(
    `https://api.rawg.io/api/games?search=${encodeURIComponent(q)}&page_size=12&key=${encodeURIComponent(RAWG_API_KEY)}`,
  );
  return (j.results || []).map((g) => ({
    type: 'game',
    title: g.name,
    year: yearOf(g.released),
    notes: (g.platforms || []).map((p) => p.platform.name).join(', ') || null,
    work_id: `rawg:${g.id}`,
    cover_url: g.background_image || null,
    source: 'RAWG',
  }));
}

const SEARCHERS = { book: searchBooks, music: searchMusic, movie: searchMovies, game: searchGames };

export async function searchOnline(q, type) {
  const searchers = SEARCHERS[type] ? [SEARCHERS[type]] : Object.values(SEARCHERS);
  const { values, errors } = await settle(searchers.map((s) => s(q)));
  return { results: values.flat().filter(Boolean), errors };
}
