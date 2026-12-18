/*
 * QK五子棋 · 联机房间核心（不依赖 Node 或 Cloudflare）
 * --------------------------------------------------------------------------
 * 服务器是唯一权威：客户端只能提交「意图」，落子、揭露、继续、再来一局都由这里
 * 用与离线版相同的规则引擎验证并推进。这里不包含任何网络代码，方便：
 *   - Node 本地服务器调用
 *   - Cloudflare Durable Object 调用
 *   - 单元测试直接用固定随机数运行
 */
import '../src/engine.js';

const E = globalThis.QKEngine;
if (!E) throw new Error('QKEngine 未加载');

export { E };

export const ROOM_CODE_LENGTH = 6;
// 去掉容易看错的 0/O、1/I。
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const COLOR_CHOICES = Object.freeze(['black', 'white', 'random']);
export const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 8;

export function otherColor(color) {
  return color === 'black' ? 'white' : 'black';
}

/** 32 位无符号随机数 → [0,1)。Node 与 Workers 都有 globalThis.crypto.getRandomValues。 */
export function secureUnit() {
  const buffer = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buffer);
  return buffer[0] / 4294967296;
}

/** 用拒绝采样避免取模偏差，返回 [0, maxExclusive) 的均匀整数。 */
export function randomInt(maxExclusive, unit = secureUnit) {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 1) throw new RangeError('maxExclusive 必须大于 1');
  const limit = Math.floor(4294967296 / maxExclusive) * maxExclusive;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const value = Math.floor(Number(unit()) * 4294967296);
    if (value >= 0 && value < limit) return value % maxExclusive;
  }
  return Math.floor(Number(unit()) * maxExclusive) % maxExclusive;
}

export function normalizeRoomCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, ROOM_CODE_LENGTH);
}

export function isValidRoomCode(code) {
  if (typeof code !== 'string' || code.length !== ROOM_CODE_LENGTH) return false;
  for (const ch of code) if (!CODE_ALPHABET.includes(ch)) return false;
  return true;
}

export function generateRoomCode(unit = secureUnit) {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length, unit)];
  return code;
}

