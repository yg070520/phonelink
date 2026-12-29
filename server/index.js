import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { loadConfig } from './config.js';
import { createStore } from './store.js';
import { createAuthManager } from './auth.js';
import { createHostManager } from './host-manager.js';
import { createMediaBridge } from './media-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(PROJECT_ROOT, 'dist');
const CLIENT_APK_CANDIDATES = [
  join(PROJECT_ROOT, 'client/app/build/outputs/apk/release/app-release.apk'),
  join(PROJECT_ROOT, 'client/app/build/outputs/apk/debug/app-debug.apk'),
];
const CLIENT_GRADLE_PATH = join(PROJECT_ROOT, 'client/app/build.gradle');
const SCREEN_KEY_NAMES = new Set([
  'backspace', 'enter', 'delete', 'tab', 'escape',
  'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end',
]);

function readClientVersionName() {
  try {
    if (!existsSync(CLIENT_GRADLE_PATH)) return '';
    const text = readFileSync(CLIENT_GRADLE_PATH, 'utf8');
    const m = text.match(/versionName\s+['"]([^'"]+)['"]/);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function resolveClientApk() {
  for (const filePath of CLIENT_APK_CANDIDATES) {
    if (existsSync(filePath)) {
      const st = statSync(filePath);
      if (st.isFile()) {
        const version = readClientVersionName();
        const safeVer = version.replace(/[^a-zA-Z0-9._-]/g, '');
        const filename = safeVer ? `phonelink-client-v${safeVer}.apk` : 'phonelink-client.apk';
        return { filePath, size: st.size, mtimeMs: st.mtimeMs, version, filename };
      }
    }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须为 JSON 对象');
  return parsed;
}

export function createApp(config, { enableWebRtc = true, sessionTtlMs } = {}) {
  const clients = new Set();
  const store = createStore(config.telephony.stateDbPath);
  const auth = createAuthManager(config, store, { sessionTtlMs });

  function broadcast(payload) {
    const text = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.authenticated && ws.readyState === 1 && ws.bufferedAmount < 1048576) {
        ws.send(text);
      }
    }
  }

  const hostManager = createHostManager(config, { broadcast, store, enableWebRtc });
  const mediaBridge = createMediaBridge(config, hostManager, broadcast);

  function serveStatic(req, res, pathname) {
    if (!existsSync(DIST_DIR)) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Web UI not built yet. Run npm run build.');
      return;
    }
    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    const candidate = resolve(DIST_DIR, '.' + cleanPath);
    let filePath = null;
    if (candidate.startsWith(DIST_DIR) && existsSync(candidate) && statSync(candidate).isFile()) {
      filePath = candidate;
    } else if (!pathname.startsWith('/api/') && !pathname.startsWith('/ws/')) {
      const indexHtml = join(DIST_DIR, 'index.html');
      if (existsSync(indexHtml)) filePath = indexHtml;
    }
    if (!filePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = extname(filePath);
    const cacheControl = ext === '.html' || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=31536000, immutable';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cacheControl,
    });
    res.end(readFileSync(filePath));
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        const list = hostManager.listHosts();
        sendJson(res, 200, {
          ok: true,
          hostsOnline: list.filter(h => h.connected).length,
          hostsTotal: list.length,
        });
        return;
      }

      // Public auth endpoints
      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const session = auth.getSessionFromRequest(req);
        sendJson(res, 200, {
          ok: true,
          authenticated: Boolean(session),
          configured: auth.isConfigured(),
          username: session?.username ?? null,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const result = auth.login(req, {
          username: body.username,
          password: body.password,
          persistent: body.persistent === true,
        });
        if (!result.ok) {
          const headers = result.retryAfter ? { 'Retry-After': String(result.retryAfter) } : {};
          sendJson(res, result.status, { ok: false, error: result.error }, headers);
          return;
        }
        const payload = { ok: true, username: result.username };
        if (result.token) {
          payload.token = result.token;
          payload.expiresAt = result.expiresAt;
        }
        sendJson(res, 200, payload, { 'Set-Cookie': result.cookie });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const { sessionId, cookie: clearCookie } = auth.logout(req);
        if (sessionId) {
          for (const ws of clients) {
            if (ws.sessionId === sessionId) ws.close(4003, 'Logged out');
          }
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
        return;
      }

      if (pathname.startsWith('/api/')) {
        const authz = auth.authorizeRequest(req);
        if (!authz.ok) {
          sendJson(res, 401, { ok: false, error: '未登录或会话已过期' });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/hosts') {
          const list = hostManager.listHosts().map(h => ({ ...h, media: mediaBridge.stateFor(h.id) }));
          sendJson(res, 200, { ok: true, hosts: list });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/config/ice') {
          sendJson(res, 200, { ok: true, iceServers: config.telephony.iceServers });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/client/apk/info') {
          const apk = resolveClientApk();
          sendJson(res, 200, {
            ok: true,
            available: Boolean(apk),
            version: apk?.version ?? '',
            filename: apk?.filename ?? 'phonelink-client.apk',
            size: apk?.size ?? 0,
            updatedAt: apk ? Math.floor(apk.mtimeMs) : null,
          });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/client/apk') {
          const apk = resolveClientApk();
          if (!apk) {
            sendJson(res, 404, { ok: false, error: '客户端 APK 尚未构建，请在服务端运行 ./scripts/build-client.sh' });
            return;
          }
          const buf = readFileSync(apk.filePath);
          res.writeHead(200, {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Length': String(buf.length),
            'Content-Disposition': `attachment; filename="${apk.filename}"`,
            'Cache-Control': 'no-store',
          });
          res.end(buf);
          return;
        }

        const hostMatch = pathname.match(/^\/api\/hosts\/([a-z0-9][a-z0-9_-]{0,31})\/(.+)$/);
        if (!hostMatch) {
          sendJson(res, 404, { ok: false, error: '接口不存在' });
          return;
        }
        const [, hostId, subPath] = hostMatch;

        if (req.method === 'GET' && subPath === 'status') {
          const host = hostManager.getHostState(hostId);
          sendJson(res, 200, { ok: true, host: { ...host, media: mediaBridge.stateFor(hostId) } });
          return;
        }

        if (req.method === 'GET' && subPath === 'profiles') {
          const profiles = hostManager.listProfiles(hostId);
          sendJson(res, 200, { ok: true, profiles });
          return;
        }

        const profileSwitchMatch = subPath.match(/^profiles\/([^/]+)\/switch$/);
        if (req.method === 'POST' && profileSwitchMatch) {
          const profileId = decodeURIComponent(profileSwitchMatch[1]);
          const body = await readJsonBody(req);
          const result = await hostManager.switchProfile(hostId, profileId, {
            confirm: body.confirm === true,
            timeoutMs: body.timeoutMs,
            registrationWaitMs: body.registrationWaitMs,
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        const profileMatch = subPath.match(/^profiles\/([^/]+)$/);
        if (req.method === 'PUT' && profileMatch) {
          const profileId = decodeURIComponent(profileMatch[1]);
          const body = await readJsonBody(req);
          const profile = hostManager.upsertProfile(hostId, profileId, body);
          sendJson(res, 200, { ok: true, profile });
          return;
        }

        if (req.method === 'DELETE' && profileMatch) {
          const profileId = decodeURIComponent(profileMatch[1]);
          const deleted = hostManager.deleteProfile(hostId, profileId);
          sendJson(res, 200, { ok: true, deleted });
          return;
        }

        const smsItemMatch = subPath.match(/^sms\/(\d+)$/);
        if (req.method === 'GET' && smsItemMatch) {
          const message = hostManager.getSms(hostId, Number(smsItemMatch[1]));
          if (!message) {
            sendJson(res, 404, { ok: false, error: '短信不存在' });
            return;
          }
          sendJson(res, 200, { ok: true, message });
          return;
        }

        if (req.method === 'GET' && subPath === 'sms') {
          const limit = Number(url.searchParams.get('limit') || 30);
          const beforeId = Number(url.searchParams.get('beforeId') || 0);
          const number = (url.searchParams.get('number') || '').trim();
          const q = (url.searchParams.get('q') || '').trim();
          const localProfileId = (url.searchParams.get('localProfileId') || '').trim();
          const localNumber = (url.searchParams.get('localNumber') || '').trim();
          const sync = url.searchParams.get('sync') === '1';
          if (sync) {
            const args = { limit: Math.max(1, Math.min(100, limit || 30)) };
            if (beforeId > 0) args.beforeId = beforeId;
            await hostManager.request(hostId, { id: randomUUID(), op: 'history', args });
          }
          const data = hostManager.listSms(hostId, { limit, beforeId, number, q, localProfileId, localNumber });
          sendJson(res, 200, { ok: true, ...data });
          return;
        }

        if (req.method === 'POST' && subPath === 'sms') {
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' && body.id ? body.id : randomUUID();
          const args = { number: body.number, body: body.body };
          if (body.profileId !== undefined && body.profileId !== null && body.profileId !== '') {
            args.profileId = String(body.profileId);
          }
          if (body.subscriptionId !== undefined && body.subscriptionId !== null && body.subscriptionId !== '') {
            args.subscriptionId = Number(body.subscriptionId);
          }
          const data = await hostManager.request(hostId, { id, op: 'send', args });
          sendJson(res, 200, { ok: true, id, data });
          return;
        }

        if (req.method === 'GET' && subPath === 'calls') {
          const limit = Number(url.searchParams.get('limit') || 30);
          const beforeId = Number(url.searchParams.get('beforeId') || 0);
          const localProfileId = (url.searchParams.get('localProfileId') || '').trim();
          const localNumber = (url.searchParams.get('localNumber') || '').trim();
          const data = hostManager.listCalls(hostId, { limit, beforeId, localProfileId, localNumber });
          sendJson(res, 200, { ok: true, ...data });
          return;
        }

        if (req.method === 'POST' && subPath === 'call/dial') {
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' && body.id ? body.id : randomUUID();
          const args = { number: body.number };
          if (body.profileId !== undefined && body.profileId !== null && body.profileId !== '') {
            args.profileId = String(body.profileId);
          }
          if (body.subscriptionId !== undefined && body.subscriptionId !== null && body.subscriptionId !== '') {
            args.subscriptionId = Number(body.subscriptionId);
          }
          const data = await hostManager.request(hostId, { id, op: 'dial', args });
          sendJson(res, 200, { ok: true, id, data });
          return;
        }

        if (req.method === 'POST' && subPath === 'call/answer') {
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' && body.id ? body.id : randomUUID();
          const data = await hostManager.request(hostId, { id, op: 'answer', args: {} });
          sendJson(res, 200, { ok: true, id, data });
          return;
        }

        if (req.method === 'POST' && subPath === 'call/hangup') {
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' && body.id ? body.id : randomUUID();
          const data = await hostManager.request(hostId, { id, op: 'hangup', args: {} });
          sendJson(res, 200, { ok: true, id, data });
          return;
        }

        sendJson(res, 404, { ok: false, error: '接口不存在' });
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        serveStatic(req, res, pathname);
        return;
      }
      res.writeHead(405);
      res.end();
    } catch (error) {
      const status = error.message.startsWith('未知线路') ? 404 : 400;
      sendJson(res, status, { ok: false, error: error.message });
    }
  });

  const hostWss = new WebSocketServer({ noServer: true, maxPayload: 1048576, perMessageDeflate: false });
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: 1048576, perMessageDeflate: false });

  hostWss.on('connection', ws => {
    hostManager.attachHost(ws);
  });

  function sendClientReady(ws) {
    // 打开主力机页面时按需刷新一次主机状态，平时由托管端事件推送，无需高频轮询。
    hostManager.refreshAll();
    ws.send(
      JSON.stringify({
        t: 'ready',
        hosts: hostManager.listHosts(),
        media: mediaBridge.allStates(),
        iceServers: config.telephony.iceServers,
      })
    );
  }

  clientWss.on('connection', (ws, req) => {
    const cookieSession = auth.getSessionFromRequest(req);
    ws.authenticated = Boolean(cookieSession);
    ws.sessionId = cookieSession?.id ?? null;
    ws.alive = true;
    clients.add(ws);

    const authTimeout = ws.authenticated
      ? null
      : setTimeout(() => {
          if (!ws.authenticated) ws.close(4003, 'Auth timeout');
        }, 5000);

    const heartbeat = setInterval(() => {
      if (!ws.alive) {
        ws.terminate();
        return;
      }
      if (ws.sessionId && !store.getSession(ws.sessionId)) {
        ws.close(4003, 'Session expired');
        return;
      }
      ws.alive = false;
      ws.ping();
    }, 25000);
    ws.on('pong', () => {
      ws.alive = true;
    });

    if (ws.authenticated) {
      sendClientReady(ws);
    }

    ws.on('close', () => {
      clearTimeout(authTimeout);
      clearInterval(heartbeat);
      clients.delete(ws);
      mediaBridge.stopForClient(ws);
    });

    ws.on('message', async (raw, binary) => {
      if (binary) {
        ws.close(1003, 'Binary frames not supported');
        return;
      }
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('消息格式无效');

        if (!ws.authenticated) {
          const verified = msg.t === 'auth' ? auth.verifyClientToken(msg.token) : null;
          if (!verified) {
            ws.send(JSON.stringify({ t: 'auth_error', error: '未授权' }));
            ws.close(4003, 'Unauthorized');
            return;
          }
          ws.authenticated = true;
          ws.sessionId = verified.sessionId;
          clearTimeout(authTimeout);
          sendClientReady(ws);
          return;
        }

        if (ws.sessionId && !store.getSession(ws.sessionId)) {
          ws.close(4003, 'Session expired');
          return;
        }

        if (msg.t === 'request') {
          const hostId = msg.hostId;
          try {
            if (msg.op === 'dial' || msg.op === 'answer') {
              mediaBridge.beforeCall(hostId, ws);
            }
            const data = await hostManager.request(hostId, msg, true);
            ws.send(JSON.stringify({ t: 'result', id: msg.id, hostId, ok: true, data }));
          } catch (error) {
            ws.send(JSON.stringify({ t: 'result', id: msg.id ?? '', hostId: hostId ?? '', ok: false, error: error.message }));
          }
          return;
        }

        if (msg.t === 'media') {
          const hostId = msg.hostId;
          try {
            if (msg.op === 'start') {
              const sdp = await mediaBridge.start(hostId, ws, msg.sdp);
              ws.send(JSON.stringify({ t: 'media', hostId, event: 'answer', sdp }));
            } else if (msg.op === 'candidate') {
              await mediaBridge.candidate(hostId, ws, msg.candidate);
            } else if (msg.op === 'diagnostics') {
              mediaBridge.capture(hostId, ws, msg.capture);
            } else if (msg.op === 'stop') {
              mediaBridge.stop(hostId, ws, '用户结束语音连接');
            } else {
              throw new Error('未知媒体操作');
            }
          } catch (error) {
            ws.send(JSON.stringify({ t: 'media', hostId: hostId ?? '', event: 'error', message: error.message }));
          }
          return;
        }

        if (msg.t === 'screen') {
          const hostId = msg.hostId;
          try {
            if (!['offer', 'candidate', 'stop', 'tap', 'swipe', 'back', 'text', 'key'].includes(msg.op)) throw new Error('未知屏幕投屏操作');
            if (msg.op === 'offer') {
              if (typeof msg.sdp !== 'string' || msg.sdp.length > 65536 || !msg.sdp.startsWith('v=0')) {
                throw new Error('无效屏幕 SDP');
              }
            }
            if (msg.op === 'candidate') {
              if (!msg.candidate || typeof msg.candidate !== 'object' || Array.isArray(msg.candidate)) {
                throw new Error('无效屏幕 ICE candidate');
              }
            }
            if (msg.op === 'tap') {
              if (
                typeof msg.x !== 'number' || !Number.isFinite(msg.x) || msg.x < 0 || msg.x > 1 ||
                typeof msg.y !== 'number' || !Number.isFinite(msg.y) || msg.y < 0 || msg.y > 1
              ) {
                throw new Error('无效屏幕点击坐标');
              }
            }
            if (msg.op === 'swipe') {
              for (const key of ['x1', 'y1', 'x2', 'y2']) {
                if (
                  typeof msg[key] !== 'number' || !Number.isFinite(msg[key]) ||
                  msg[key] < 0 || msg[key] > 1
                ) {
                  throw new Error('无效屏幕滑动坐标');
                }
              }
              if (
                typeof msg.durationMs !== 'number' || !Number.isFinite(msg.durationMs) ||
                msg.durationMs < 50 || msg.durationMs > 2000
              ) {
                throw new Error('无效滑动时长');
              }
            }
            if (msg.op === 'text') {
              if (typeof msg.text !== 'string' || msg.text.length === 0 || msg.text.length > 2000) {
                throw new Error('无效文本内容');
              }
            }
            if (msg.op === 'key') {
              if (typeof msg.key !== 'string' || !SCREEN_KEY_NAMES.has(msg.key)) {
                throw new Error('无效按键');
              }
            }
            hostManager.sendScreen(hostId, {
              action: msg.op,
              ...(msg.op === 'offer' ? { sdp: msg.sdp, iceServers: config.telephony.iceServers } : {}),
              ...(msg.op === 'candidate' ? { candidate: msg.candidate } : {}),
              ...(msg.op === 'tap' ? { x: msg.x, y: msg.y } : {}),
              ...(msg.op === 'swipe' ? { x1: msg.x1, y1: msg.y1, x2: msg.x2, y2: msg.y2, durationMs: msg.durationMs } : {}),
              ...(msg.op === 'text' ? { text: msg.text } : {}),
              ...(msg.op === 'key' ? { key: msg.key } : {}),
            });
          } catch (error) {
            ws.send(JSON.stringify({ t: 'screen', hostId: hostId ?? '', event: 'error', message: error.message }));
          }
          return;
        }
      } catch (error) {
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', message: error.message }));
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/ws/host') {
      hostWss.handleUpgrade(req, socket, head, ws => hostWss.emit('connection', ws, req));
    } else if (url.pathname === '/ws/client') {
      clientWss.handleUpgrade(req, socket, head, ws => clientWss.emit('connection', ws, req));
    } else {
      socket.destroy();
    }
  });

  return {
    server,
    hostManager,
    mediaBridge,
    start() {
      hostManager.start();
      return new Promise(resolveListen => {
        server.listen(config.server.port, config.server.host, () => {
          console.info(`[phonelink] listening on http://${config.server.host}:${config.server.port}`);
          resolveListen();
        });
      });
    },
    async close() {
      mediaBridge.close();
      for (const ws of clients) {
        try { ws.close(1012, 'Server stopping'); } catch {}
        ws.terminate();
      }
      for (const ws of hostWss.clients) ws.terminate();
      for (const ws of clientWss.clients) ws.terminate();
      hostWss.close();
      clientWss.close();
      await hostManager.close();
      store.close();
      const closed = new Promise(r => server.close(() => r()));
      server.closeAllConnections();
      await closed;
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const configPath = process.env.PHONELINK_CONFIG || 'config.yaml';
  const config = loadConfig(configPath, PROJECT_ROOT);
  const app = createApp(config);
  await app.start();
  let shuttingDown = false;
  const shutdown = async signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[phonelink] received ${signal}, shutting down...`);
    const forceExit = setTimeout(() => process.exit(0), 5000);
    forceExit.unref();
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
