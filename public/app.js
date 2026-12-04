'use strict';

const $ = (sel, el = document) => el.querySelector(sel);

const TYPES = {
  book: { icon: '📚', label: 'Book', plural: 'Books' },
  movie: { icon: '🎬', label: 'Movie / TV', plural: 'Movies' },
  music: { icon: '💿', label: 'Music', plural: 'Music' },
  game: { icon: '🎮', label: 'Game', plural: 'Games' },
  magazine: { icon: '📰', label: 'Magazine', plural: 'Magazines' },
  other: { icon: '📦', label: 'Other', plural: 'Other' },
};
const CREATOR_LABEL = { book: 'Author', movie: 'Director', music: 'Artist', game: 'Developer', magazine: 'Editor', other: 'Creator' };
const PUBLISHER_LABEL = { book: 'Publisher', movie: 'Studio', music: 'Label', game: 'Publisher', magazine: 'Publisher', other: 'Publisher / Brand' };
const FORMATS = {
  book: ['Hardcover', 'Paperback', 'E-book', 'Audiobook', 'Comic', 'Manga'],
  movie: ['DVD', 'Blu-ray', '4K UHD', 'VHS', 'Digital'],
  music: ['CD', 'Vinyl', 'Cassette', 'SACD', 'Digital'],
  game: ['PS5', 'PS4', 'PS3', 'PS2', 'PS1', 'PS Vita', 'PSP', 'Xbox Series X|S', 'Xbox One', 'Xbox 360', 'Xbox',
    'Nintendo Switch 2', 'Nintendo Switch', 'Wii U', 'Wii', 'GameCube', 'N64', 'SNES', 'NES', 'Nintendo 3DS',
    'Nintendo DS', 'Game Boy', 'PC', 'Board game'],
  magazine: ['Print', 'Digital'],
  other: [],
};

const state = {
  q: '',
  type: '',
  sort: localStorage.getItem('sort') || 'title',
  items: [],
  locations: new Set(),
  config: null,
  session: null, // { role: 'admin' | 'reader' | null, loggedIn, adminPassword, viewAccess }
  editing: null, // id of the item in the form, or null for a new one
  coverBlob: null,
  dupConfirmed: false,
  fromScan: false,
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const isAdmin = () => state.session?.role === 'admin';
const looksLikeCode = (s) => /^[\d\s-]{8,17}[xX]?$/.test(s.trim()) && s.replace(/\D/g, '').length >= 8;

async function api(path, opts = {}) {
  const headers = {};
  let body = opts.body;
  if (body && !(body instanceof Blob) && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const r = await fetch(path, { ...opts, body, headers: { ...headers, ...opts.headers } });
  if (r.status === 401 && path !== '/api/login') {
    state.session = { ...state.session, role: null }; // logged out meanwhile, e.g. the password was changed
    showLogin();
  }
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `${r.status} ${r.statusText}`);
  return r.status === 204 ? null : r.json();
}

let toastTimer;
function toast(msg, ms = 2500) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

function openDialog(dlg) {
  if (!dlg.open) dlg.showModal();
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) e.target.closest('dialog').close();
});

// ---------- List ----------

function coverHtml(it, cls = 'thumb') {
  const icon = TYPES[it.type]?.icon || '📦';
  return it.cover_url
    ? `<div class="${cls}"><img loading="lazy" src="${esc(it.cover_url)}" alt="" onerror="this.replaceWith(document.createTextNode('${icon}'))"></div>`
    : `<div class="${cls}">${icon}</div>`;
}

function itemHtml(it) {
  const sub = [it.creator, it.year].filter(Boolean).join(' · ');
  const meta = [
    `<span class="badge">${TYPES[it.type]?.icon || ''} ${esc(it.format || TYPES[it.type]?.label || '')}</span>`,
    it.issue ? `<span class="badge">Issue ${esc(it.issue)}</span>` : '',
    it.location ? `<span class="muted">📍 ${esc(it.location)}</span>` : '',
  ].join(' ');
  return `<li data-id="${it.id}">${coverHtml(it)}
    <div class="info"><div class="t">${esc(it.title)}</div>
    ${sub ? `<div class="s">${esc(sub)}</div>` : ''}<div class="m">${meta}</div></div></li>`;
}

