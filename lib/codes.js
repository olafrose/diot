// Barcode / ISBN / ISSN helpers. Everything is normalised to EAN-13 where possible
// so that an ISBN-10 typed by hand matches the EAN-13 printed on the back cover.

export function ean13CheckDigit(d12) {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(d12[i]) * (i % 2 ? 3 : 1);
  return String((10 - (sum % 10)) % 10);
}

export function isValidEan13(code) {
  return /^\d{13}$/.test(code) && ean13CheckDigit(code.slice(0, 12)) === code[12];
}

export function isValidIsbn10(code) {
  if (!/^\d{9}[\dX]$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += (code[i] === 'X' ? 10 : Number(code[i])) * (10 - i);
  return sum % 11 === 0;
}

export function isbn10to13(isbn10) {
  const core = '978' + isbn10.slice(0, 9);
  return core + ean13CheckDigit(core);
}

// Returns a canonical code string, or '' if there is nothing usable.
export function normalizeCode(raw) {
  let c = String(raw ?? '').toUpperCase().replace(/[^0-9X]/g, '');
  if (c.length === 10 && isValidIsbn10(c)) return isbn10to13(c);
  c = c.replace(/X/g, '');
  if (c.length === 12) return '0' + c; // UPC-A -> EAN-13
  return c;
}

// 977 + 7 ISSN digits + 2 variant digits + check digit
export function issnFromEan(ean) {
  if (!/^977\d{10}$/.test(ean)) return null;
  const d = ean.slice(3, 10);
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += Number(d[i]) * (8 - i);
  const r = (11 - (sum % 11)) % 11;
  return `${d.slice(0, 4)}-${d.slice(4)}${r === 10 ? 'X' : r}`;
}

export function codeKind(code) {
  if (/^97[89]\d{10}$/.test(code)) return 'isbn';
  if (/^977\d{10}$/.test(code)) return 'issn';
  return 'ean';
}

// Lower-case, strip accents, so "Gödel" matches "godel" and "Straße" matches "strasse".
export function fold(s) {
  return String(s ?? '')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

// Title normalisation used to spot other editions of something you already own.
// "The Hobbit (Collector's Edition) [Blu-ray]" -> "hobbit"
const EDITION_WORDS =
  /\b(extended|special|collector'?s?|limited|deluxe|anniversary|definitive|complete|ultimate|premium|steelbook|remaster(ed)?|director'?s cut|game of the year|goty|uncut|unrated|edition|version|ausgabe|neuauflage|taschenbuch|gebundene)\b/g;

export function titleKey(title) {
  return fold(title)
    .replace(/[([{][^)\]}]*[)\]}]/g, ' ')
    .replace(/['’]/g, '')
    .replace(EDITION_WORDS, ' ')
    .replace(/^\s*(the|a|an|der|die|das|ein|eine|le|la|les)\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Main title only, i.e. without a subtitle after ":" — only trusted together with a matching creator.
export function mainTitleKey(title) {
  return titleKey(String(title ?? '').split(/\s*[:–—]\s*|\s+-\s+/)[0]);
}

// Surnames / significant words of the creator(s), for loose author comparison.
export function creatorWords(creator) {
  return new Set(
    fold(creator)
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !['and', 'und', 'the', 'von', 'van', 'der'].includes(w)),
  );
}
