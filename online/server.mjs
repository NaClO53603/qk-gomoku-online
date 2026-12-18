#!/usr/bin/env node
/*
 * QK五子棋 · 本地／普通 Node 主机联机服务器
 * --------------------------------------------------------------------------
 * 同一个端口同时提供：
 *   - 页面：GET /（单文件联机客户端）
 *   - 建房：POST /api/create { colorChoice }
 *   - 看房间：GET /api/room/:code
 *   - 加入：POST /api/join { code, token? }
 *   - 对局：WebSocket /ws?code=...&token=...
 * 全部游戏判定走 core.mjs，再调用与离线版相同的 src/engine.js。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  COLOR_CHOICES,
  E,
  MAX_CODE_ATTEMPTS,
  applyAction,
  createRoom,
  generateRoomCode,
  generateToken,
  isExpired,
  isValidRoomCode,
  joinRoom,
  normalizeRoomCode,
  publicPreview,
  publicSnapshot,
  seatForToken,
  secureUnit,
} from './core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(here, '..');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, { ...JSON_HEADERS, 'Content-Length': Buffer.byteLength(body) });
  response.end(body);
}

async function readJson(request, maxBytes = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('请求太大'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求格式不正确'), { status: 400 });
  }
}

function rawSend(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

/**
 * 启动服务器。port=0 时让系统分配空闲端口（测试用）。
 * @returns {Promise<{server:import('node:http').Server,wss:WebSocketServer,url:string,wsUrl:string,close:()=>Promise<void>}>}
 */
