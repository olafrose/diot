// Two roles: the admin may change everything, viewers may only look (search, scan, export).
// - Without an admin password (neither in the app nor BREAK_GLASS_PASSWORD) everyone is admin.
// - Otherwise the admin logs in with the admin password, and the view access setting decides
//   whether viewing is for the admin only, needs the viewer password, or is open to everyone.
// A login is remembered in a signed cookie. A new password logs out everyone with that role.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PASSWORD_KEY, READER_PASSWORD_KEY, checkPassword, getViewAccess, hasPassword, passwordHash } from './settings.js';

const COOKIE = 'diot_session';
const MAX_AGE = 180 * 24 * 3600; // seconds
let secret = '';
let breakGlass = '';

export function initAuth(dataDir, breakGlassPassword) {
  const file = path.join(dataDir, 'session-secret');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  secret = fs.readFileSync(file, 'utf8').trim();
  breakGlass = breakGlassPassword || '';
}

export const adminPasswordSet = () => Boolean(breakGlass) || hasPassword(PASSWORD_KEY);

function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Which role a password unlocks, or null.
export function roleForPassword(password) {
  if ((breakGlass && sameSecret(password, breakGlass)) || checkPassword(PASSWORD_KEY, password)) return 'admin';
  if (getViewAccess() === 'password' && checkPassword(READER_PASSWORD_KEY, password)) return 'reader';
  return null;
}

// The signing key of a role depends on that role's password, so changing it ends old logins.
function sign(role, expires) {
  const material = role === 'admin' ? `admin:${passwordHash(PASSWORD_KEY)}:${breakGlass}` : `reader:${passwordHash(READER_PASSWORD_KEY)}`;
  const key = crypto.createHmac('sha256', secret).update(material).digest();
  return crypto.createHmac('sha256', key).update(`${role}.${expires}`).digest('base64url');
}

function sessionRole(req) {
  const cookie = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  const [role, expires, mac = ''] = (cookie?.slice(COOKIE.length + 1) || '').split('.');
  if (!['admin', 'reader'].includes(role) || !(Number(expires) > Date.now() / 1000)) return null;
  const expected = sign(role, expires);
  return mac.length === expected.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected)) ? role : null;
}

export const hasSession = (req) => Boolean(sessionRole(req));

// 'admin', 'reader', or null when the request has to log in first.
export function roleOf(req) {
  if (!adminPasswordSet()) return 'admin';
  const viewAccess = getViewAccess();
  const role = sessionRole(req);
  if (role === 'admin' || (role === 'reader' && viewAccess === 'password')) return role;
  return viewAccess === 'open' ? 'reader' : null;
}

// Not marked Secure on purpose: the app is served on both HTTP and HTTPS, and a Secure cookie
// from the HTTPS port would block logging in on the HTTP port.
export function setSessionCookie(res, role) {
  const expires = Math.floor(Date.now() / 1000) + MAX_AGE;
  res.cookie(COOKIE, `${role}.${expires}.${sign(role, expires)}`, { httpOnly: true, sameSite: 'lax', maxAge: MAX_AGE * 1000, path: '/' });
}

export const clearSessionCookie = (res) => res.clearCookie(COOKIE, { path: '/' });
