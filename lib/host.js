import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { isTailnetIP } from './sharing.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.ico': 'image/x-icon', '.json': 'application/json', '.map': 'application/json' };

export function serveFile(res, abs, extraHeaders = {}) {
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': 'no-store', ...extraHeaders });
    fs.createReadStream(abs).on('error', () => res.destroy()).pipe(res);
  });
}

// A single port serves the explicitly selected projects. Never use a client-supplied project path.
export function host({ address, projects, publicDir, remote }) {
  const local = address === '127.0.0.1';
  let port;
  function parse(req) {
    const name = req.headers.host;
    if (name !== `${address}:${port}` && !(local && name === `localhost:${port}`)) return;
    if (!local && !isTailnetIP(req.socket.remoteAddress)) return;
    if (!req.url.startsWith('/') || req.url.startsWith('//')) return;
    try { return new URL(req.url, 'http://' + name); } catch {}
  }
  function authorize(url) {
    const key = url.searchParams.get('t');
    if (!key) return {};
    for (const project of projects) {
      const role = project.roleOf(key);
      if (role) return { project, role };
    }
    return {};
  }
  const server = http.createServer((req, res) => {
    const url = parse(req);
    if (!url || req.method !== 'GET') { res.writeHead(403); return res.end('forbidden'); }
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/' || url.pathname === '/index.html') return serveFile(res, path.join(publicDir, 'index.html'));
    if (/^\/assets\/[a-z0-9._\/-]+$/i.test(url.pathname)) {
      return serveFile(res, path.join(publicDir, url.pathname), { 'Cache-Control': 'no-cache' });
    }
    const { project, role } = authorize(url);
    if (!project) { res.writeHead(401); return res.end('unauthorized'); }
    project.serve(url, role, res);
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: (remote ? 8 : 64) * 1024 * 1024 });
  // Drop half-open sockets when a laptop sleeps or switches networks.
  const heartbeat = remote && setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.awaitingPong) ws.terminate();
      else { ws.awaitingPong = true; ws.ping(); }
    }
  }, 30000).unref();
  server.on('upgrade', (req, socket, head) => {
    const url = parse(req);
    if (url?.pathname !== '/ws' || req.headers.origin !== url.origin) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
    const { project, role } = authorize(url);
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      if (!project) return ws.close(4003, 'Invalid or revoked link');
      ws.on('pong', () => { ws.awaitingPong = false; });
      ws.role = role;
      if (role !== 'owner') ws.linkKey = url.searchParams.get('t');
      project.connect(ws);
    });
  });
  return {
    listen(requestedPort) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedPort, address, () => {
          port = server.address().port;
          resolve(`http://${address}:${port}/`);
        });
      });
    },
    close() { clearInterval(heartbeat); server.close(); },
  };
}