async function loadStats() {
  const stats = await api('/api/stats');
  const total = Object.values(stats).reduce((a, b) => a + b, 0);
  $('#total').textContent = total ? `· ${total}` : '';
  const chips = [['', 'All', total]];
  for (const [k, t] of Object.entries(TYPES)) if (stats[k] || state.type === k) chips.push([k, `${t.icon} ${t.plural}`, stats[k] || 0]);
  $('#filters').innerHTML = chips
    .map(([k, label, n]) => `<button data-type="${k}" class="chip ${state.type === k ? 'on' : ''}">${label} <small>${n}</small></button>`)
    .join('');
}

let loadSeq = 0;
async function loadItems() {
  const seq = ++loadSeq;
  const params = new URLSearchParams({ q: state.q, type: state.type, sort: state.sort });
  const items = await api(`/api/items?${params}`);
  if (seq !== loadSeq) return; // a newer search is already under way
  state.items = items;
  items.forEach((it) => it.location && state.locations.add(it.location));
  $('#list').innerHTML = items.map(itemHtml).join('');

  const empty = $('#empty');
  const banner = $('#notOwned');
  banner.classList.add('hidden');
  empty.classList.add('hidden');
  if (items.length) return;
  if (state.q && looksLikeCode(state.q)) {
    banner.innerHTML = `<strong>Not in your collection.</strong> <button id="bannerCheck" class="primary">Look up ${esc(state.q)}</button>`;
    banner.classList.remove('hidden');
    $('#bannerCheck').onclick = () => handleCode(state.q, false);
  } else if (state.q) {
    banner.innerHTML = `<strong>Nothing matching “${esc(state.q)}”.</strong> <button id="bannerAdd" class="primary admin-only">Add it</button>`;
    banner.classList.remove('hidden');
    $('#bannerAdd').onclick = () => openForm({ title: state.q, type: state.type || 'book' });
  } else {
    empty.textContent = state.type ? 'Nothing here yet.'
      : isAdmin() ? 'Your collection is empty. Scan a barcode or tap ＋ to add your first item.' : 'The collection is empty.';
    empty.classList.remove('hidden');
  }
}

const refresh = () => Promise.all([loadStats(), loadItems()]).catch((e) => toast(e.message));

let searchTimer;
$('#q').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = e.target.value.trim();
    loadItems().catch((err) => toast(err.message));
  }, 200);
});
$('#filters').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-type]');
  if (!chip) return;
  state.type = chip.dataset.type;
  refresh();
});
$('#sort').value = state.sort;
$('#sort').addEventListener('change', (e) => {
  state.sort = e.target.value;
  localStorage.setItem('sort', state.sort);
  loadItems();
});
$('#list').addEventListener('click', async (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) openForm(await api(`/api/items/${li.dataset.id}`));
});

// ---------- Scanning ----------

const BARCODE_FORMATS = [
  Html5QrcodeSupportedFormats.EAN_13,
  Html5QrcodeSupportedFormats.EAN_8,
  Html5QrcodeSupportedFormats.UPC_A,
  Html5QrcodeSupportedFormats.UPC_E,
];
const scannerConfig = { formatsToSupport: BARCODE_FORMATS, verbose: false, experimentalFeatures: { useBarCodeDetectorIfSupported: true } };
let scanner = null;
let handlingScan = false;