export function createOnlineServer(options = {}) {
  const publicDir = options.publicDir || path.join(here, 'public');
  // Netlify 等单文件部署可以把构建好的页面作为字符串一起打包，不依赖磁盘路径。
  const clientHtml = typeof options.clientHtml === 'string' ? Buffer.from(options.clientHtml, 'utf8') : null;
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 3000;
  const rooms = new Map();
  /** @type {Map<string, {black:Set<import('ws').WebSocket>, white:Set<import('ws').WebSocket>}>} */
  const socketsByRoom = new Map();

  function roomSockets(code) {
    let roomSocketsMap = socketsByRoom.get(code);
    if (!roomSocketsMap) {
      roomSocketsMap = { black: new Set(), white: new Set() };
      socketsByRoom.set(code, roomSocketsMap);
    }
    return roomSocketsMap;
  }

  function connectedState(code) {
    const sockets = roomSockets(code);
    return {
      black: Array.from(sockets.black).some((ws) => ws.readyState === WebSocket.OPEN),
      white: Array.from(sockets.white).some((ws) => ws.readyState === WebSocket.OPEN),
    };
  }

  function snapshotFor(room, you, event = null) {
    return publicSnapshot(room, { you, event, connected: connectedState(room.code) });
  }

  function broadcast(room, event = null) {
    const connected = connectedState(room.code);
    const sockets = roomSockets(room.code);
    for (const seat of ['black', 'white']) {
      const message = JSON.stringify(publicSnapshot(room, { you: seat, event, connected }));
      for (const ws of sockets[seat]) if (ws.readyState === WebSocket.OPEN) ws.send(message);
    }
  }

  function sweepExpired(now = Date.now()) {
    for (const [code, room] of rooms) {
      if (!isExpired(room, now)) continue;
      const sockets = roomSockets(code);
      for (const seat of ['black', 'white']) {
        for (const ws of sockets[seat]) {
          rawSend(ws, { type: 'expired', error: '这个房间已经过期了，请重新创建。' });
          ws.close(4410, 'expired');
        }
      }
      rooms.delete(code);
      socketsByRoom.delete(code);
    }
  }

  async function createNewRoom(colorChoice) {
    if (!COLOR_CHOICES.includes(colorChoice)) return { error: '请选择执黑、执白或随机。' };
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
      const code = generateRoomCode();
      if (rooms.has(code)) continue;
      const hostToken = generateToken();
      const room = createRoom({ code, hostToken, colorChoice });
      rooms.set(code, room);
      return { room, hostToken, seat: room.hostColor };
    }
    return { error: '房间号暂时用完了，请再点一次创建。', busy: true };
  }

  async function serveStatic(request, response, pathname) {
    if (pathname !== '/' && pathname !== '/index.html') {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('没有这个页面');
      return;
    }
    try {
      const html = clientHtml || await fs.readFile(path.join(publicDir, 'index.html'));
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      response.end(html);
    } catch {
      response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('联机页面还没有生成，请先运行 npm run build:online。');
    }
  }

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url || '/', 'http://localhost');
      const pathname = url.pathname;
      if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        await serveStatic(request, response, pathname);
        return;
      }
      if (request.method === 'GET' && (pathname === '/api/health' || pathname === '/healthz')) {
        sendJson(response, 200, { ok: true, service: 'qk-gomoku-online', rooms: rooms.size, time: Date.now() });
        return;
      }
      if (request.method === 'GET' && pathname.startsWith('/api/room/')) {
        sweepExpired();
        const code = normalizeRoomCode(decodeURIComponent(pathname.slice('/api/room/'.length)));
        const room = rooms.get(code);
        if (!isValidRoomCode(code) || !room) {
          sendJson(response, 404, { ok: false, code: 'ROOM_NOT_FOUND', error: '找不到这个房间，可能房间码有误或房间已过期。', preview: { exists: false } });
          return;
        }
        sendJson(response, 200, { ok: true, preview: publicPreview(room) });
        return;
      }
      if (request.method === 'POST' && pathname === '/api/create') {
        sweepExpired();
        const body = await readJson(request);
        const created = await createNewRoom(body.colorChoice);
        if (created.error) {
          sendJson(response, created.busy ? 503 : 400, { ok: false, error: created.error });
          return;
        }
        const { room, hostToken, seat } = created;
        sendJson(response, 201, {
          ok: true,
          code: room.code,
          token: hostToken,
          seat,
          randomAssigned: room.randomAssigned,
          snapshot: snapshotFor(room, seat, { kind: 'created' }),
        });
        return;
      }
      if (request.method === 'POST' && pathname === '/api/join') {
        sweepExpired();
        const body = await readJson(request);
        const code = normalizeRoomCode(body.code);
        if (!isValidRoomCode(code)) {
          sendJson(response, 400, { ok: false, code: 'BAD_CODE', error: '房间码应为 6 位字母或数字，请再检查一下。' });
          return;
        }
        const room = rooms.get(code);
        if (!room) {
          sendJson(response, 404, { ok: false, code: 'ROOM_NOT_FOUND', error: '找不到这个房间，可能房间码有误或房间已过期。' });
          return;
        }
        const incoming = typeof body.token === 'string' && body.token.length >= 16 ? body.token : null;
        const result = joinRoom(room, incoming);
        if (!result.ok) {
          sendJson(response, result.code === 'ROOM_FULL' ? 409 : 410, result);
          return;
        }
        if (result.roomChanged) broadcast(room, result.event);
        sendJson(response, 200, {
          ok: true,
          code: room.code,
          token: result.token,
          seat: result.seat,
          resumed: !result.joined,
          randomAssigned: room.randomAssigned,
          snapshot: snapshotFor(room, result.seat, result.joined ? result.event : null),
        });
        return;
      }
      sendJson(response, 404, { ok: false, error: '接口不存在' });
    } catch (error) {
      if (!response.headersSent) sendJson(response, error.status || 500, { ok: false, error: error.status ? error.message : '服务暂时开小差了，请稍后再试。' });
      else response.end();
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url || '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      sweepExpired();
      const code = normalizeRoomCode(url.searchParams.get('code'));
      const token = url.searchParams.get('token') || '';
      const room = rooms.get(code);
      const seat = seatForToken(room, token);
      if (!room || !seat) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request, { room, seat }));
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (ws, request, context) => {
    const { room, seat } = context;
    const sockets = roomSockets(room.code);
    sockets[seat].add(ws);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // 新连接先拿到一份只属于自己的完整快照；随后通知双方「谁在线」。
    rawSend(ws, snapshotFor(room, seat, null));
    broadcast(room, null);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        rawSend(ws, { type: 'error', code: 'BAD_MESSAGE', error: '消息格式不正确。' });
        return;
      }
      const allowed = new Set(['confirm-reveal', 'confirm-end', 'continue', 'rematch']);
      if (!message || !allowed.has(message.type)) {
        rawSend(ws, { type: 'error', code: 'UNKNOWN_ACTION', error: '不认识的操作。' });
        return;
      }
      const result = applyAction(room, seat, message, { rng: secureUnit });
      if (!result.ok) {
        rawSend(ws, { type: 'error', code: result.code, error: result.error, forType: message.type });
        rawSend(ws, snapshotFor(room, seat, null));
        return;
      }
      broadcast(room, result.event);
    });

    ws.on('close', () => {
      sockets[seat].delete(ws);
      broadcast(room, null);
    });
    ws.on('error', () => {});
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 30000);
  heartbeat.unref?.();

  const cleanup = setInterval(() => sweepExpired(), 10 * 60 * 1000);
  cleanup.unref?.();

  function dispose() {
    clearInterval(heartbeat);
    clearInterval(cleanup);
    for (const ws of wss.clients) {
      try { ws.close(1001, 'server closing'); } catch {}
    }
  }

  function broadcastRoom(code, event = null) {
    const room = rooms.get(code);
    if (room) broadcast(room, event);
  }

  // 已经建好 HTTP 和 WebSocket 处理，但**不调用 listen()**：
  // 本地 startOnlineServer 与 Netlify Server（平台负责监听）共用这一份实现。
  return { server, wss, rooms, broadcastRoom, dispose };
}

/**
 * 本地／普通 Node 主机：在指定端口启动。port=0 时由系统选空闲端口（测试用）。
 * @returns {Promise<{server:import('node:http').Server,wss:WebSocketServer,rooms:string extends never?never:Map<string, any>,url:string,wsUrl:string,close:()=>Promise<void>}>}
 */
export async function startOnlineServer(options = {}) {
  const runtime = createOnlineServer(options);
  const { server, wss, rooms } = runtime;
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 3000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const displayHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;

  async function close() {
    runtime.dispose();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    ...runtime,
    url: `http://${displayHost}:${actualPort}`,
    wsUrl: `ws://${displayHost}:${actualPort}/ws`,
    close,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const publicDir = process.env.QK_ONLINE_PUBLIC || path.join(projectDir, 'online', 'public');
  const started = await startOnlineServer({ port, host, publicDir });
  console.log(`QK五子棋联机版已启动：${started.url}`);
  console.log('按 Ctrl+C 结束。');
}
