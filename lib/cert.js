// Browsers only allow camera access on HTTPS (or localhost). For use from a phone on
// the home network we generate a long-lived self-signed certificate on first start.
// Set TLS_CERT / TLS_KEY to use a real certificate instead (e.g. from Tailscale or Caddy).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import selfsigned from 'selfsigned';

export async function ensureCert(dir) {
  if (process.env.TLS_CERT && process.env.TLS_KEY) {
    return { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) };
  }
  const certFile = path.join(dir, 'cert.pem');
  const keyFile = path.join(dir, 'key.pem');
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
  }

  const ips = Object.values(os.networkInterfaces()).flat().filter(Boolean).map((i) => i.address);
  const extraHosts = (process.env.TLS_HOSTNAMES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: os.hostname() },
    ...extraHosts.map((h) => (/^[\d.:]+$/.test(h) ? { type: 7, ip: h } : { type: 2, value: h })),
    ...ips.map((ip) => ({ type: 7, ip })),
  ];
  const notBeforeDate = new Date();
  const notAfterDate = new Date(notBeforeDate.getTime() + 3650 * 86400e3);
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'Media Collection' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  return { cert: pems.cert, key: pems.private };
}