async function openScanner() {
  const dlg = $('#scanDlg');
  $('#manualCode').reset();
  openDialog(dlg);
  handlingScan = false;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    const httpsUrl = `https://${location.hostname}:${state.config?.httpsPort || 8443}/`;
    $('#scanHint').innerHTML = `The live camera only works over HTTPS. <a href="${esc(httpsUrl)}">Open the HTTPS version</a>
      (accept the certificate warning once) — or take a photo of the barcode below.`;
    return;
  }
  $('#scanHint').textContent = 'Point the camera at the barcode (EAN / UPC / ISBN).';
  try {
    scanner = new Html5Qrcode('reader', scannerConfig);
    await scanner.start(
      { facingMode: 'environment' },
      {
        fps: 15,
        qrbox: (w, h) => ({ width: Math.floor(Math.min(w * 0.9, 480)), height: Math.max(60, Math.floor(Math.min(h * 0.5, 200))) }),
      },
      onDecoded,
      () => {},
    );
    if (!dlg.open) stopScanner(); // dialog was closed while the camera was starting
  } catch (e) {
    scanner = null;
    $('#scanHint').textContent = `Couldn't start the camera (${e?.message || e}). Use a photo or type the code instead.`;
  }
}

async function stopScanner() {
  const s = scanner;
  scanner = null;
  if (!s) return;
  try {
    if (s.isScanning) await s.stop();
    s.clear();
  } catch { /* already stopped */ }
}

function onDecoded(text) {
  if (handlingScan) return;
  handlingScan = true;
  navigator.vibrate?.(60);
  $('#scanDlg').close();
  handleCode(text);
}

$('#scanDlg').addEventListener('close', stopScanner);
$('#scanBtn').addEventListener('click', openScanner);
$('#manualCode').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = e.target.code.value.trim();
  if (!code) return;
  $('#scanDlg').close();
  handleCode(code);
});
$('#photoInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  await stopScanner();
  $('#scanHint').textContent = 'Reading barcode from photo…';
  const reader = new Html5Qrcode('fileReader', scannerConfig);
  try {
    const text = await reader.scanFile(file, false);
    $('#scanDlg').close();
    handleCode(text);
  } catch {
    $('#scanHint').textContent = "Couldn't find a barcode in that photo. Try again closer and in focus, or type the code.";
  } finally {
    reader.clear();
  }
});

function verdict(kind, title, text = '') {
  return `<div class="verdict ${kind}"><div class="big">${title}</div>${text ? `<div>${text}</div>` : ''}</div>`;
}

function cardsHtml(items) {
  return `<ul class="list compact">${items.map(itemHtml).join('')}</ul>`;
}

function candidateHtml(c) {
  const sub = [c.creator, c.year, c.format, c.publisher].filter(Boolean).join(' · ');
  return `<div class="candidate">${coverHtml(c)}<div class="info"><div class="t">${esc(c.title || '(no title found)')}</div>
    ${sub ? `<div class="s">${esc(sub)}</div>` : ''}<div class="m muted">${TYPES[c.type]?.icon || ''} ${esc(c.source || '')}</div></div></div>`;
}

function setResultActions(buttons) {
  const box = $('#resultActions');
  box.innerHTML = '';
  for (const [label, cls, fn] of buttons.filter(Boolean)) {
    const b = document.createElement('button');
    b.textContent = label;
    b.className = cls;
    b.onclick = fn;
    box.append(b);
  }
}

const scanNextBtn = ['📷 Scan next', '', () => { $('#resultDlg').close(); openScanner(); }];