export function generateToken() {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 创建房间，但还没有开始对局（要等第二个人加入）。 */
export function createRoom({ code, hostToken, colorChoice, now = Date.now(), unit = secureUnit }) {
  if (!isValidRoomCode(code)) throw new Error('房间码无效');
  if (!hostToken || typeof hostToken !== 'string') throw new Error('缺少房主凭证');
  if (!COLOR_CHOICES.includes(colorChoice)) throw new Error('选色无效');

  const randomAssigned = colorChoice === 'random';
  const hostColor = randomAssigned ? (Number(unit()) < 0.5 ? 'black' : 'white') : colorChoice;
  const room = {
    version: 1,
    code,
    createdAt: now,
    updatedAt: now,
    colorChoice,
    randomAssigned,
    hostColor,
    seats: {
      black: hostColor === 'black' ? { token: hostToken, joinedAt: now } : null,
      white: hostColor === 'white' ? { token: hostToken, joinedAt: now } : null,
    },
    game: null,
    rematch: { black: false, white: false },
    revision: 0,
    lastEvent: null,
  };
  return room;
}

export function isFull(room) {
  return Boolean(room && room.seats.black && room.seats.white);
}

export function isExpired(room, now = Date.now()) {
  return Boolean(room) && now - room.updatedAt > ROOM_TTL_MS;
}

/** 只返回加入前允许看到的信息，不含任何凭证。 */
export function publicPreview(room) {
  if (!room) return { exists: false };
  const emptySeat = !room.seats.black ? 'black' : !room.seats.white ? 'white' : null;
  return {
    exists: true,
    code: room.code,
    full: isFull(room),
    colorChoice: room.colorChoice,
    randomAssigned: room.randomAssigned,
    joinerColor: emptySeat,
    started: Boolean(room.game),
    phase: room.game ? room.game.phase : 'waiting',
  };
}

/**
 * 加入房间或恢复座位。
 * - token 已在某个座位上：恢复原座位。
 * - 新加入：坐进空位；两人到齐后创建第一局。
 * 返回 { ok, seat, token, joined, roomChanged, event } 或 { ok:false, code, error }。
 */
export function joinRoom(room, incomingToken, token = generateToken(), now = Date.now()) {
  if (!room) return { ok: false, code: 'ROOM_NOT_FOUND', error: '找不到这个房间，可能房间码有误或房间已过期。' };
  if (isExpired(room, now)) return { ok: false, code: 'ROOM_EXPIRED', error: '这个房间已经过期了，请让朋友重新创建。' };

  for (const seat of ['black', 'white']) {
    if (room.seats[seat] && room.seats[seat].token === incomingToken) {
      return { ok: true, seat, token: incomingToken, joined: false, roomChanged: false, event: null };
    }
  }

  const emptySeat = !room.seats.black ? 'black' : !room.seats.white ? 'white' : null;
  if (!emptySeat) return { ok: false, code: 'ROOM_FULL', error: '房间已满，这个房间只能两个人玩。' };

  room.seats[emptySeat] = { token, joinedAt: now };
  room.updatedAt = now;
  room.lastEvent = { kind: 'joined', seat: emptySeat };
  let event = 'joined';
  if (isFull(room)) {
    room.game = E.createGame();
    room.rematch = { black: false, white: false };
    room.lastEvent = { kind: 'start' };
    event = 'start';
  }
  room.revision += 1;
  return { ok: true, seat: emptySeat, token, joined: true, roomChanged: true, event };
}

export function seatForToken(room, token) {
  if (!room || typeof token !== 'string' || token.length < 16) return null;
  for (const seat of ['black', 'white']) {
    if (room.seats[seat] && room.seats[seat].token === token) return seat;
  }
  return null;
}

function failure(code, error) {
  return { ok: false, code, error };
}

/**
 * 提交一个权威行动。seat 由服务器根据连接凭证给出，绝不信任客户端自报。
 * 成功后会推进 room.game，更新修订号与 lastEvent，并返回给双方广播的结果事件。
 */
export function applyAction(room, seat, message, options = {}) {
  if (!room || !room.game) return failure('NOT_STARTED', '对局还没有开始。');
  if (seat !== 'black' && seat !== 'white') return failure('NOT_A_PLAYER', '你不在这个房间里。');
  const now = options.now ?? Date.now();
  const rng = options.rng || secureUnit;
  if (isExpired(room, now)) return failure('ROOM_EXPIRED', '这个房间已经过期了，请让朋友重新创建。');
  if (!message || typeof message !== 'object') return failure('BAD_MESSAGE', '消息格式不正确。');

  const state = room.game;
  const type = message.type;
  let event = null;

  if (type === 'confirm-reveal' || type === 'confirm-end') {
    if (seat !== state.current || state.phase !== 'placing') {
      return failure('NOT_YOUR_TURN', state.phase === 'placing' ? '还没轮到你落子。' : '现在不能落子。');
    }
    const index = Number(message.index);
    if (!Number.isInteger(index) || index < 0 || index >= E.CELLS) return failure('BAD_INDEX', '落点无效。');
    if (state.board[index]) return failure('ILLEGAL_MOVE', '这里已经有棋子了。');

    // 预选与改选都在玩家自己的页面里；确认消息才真正落下。
    // 确认的两个动作各自必须原子：先复制一份，随机源异常 / 第二段失败时回滚。
    const before = JSON.parse(JSON.stringify(state));
    const placed = E.placeStone(state, index);
    if (!placed.ok) {
      room.game = before;
      return failure('ILLEGAL_MOVE', placed.error === '这个交叉点已经有棋子了' ? '这里已经有棋子了。' : placed.error);
    }

    if (type === 'confirm-end') {
      const result = E.declineReveal(state);
      if (!result.ok) {
        room.game = before;
        return failure('ILLEGAL_ACTION', result.error);
      }
      event = {
        kind: 'confirm-end', seat, index, coord: placed.coord, stoneType: placed.type,
        ended: Boolean(result.ended), next: result.next || null,
      };
    } else {
      let result;
      try {
        result = E.reveal(state, () => rng());
      } catch {
        room.game = before;
        return failure('RANDOM_FAILED', '随机判定没有完成，请再试一次。');
      }
      if (!result.ok) {
        room.game = before;
        return failure('ILLEGAL_ACTION', result.error === '本局的揭露次数已经用完了' ? '你的揭露次数已经用完了。' : result.error);
      }
      event = {
        kind: 'confirm-reveal', seat, index, coord: placed.coord, stoneType: placed.type,
        ended: Boolean(result.ended), winner: result.winner, reason: result.reason,
      };
    }
  } else if (type === 'continue') {
    if (seat !== state.current || state.phase !== 'revealed') {
      return failure('NOT_YOUR_TURN', '现在不是你的行动时机。');
    }
    const result = E.continueAfterReveal(state);
    if (!result.ok) return failure('ILLEGAL_ACTION', result.error);
    event = { kind: 'continue', next: result.next };
  } else if (type === 'rematch') {
    if (state.phase !== 'gameover') return failure('NOT_FINISHED', '这局还没有结束。');
    room.rematch[seat] = true;
    if (room.rematch.black && room.rematch.white) {
      room.game = E.createGame();
      room.rematch = { black: false, white: false };
      event = { kind: 'rematch-start', by: seat };
    } else {
      event = { kind: 'rematch-ready', seat };
    }
  } else {
    return failure('UNKNOWN_ACTION', '不认识的操作。');
  }

  room.updatedAt = now;
  room.revision += 1;
  room.lastEvent = event;
  return { ok: true, event, revision: room.revision };
}

/**
 * 广播给一位玩家的完整公开快照。两种传输（Node ws / Workers）都用这个结构。
 * `event` 只在本次广播中携带，用于飘落/翻牌动画；重连时传 null。
 */
export function publicSnapshot(room, { you = null, event = null, connected = null } = {}) {
  if (!room) return null;
  return {
    type: 'snapshot',
    code: room.code,
    you,
    colorChoice: room.colorChoice,
    randomAssigned: room.randomAssigned,
    seats: { black: Boolean(room.seats.black), white: Boolean(room.seats.white) },
    connected: connected || { black: false, white: false },
    phase: room.game ? room.game.phase : 'waiting',
    state: room.game,
    rematch: { ...room.rematch },
    revision: room.revision,
    event: event || null,
    serverTime: Date.now(),
  };
}
