/**
 * Muse leader bridge — minimal local service (Node native http, no deps).
 *
 * Purpose: let Muse (outside SEV's PC) dispatch goals into the local
 * AionUi team backend and read activity back, over the Tailscale private
 * network only. This bridge is NOT connected to anything until SEV runs it
 * on his Windows PC and a health test passes from the command center.
 *
 * Env:
 *   LEADER_BRIDGE_TOKEN  required, bearer token for every request
 *   PORT                 default 18787
 *   HOST                 default 127.0.0.1 (set to the Tailscale IP to expose
 *                        on the private network; never 0.0.0.0 on a public NIC)
 *   AIONUI_API_BASE      base URL of the local AionUi backend,
 *                        e.g. http://127.0.0.1:<port> (verify the real port
 *                        from the app before relying on forwarding)
 *
 * Endpoints (all require Authorization: Bearer <token>):
 *   GET  /health  -> { ok, aionuiConfigured }
 *   POST /goal    -> { team_id, content } forwarded to
 *                    POST {AIONUI_API_BASE}/api/teams/{team_id}/messages
 *                    with body { content }; upstream errors pass through.
 *   GET  /events  -> placeholder empty list until event subscription lands.
 */

'use strict';

const http = require('node:http');

const TOKEN = process.env.LEADER_BRIDGE_TOKEN || '';
const PORT = Number(process.env.PORT || 18787);
const HOST = process.env.HOST || '127.0.0.1';
const AIONUI_API_BASE = (process.env.AIONUI_API_BASE || '').replace(/\/+$/, '');

if (!TOKEN) {
  console.error('LEADER_BRIDGE_TOKEN is required. Refusing to start without auth.');
  process.exit(1);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function isAuthorized(req) {
  const header = req.headers.authorization || '';
  return header === `Bearer ${TOKEN}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleGoal(req, res) {
  let parsed;
  try {
    parsed = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
    return;
  }
  const teamId = typeof parsed.team_id === 'string' ? parsed.team_id.trim() : '';
  const content = typeof parsed.content === 'string' ? parsed.content.trim() : '';
  if (!teamId || !content) {
    sendJson(res, 400, { ok: false, error: 'team_id and content are required' });
    return;
  }
  if (!AIONUI_API_BASE) {
    sendJson(res, 503, {
      ok: false,
      error: 'AIONUI_API_BASE not configured; goal not forwarded',
    });
    return;
  }
  const url = `${AIONUI_API_BASE}/api/teams/${encodeURIComponent(teamId)}/messages`;
  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(15000),
    });
    const text = await upstream.text();
    let upstreamBody;
    try {
      upstreamBody = JSON.parse(text);
    } catch {
      upstreamBody = text;
    }
    sendJson(res, upstream.ok ? 200 : 502, {
      ok: upstream.ok,
      upstreamStatus: upstream.status,
      upstream: upstreamBody,
    });
  } catch (error) {
    sendJson(res, 502, {
      ok: false,
      error: `forward to AionUi backend failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (!isAuthorized(req)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { ok: true, aionuiConfigured: Boolean(AIONUI_API_BASE) });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/goal') {
    void handleGoal(req, res);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    sendJson(res, 200, {
      ok: true,
      events: [],
      note: 'event subscription not implemented yet; activity is visible in the command center feed',
    });
    return;
  }
  sendJson(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`leader-bridge listening on http://${HOST}:${PORT}`);
  console.log(`AionUi backend: ${AIONUI_API_BASE || '(not configured, /goal will return 503)'}`);
});