async function handleCode(raw, fromScan = true) {
  state.fromScan = fromScan;
  const dlg = $('#resultDlg');
  const body = $('#resultBody');
  $('#resultTitle').textContent = raw;
  body.innerHTML = '<p class="hint">Checking your collection…</p>';
  setResultActions([]);
  openDialog(dlg);

  let check;
  try {
    check = await api(`/api/items/check?code=${encodeURIComponent(raw)}`);
  } catch (e) {
    body.innerHTML = verdict('bad', 'Error', esc(e.message));
    setResultActions([scanNextBtn]);
    return;
  }
  $('#resultTitle').textContent = check.code;

  if (check.matches.length) {
    const mag = check.matches[0].type === 'magazine';
    const issues = check.matches.map((m) => m.issue).filter(Boolean);
    body.innerHTML =
      verdict(
        'own',
        mag ? '✅ You have issues of this magazine' : '✅ You already own this',
        mag && issues.length ? `Issues you have: <strong>${issues.map(esc).join(', ')}</strong>` : '',
      ) + cardsHtml(check.matches);
    setResultActions([
      isAdmin() && [mag ? '＋ Add this issue' : '＋ Add another copy', '', () => {
        const { id, created_at, updated_at, issue, location, notes, ...copy } = check.matches[0];
        dlg.close();
        openForm(copy);
        state.dupConfirmed = true; // the user explicitly asked for another copy
      }],
      scanNextBtn,
    ]);
    return;
  }

  body.innerHTML = verdict('new', '🆕 Not in your collection', 'Looking it up online and checking for other editions…');
  setResultActions([scanNextBtn]);
  let res;
  try {
    res = await api(`/api/lookup?code=${encodeURIComponent(check.code)}`);
  } catch (e) {
    res = { item: null, similar: [], errors: [e.message] };
  }
  const item = res.item || { barcode: check.code, type: check.kind === 'isbn' ? 'book' : '' };
  let html = res.similar.length
    ? verdict('similar', '⚠️ You own another edition', 'Not this exact barcode, but this looks like the same work:') + cardsHtml(res.similar)
    : verdict('new', '🆕 Not in your collection');
  html += res.item?.title
    ? `<h3>Scanned item</h3>${candidateHtml(res.item)}`
    : `<p class="hint">No details found online for this barcode${res.issn ? ` (magazine, ISSN ${esc(res.issn)})` : ''}.
       You can still add it by hand${res.errors?.length ? ` <br><small>${res.errors.map(esc).join('; ')}</small>` : ''}.</p>`;
  body.innerHTML = html;
  setResultActions([
    isAdmin() && ['＋ Add to collection', 'primary', () => { dlg.close(); openForm(item); }],
    scanNextBtn,
  ]);
}

$('#resultBody').addEventListener('click', async (e) => {
  const li = e.target.closest('li[data-id]');
  if (!li) return;
  $('#resultDlg').close();
  openForm(await api(`/api/items/${li.dataset.id}`));
});

// ---------- Add / edit form ----------

const form = $('#itemForm');
$('#typeSelect').innerHTML = Object.entries(TYPES).map(([k, t]) => `<option value="${k}">${t.icon} ${t.label}</option>`).join('');

function updateTypeFields() {
  const type = form.type.value;
  $('#creatorLabel').textContent = CREATOR_LABEL[type];
  $('#publisherLabel').textContent = PUBLISHER_LABEL[type];
  $('#formatList').innerHTML = FORMATS[type].map((f) => `<option value="${esc(f)}">`).join('');
  $('#issueField').classList.toggle('hidden', type !== 'magazine');
}

function setCoverPreview(src) {
  const img = $('#coverPreview');
  img.src = src || '';
  img.classList.toggle('hidden', !src);
  $('#coverClear').classList.toggle('hidden', !src);
}

function showFormWarning(html) {
  const w = $('#formWarning');
  w.innerHTML = html;
  w.classList.toggle('hidden', !html);
}

function openForm(item = {}) {
  form.reset();
  state.editing = item.id || null;
  state.coverBlob = null;
  state.dupConfirmed = false;
  // Set every field explicitly: form.reset() leaves hidden inputs (cover_url, work_id) untouched,
  // which would otherwise carry over from the previously edited item.
  for (const el of form.elements) if (el.name && el.name !== 'type') el.value = item[el.name] ?? '';
  form.type.value = TYPES[item.type] ? item.type : state.type || 'book';
  updateTypeFields();
  setCoverPreview(item.cover_url);
  showFormWarning('');
  $('#onlineResults').innerHTML = '';
  $('#formStatus').textContent = '';
  $('#saveBtn').textContent = 'Save';
  $('#itemTitle').textContent = !isAdmin() ? 'Item' : state.editing ? 'Edit item' : 'Add item';
  $('#deleteBtn').classList.toggle('hidden', !state.editing);
  $('#locationList').innerHTML = [...state.locations].sort().map((l) => `<option value="${esc(l)}">`).join('');
  openDialog($('#itemDlg'));
}

// Fill the form from a lookup/search result without clobbering personal fields.
function applyCandidate(c) {
  for (const k of ['type', 'title', 'creator', 'year', 'format', 'publisher', 'cover_url']) {
    if (c[k] && form.elements[k]) form.elements[k].value = c[k];
  }
  form.work_id.value = c.work_id || ''; // a different result is a different work
  if (c.barcode && !form.barcode.value) form.barcode.value = c.barcode;
  if (c.notes && !form.notes.value) form.notes.value = c.notes;
  if (c.cover_url) {
    state.coverBlob = null;
    setCoverPreview(c.cover_url);
  }
  updateTypeFields();
  state.dupConfirmed = false;
  $('#saveBtn').textContent = 'Save';
  checkDuplicates();
}

async function findDuplicates() {
  const data = Object.fromEntries(new FormData(form));
  const qs = new URLSearchParams({ type: data.type, title: data.title, creator: data.creator, work_id: data.work_id, barcode: data.barcode });
  if (state.editing) qs.set('exclude', state.editing);
  const [check, similar] = await Promise.all([
    data.barcode ? api(`/api/items/check?code=${encodeURIComponent(data.barcode)}`).catch(() => ({ matches: [] })) : { matches: [] },
    data.title || data.work_id ? api(`/api/similar?${qs}`) : [],
  ]);
  return {
    exact: check.matches.filter((m) => m.id !== state.editing),
    similar,
  };
}

async function checkDuplicates() {
  const { exact, similar } = await findDuplicates();
  let html = '';
  if (exact.length) html += `<strong>You already own this exact barcode:</strong>${cardsHtml(exact)}`;
  if (similar.length) html += `<strong>⚠️ You own another edition / version:</strong>${cardsHtml(similar)}`;
  showFormWarning(html);
  return exact.length + similar.length;
}

form.type.addEventListener('change', updateTypeFields);
form.title.addEventListener('input', () => { state.dupConfirmed = false; $('#saveBtn').textContent = 'Save'; });
form.barcode.addEventListener('input', () => { state.dupConfirmed = false; $('#saveBtn').textContent = 'Save'; });
$('#formWarning').addEventListener('click', async (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) openForm(await api(`/api/items/${li.dataset.id}`));
});

$('#lookupBtn').addEventListener('click', async () => {
  const code = form.barcode.value.trim();
  if (!code) return toast('Enter a barcode or ISBN first');
  $('#formStatus').textContent = 'Looking up…';
  try {
    const res = await api(`/api/lookup?code=${encodeURIComponent(code)}`);
    if (res.item?.title) {
      applyCandidate(res.item);
      $('#formStatus').textContent = `Filled in from ${res.item.source}.`;
    } else {
      $('#formStatus').textContent = 'Nothing found for that code — try “Search online” with the title.';
      checkDuplicates();
    }
  } catch (e) {
    $('#formStatus').textContent = e.message;
  }
});

$('#searchOnlineBtn').addEventListener('click', async () => {
  const q = form.title.value.trim();
  if (!q) return toast('Enter (part of) the title first');
  const box = $('#onlineResults');
  box.innerHTML = '<p class="hint">Searching…</p>';
  try {
    const { results, errors } = await api(`/api/search-online?${new URLSearchParams({ q, type: form.type.value })}`);
    const providers = state.config?.providers || {};
    const missing =
      (form.type.value === 'movie' && !providers.movies?.length) ? 'Add a TMDB key under ⋯ → Settings to search movies.' :
      (form.type.value === 'game' && !providers.games?.length) ? 'Add a RAWG key under ⋯ → Settings to search games.' : '';
    if (!results.length) {
      box.innerHTML = `<p class="hint">No results. ${missing} ${errors.map(esc).join('; ')}</p>`;
      return;
    }
    box.innerHTML = results.map((c, i) => `<button type="button" data-i="${i}">${candidateHtml(c)}</button>`).join('');
    box.onclick = (e) => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      applyCandidate(results[b.dataset.i]);
      box.innerHTML = '';
    };
  } catch (e) {
    box.innerHTML = `<p class="hint">${esc(e.message)}</p>`;
  }
});

async function resizeImage(file, max = 900) {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
}

$('#coverInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  state.coverBlob = await resizeImage(file);
  setCoverPreview(URL.createObjectURL(state.coverBlob));
});
$('#coverClear').addEventListener('click', () => {
  state.coverBlob = null;
  form.cover_url.value = '';
  setCoverPreview('');
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const saveBtn = $('#saveBtn');
  saveBtn.disabled = true;
  try {
    if (!state.dupConfirmed && (await checkDuplicates())) {
      state.dupConfirmed = true;
      saveBtn.textContent = 'Save anyway';
      $('#formWarning').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    const data = Object.fromEntries(new FormData(form));
    if (state.coverBlob) data.cover_url = '';
    $('#formStatus').textContent = 'Saving…';
    let saved = state.editing
      ? await api(`/api/items/${state.editing}`, { method: 'PUT', body: data })
      : await api('/api/items', { method: 'POST', body: data });
    if (state.coverBlob) {
      saved = await api(`/api/items/${saved.id}/cover`, { method: 'POST', body: state.coverBlob, headers: { 'Content-Type': 'image/jpeg' } });
    }
    const wasNewFromScan = !state.editing && state.fromScan;
    $('#itemDlg').close();
    toast(`Saved “${saved.title}”`);
    await refresh();
    if (wasNewFromScan) openScanner(); // keep cataloguing a shelf without extra taps
  } catch (err) {
    $('#formStatus').textContent = err.message;
  } finally {
    saveBtn.disabled = false;
  }
});

$('#deleteBtn').addEventListener('click', async () => {
  if (!state.editing || !confirm(`Delete “${form.title.value}”?`)) return;
  await api(`/api/items/${state.editing}`, { method: 'DELETE' });
  $('#itemDlg').close();
  toast('Deleted');
  refresh();
});

$('#addBtn').addEventListener('click', () => {
  state.fromScan = false;
  openForm({ type: state.type || 'book' });
});

// ---------- Menu ----------

$('#menuBtn').addEventListener('click', () => openDialog($('#menuDlg')));
$('#importInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const isJson = /^\s*\[/.test(text);
    const res = await api('/api/import', isJson ? { method: 'POST', body: JSON.parse(text) } : { method: 'POST', body: text, headers: { 'Content-Type': 'text/csv' } });
    toast(`Imported ${res.imported} item(s)${res.skipped.length ? `, skipped ${res.skipped.length}` : ''}`, 5000);
    if (res.skipped.length) console.warn(res.skipped);
    $('#menuDlg').close();
    refresh();
  } catch (err) {
    toast(`Import failed: ${err.message}`, 5000);
  }
});

// ---------- Settings ----------

function renderProviders(p) {
  state.config = { ...state.config, providers: p };
  $('#providers').innerHTML = `<strong>Lookup sources:</strong> books: ${p.books.join(', ')}; music: ${p.music.join(', ')};
    other barcodes: ${p.barcode.join(', ')}; movie search: ${p.movies.join(', ') || 'off (add a TMDB key in Settings)'};
    game search: ${p.games.join(', ') || 'off (add a RAWG key in Settings)'}.`;
}

// Toasts sit behind open dialogs, so the settings page shows its messages inline.
function settingsMessage(html, warn = false) {
  const box = $('#settingsWarnings');
  box.innerHTML = html;
  box.classList.toggle('hidden', !html);
  box.classList.toggle('warn', warn);
}

function renderSettings(s) {
  renderProviders(s.providers);
  $('#settingsFields').innerHTML = s.fields
    .map((f) => {
      const placeholder = f.secret ? (f.set ? `saved ${f.hint} – leave empty to keep` : 'not set') : '';
      return `<div class="setting"><label>${esc(f.label)}
        <input name="${f.key}" type="${f.secret ? 'password' : 'text'}" autocomplete="off" ${f.fromEnv ? 'disabled' : ''}
          value="${f.secret ? '' : esc(f.value)}" placeholder="${esc(f.fromEnv ? `set in .env (${f.env}) ${f.hint}` : placeholder)}"></label>
        <p class="hint">${esc(f.help)}${f.fromEnv ? ` <br>Set in the <code>.env</code> file as ${esc(f.env)} – change it there.` : ''}</p>
        ${f.secret && f.set && !f.fromEnv ? `<button type="button" class="link" data-remove="${f.key}">Remove saved key</button>` : ''}
      </div>`;
    })
    .join('');
  renderAccess(s.access);
}

function accessMessage(html, warn = false) {
  const box = $('#accessMessage');
  box.innerHTML = html;
  box.classList.toggle('hidden', !html);
  box.classList.toggle('warn', warn);
}

function renderAccess(a) {
  state.access = a;
  const adminSet = a.adminPassword || a.breakGlass;
  $('#accessStatus').innerHTML = !adminSet
    ? '<strong>No admin password set</strong> – anyone on your network can view and change everything. ' +
      'Set one before making the app reachable from outside your home network; then you can also choose who may view it.'
    : (a.adminPassword ? 'An admin password is set.' : 'No admin password set in the app yet.') +
      (a.breakGlass
        ? ' The break-glass password from the <code>.env</code> file always works as admin password too, e.g. if you forget this one.'
        : ' Tip: also set BREAK_GLASS_PASSWORD in the <code>.env</code> file, so you can get back in if you forget this password.');
  $('#removePasswordBtn').classList.toggle('hidden', !a.adminPassword);
  $('#passwordForm').reset();
  const vf = $('#viewForm');
  vf.reset();
  $('#viewFields').disabled = !adminSet;
  vf.viewAccess.value = a.viewAccess;
  vf.readerPassword.placeholder = a.readerPassword ? 'saved – leave empty to keep' : '';
  updateViewFields();
}

// The viewer password field is disabled while hidden, so a leftover value can't block saving with an invisible validation error.
function updateViewFields() {
  const vf = $('#viewForm');
  const needed = vf.viewAccess.value === 'password';
  $('#readerPasswordField').classList.toggle('hidden', !needed);
  vf.readerPassword.disabled = !needed;
}
$('#viewForm').addEventListener('change', updateViewFields);

$('#settingsBtn').addEventListener('click', async () => {
  $('#menuDlg').close();
  settingsMessage('');
  accessMessage('');
  try {
    renderSettings(await api('/api/settings'));
    openDialog($('#settingsDlg'));
  } catch (e) {
    toast(e.message);
  }
});

async function saveSettings(changes) {
  try {
    const res = await api('/api/settings', { method: 'PUT', body: changes });
    renderSettings(res);
    settingsMessage(res.warnings.length ? res.warnings.map(esc).join('<br>') : 'Saved.', res.warnings.length > 0);
  } catch (e) {
    settingsMessage(esc(e.message), true);
  }
}

$('#settingsForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const changes = {};
  for (const input of e.target.querySelectorAll('#settingsFields input:not(:disabled)')) {
    // An empty secret field means "keep the saved key"; removing is a separate button.
    if (input.type === 'password' && !input.value.trim()) continue;
    changes[input.name] = input.value.trim();
  }
  saveSettings(changes);
});

$('#settingsFields').addEventListener('click', (e) => {
  const key = e.target.closest('[data-remove]')?.dataset.remove;
  if (key) saveSettings({ [key]: '' });
});

$('#passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { password, repeat } = e.target.elements;
  if (password.value !== repeat.value) return accessMessage("The two passwords don't match.", true);
  if (!password.value) return accessMessage('Enter a new password.', true);
  try {
    renderSettings(await api('/api/settings/password', { method: 'PUT', body: { password: password.value } }));
    accessMessage('Admin password set. You stay logged in on this device; elsewhere the admin has to log in again.');
    loadSession();
  } catch (err) {
    accessMessage(esc(err.message), true);
  }
});

$('#removePasswordBtn').addEventListener('click', async () => {
  const warning = state.access?.breakGlass
    ? 'Remove the admin password? Only the break-glass password from the .env file will then work as admin password.'
    : 'Remove the admin password? Anyone on your network could then view and change everything.';
  if (!confirm(warning)) return;
  try {
    renderSettings(await api('/api/settings/password', { method: 'PUT', body: { password: '' } }));
    accessMessage('Admin password removed.');
    loadSession();
  } catch (err) {
    accessMessage(esc(err.message), true);
  }
});

$('#viewForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { viewAccess, readerPassword } = e.target.elements;
  try {
    const body = { viewAccess: viewAccess.value, readerPassword: viewAccess.value === 'password' ? readerPassword.value : '' };
    renderSettings(await api('/api/settings/access', { method: 'PUT', body }));
    accessMessage('Saved.');
    loadSession();
  } catch (err) {
    accessMessage(esc(err.message), true);
  }
});

function restoreMessage(html, warn = false) {
  const box = $('#restoreMessage');
  box.innerHTML = html;
  box.classList.toggle('hidden', !html);
  box.classList.toggle('warn', warn);
}

$('#restoreInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (!confirm(`Restore “${file.name}”?\n\nThis replaces ALL items, covers, API keys and access settings (passwords) with the contents of the backup.`)) return;
  restoreMessage('Restoring…');
  try {
    const res = await api('/api/restore', { method: 'POST', body: file, headers: { 'Content-Type': 'application/zip' } });
    const when = res.createdAt ? new Date(res.createdAt).toLocaleString() : 'unknown date';
    restoreMessage(`Restored ${res.items} items and ${res.covers} covers from the backup of ${esc(when)}.
      ${res.passwordSet ? 'The passwords from the backup now apply.' : ''}
      Reloading…`);
    setTimeout(() => location.reload(), 3000);
  } catch (err) {
    restoreMessage(`Restore failed, nothing was changed: ${esc(err.message)}`, true);
  }
});
$('#settingsBtn').addEventListener('click', () => restoreMessage(''));

// ---------- Login ----------

async function loadSession() {
  state.session = await api('/api/session');
  const { role, loggedIn, adminPassword } = state.session;
  document.body.classList.toggle('reader', role !== 'admin');
  $('#sessionInfo').textContent = !adminPassword ? ''
    : role === 'admin' ? 'Logged in as admin.'
    : `${loggedIn ? 'Logged in as viewer' : 'Viewing without login'} – you can look, but not change anything.`;
  $('#loginBtn').classList.toggle('hidden', !adminPassword || role === 'admin');
  $('#logoutBtn').classList.toggle('hidden', !loggedIn);
  // Viewers see the item form as a read-only detail view.
  for (const el of form.elements) if (el !== $('#cancelBtn')) el.disabled = role !== 'admin';
  $('#cancelBtn').textContent = role === 'admin' ? 'Cancel' : 'Close';
}

function showLogin() {
  const required = !state.session?.role;
  for (const dlg of document.querySelectorAll('dialog[open]')) dlg.close();
  $('#loginForm').reset();
  $('#loginClose').classList.toggle('hidden', required);
  $('#loginHint').textContent = required ? 'Enter your password to open the collection.' : 'Enter the admin password to add and change items.';
  $('#loginError').textContent = '';
  openDialog($('#loginDlg'));
}

$('#loginDlg').addEventListener('cancel', (e) => {
  if (!state.session?.role) e.preventDefault(); // nothing to see without logging in
});
$('#loginBtn').addEventListener('click', showLogin);
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/login', { method: 'POST', body: { password: e.target.password.value } });
    location.reload();
  } catch (err) {
    $('#loginError').textContent = err.message;
  }
});
$('#logoutBtn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});

// ---------- Start ----------

loadSession()
  .then(() => {
    if (!state.session.role) return showLogin();
    api('/api/config').then((c) => {
      state.config = c;
      renderProviders(c.providers);
    });
    refresh();
  })
  .catch((e) => toast(e.message));
