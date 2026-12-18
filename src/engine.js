/*
 * QK 五子棋 · 规则引擎
 * ------------------------------------------------------------------
 * 这里不依赖 DOM，浏览器与 Node 都可以直接运行。
 * 规则要点：
 *   - 15×15，黑先白后，每位玩家按自己的落子次数交替使用两种棋子。
 *   - 只有「揭露」时才随机判定全部已落棋子的实际颜色，并检查五连。
 *   - 每次揭露都是独立重掷；上一次结果不保留、不影响下一次。
 *   - 每人每局最多揭露 5 次。揭露失败后先停留在 revealed 状态展示结果，
 *     玩家点「继续」后才清除显示并换手（若已终局则直接结算）。
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.QKEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SIZE = 15;
  const CELLS = SIZE * SIZE;
  const MAX_REVEALS = 5;
  const COLUMNS = 'ABCDEFGHIJKLMNO';

  /** 每种玩家自己的第 1、3、5…手与第 2、4、6…手使用的棋子。 */
  const TYPE_ORDER = Object.freeze({
    black: Object.freeze(['deep-black', 'light-black']),
    white: Object.freeze(['bright-white', 'dark-white']),
  });

  /**
   * blackProb 是「实际被判为黑子」的概率，也是棋子表面数字的含义。
   * mark 为参考图中的数字：深黑 90、浅黑 70、暗白 30、亮白 10。
   */
  const TYPES = Object.freeze({
    'deep-black': Object.freeze({
      id: 'deep-black', name: '深黑', owner: 'black', mark: '90', tone: '90', blackProb: 0.9,
    }),
    'light-black': Object.freeze({
      id: 'light-black', name: '浅黑', owner: 'black', mark: '70', tone: '70', blackProb: 0.7,
    }),
    'dark-white': Object.freeze({
      id: 'dark-white', name: '暗白', owner: 'white', mark: '30', tone: '30', blackProb: 0.3,
    }),
    'bright-white': Object.freeze({
      id: 'bright-white', name: '亮白', owner: 'white', mark: '10', tone: '10', blackProb: 0.1,
    }),
  });

  /** 图例顺序：数字由大到小。 */
  const TYPE_LIST = Object.freeze(['deep-black', 'light-black', 'dark-white', 'bright-white']);
  const OWNER_LABEL = Object.freeze({ black: '执黑方', white: '执白方' });
  const OWNER_COLOR_NAME = Object.freeze({ black: '黑子', white: '白子' });

  const DIRECTIONS = Object.freeze([
    Object.freeze([1, 0]),   // 竖向
    Object.freeze([0, 1]),   // 横向
    Object.freeze([1, 1]),   // ↘ 斜向
    Object.freeze([1, -1]),  // ↙ 斜向
  ]);

  function otherOwner(owner) {
    return owner === 'black' ? 'white' : 'black';
  }

  function inBounds(row, col) {
    return row >= 0 && row < SIZE && col >= 0 && col < SIZE;
  }

  function rowColOf(index) {
    return { row: Math.floor(index / SIZE), col: index % SIZE };
  }

  function indexOf(row, col) {
    return row * SIZE + col;
  }

  /** 例如索引 112 -> H8（列 A–O 从左到右，行 1–15 从上到下）。 */
  function coordLabel(index) {
    const { row, col } = rowColOf(index);
    return COLUMNS[col] + String(row + 1);
  }

  function createGame() {
    return {
      size: SIZE,
      board: Array(CELLS).fill(null),
      current: 'black',
      phase: 'placing', // placing → deciding → revealed → placing … / gameover
      placedCount: { black: 0, white: 0 },
      revealLeft: { black: MAX_REVEALS, white: MAX_REVEALS },
      totalMoves: 0,
      lastMove: null,
      revealed: null,
      result: null,
    };
  }

  /** 当前玩家（或指定玩家）下一手应使用的棋子类型。 */
  function nextType(state, owner) {
    const side = owner || state.current;
    const order = TYPE_ORDER[side];
    return order[state.placedCount[side] % 2];
  }

  /** 均匀随机数 unit ∈ [0, 1) → 实际颜色。0.9 本身归入白子（概率为「小于」比较）。 */
  function resolveColor(typeId, unit) {
    return unit < TYPES[typeId].blackProb ? 'black' : 'white';
  }

  function fail(error) {
    return { ok: false, error };
  }

  /**
   * 落子。只能在自己的 placing 阶段落在空交叉点；成功后进入 deciding，
   * 由玩家选择「揭露」或「直接结束回合」。
   */
  function placeStone(state, index) {
    if (!state || state.phase !== 'placing') return fail('现在不是落子阶段');
    if (!Number.isInteger(index) || index < 0 || index >= CELLS) return fail('落点无效');
    if (state.board[index]) return fail('这个交叉点已经有棋子了');

    const owner = state.current;
    const type = nextType(state, owner);
    state.board[index] = { owner, type };
    state.placedCount[owner] += 1;
    state.totalMoves += 1;
    state.lastMove = index;
    state.revealed = null;
    state.result = null;
    state.phase = 'deciding';

    return {
      ok: true,
      index,
      owner,
      type,
      coord: coordLabel(index),
    };
  }

  function drawResult(reason, actor, revealed, counts) {
    return {
      winner: 'draw',
      reason,
      actor: actor || null,
      wins: { black: [], white: [] },
      counts: counts || null,
    };
  }

  function finishDraw(state, reason, actor, counts) {
    state.phase = 'gameover';
    state.result = drawResult(reason, actor, state.revealed, counts || null);
    return {
      ok: true,
      ended: true,
      winner: 'draw',
      reason,
      wins: state.result.wins,
      counts: state.result.counts,
    };
  }

  /**
   * 落子后不揭露，直接交出回合。
   * 若棋盘已经下满，则按规则直接和棋。
   */
  function declineReveal(state) {
    if (!state || state.phase !== 'deciding') return fail('现在不能结束回合');
    if (state.totalMoves >= CELLS) {
      const outcome = finishDraw(state, 'board-full', null, null);
      return outcome;
    }
    state.revealed = null;
    state.result = null;
    state.current = otherOwner(state.current);
    state.phase = 'placing';
    return { ok: true, ended: false, next: state.current };
  }

  /**
   * 找出所有五连（含长连）。返回：
   *   { black: [ [index, ...], ... ], white: [ [index, ...], ... ] }
   * 每条线是极大连续同色段，长度 ≥ 5；四个方向：竖、横、↘、↙。
   * 斜线检查的是棋盘上任意一条 45° 斜线，不要求位于主对角线。
   */
  function findWinningLines(colors) {
    const wins = { black: [], white: [] };
    if (!colors || colors.length !== CELLS) return wins;

    for (let row = 0; row < SIZE; row += 1) {
      for (let col = 0; col < SIZE; col += 1) {
        const color = colors[indexOf(row, col)];
        if (color !== 'black' && color !== 'white') continue;

        for (const [dr, dc] of DIRECTIONS) {
          const pr = row - dr;
          const pc = col - dc;
          // 只从一条连续段的起点出发，避免重复收集。
          if (inBounds(pr, pc) && colors[indexOf(pr, pc)] === color) continue;

          const line = [];
          let r = row;
          let c = col;
          while (inBounds(r, c) && colors[indexOf(r, c)] === color) {
            line.push(indexOf(r, c));
            r += dr;
            c += dc;
          }
          if (line.length >= 5) wins[color].push(line);
        }
      }
    }
    return wins;
  }

  /** 把若干条取胜线合并为去重的索引集合，方便界面给获胜棋子加标记。 */
  function flattenLines(lines) {
    const set = new Set();
    for (const line of lines || []) {
      for (const index of line) set.add(index);
    }
    return set;
  }

  function countColors(colors) {
    let black = 0;
    let white = 0;
    if (colors) {
      for (const color of colors) {
        if (color === 'black') black += 1;
        else if (color === 'white') white += 1;
      }
    }
    return { black, white };
  }

  /**
   * 揭露。rng 返回 [0,1) 均匀随机数，必须每枚棋子调用一次，顺序按棋盘索引。
   * 所有已落棋子（包括此前揭露过的）都按自身概率重新、独立判定。
   */
  function reveal(state, rng) {
    if (!state || state.phase !== 'deciding') return fail('只有落子之后才能揭露');
    if (typeof rng !== 'function') return fail('缺少随机数来源');

    const actor = state.current;
    if (state.revealLeft[actor] <= 0) return fail('本局的揭露次数已经用完了');

    // 先完成全部随机判定，再一次性提交，出现异常时不会留下半截状态。
    const colors = Array(CELLS).fill(null);
    for (let i = 0; i < CELLS; i += 1) {
      const stone = state.board[i];
      if (!stone) continue;
      const unit = Number(rng());
      if (!Number.isFinite(unit)) throw new TypeError('随机数必须是有限数字');
      colors[i] = resolveColor(stone.type, unit);
    }

    state.revealLeft[actor] -= 1;
    state.revealed = colors;
    state.result = null;

    const wins = findWinningLines(colors);
    const blackFive = wins.black.length > 0;
    const whiteFive = wins.white.length > 0;
    const counts = countColors(colors);

    if (blackFive || whiteFive) {
      let winner;
      let reason;
      if (blackFive && whiteFive) {
        // 双方同时五连：主动选择揭露的一方获胜。
        winner = actor;
        reason = 'simultaneous';
      } else {
        winner = blackFive ? 'black' : 'white';
        reason = 'five';
      }
      state.phase = 'gameover';
      state.result = { winner, reason, actor, wins, counts };
      return { ok: true, ended: true, winner, reason, wins, counts, actor };
    }

    // 没有五连。双方次数都用完，或棋盘已满，均立即和棋。
    const exhausted = state.revealLeft.black === 0 && state.revealLeft.white === 0;
    const full = state.totalMoves >= CELLS;
    if (full || exhausted) {
      const reason = full ? 'board-full' : 'reveals-exhausted';
      state.phase = 'gameover';
      state.result = drawResult(reason, actor, colors, counts);
      return { ok: true, ended: true, winner: 'draw', reason, wins, counts, actor };
    }

    // 未分胜负：暂时停留在揭露展示状态，等待玩家点「继续」。
    state.phase = 'revealed';
    return { ok: true, ended: false, winner: null, reason: null, wins, counts, actor };
  }

  /** 玩家看完上一次失败的揭露结果，点「继续」：清除颜色并换手。 */
  function continueAfterReveal(state) {
    if (!state || state.phase !== 'revealed') return fail('当前没有等待继续的揭露结果');
    state.revealed = null;
    state.result = null;
    state.current = otherOwner(state.current);
    state.phase = 'placing';
    return { ok: true, ended: false, next: state.current };
  }

  return Object.freeze({
    VERSION: '1.0.0',
    SIZE,
    CELLS,
    MAX_REVEALS,
    COLUMNS,
    DIRECTIONS,
    TYPE_ORDER,
    TYPES,
    TYPE_LIST,
    OWNER_LABEL,
    OWNER_COLOR_NAME,
    otherOwner,
    rowColOf,
    indexOf,
    coordLabel,
    createGame,
    nextType,
    resolveColor,
    placeStone,
    declineReveal,
    reveal,
    continueAfterReveal,
    findWinningLines,
    flattenLines,
    countColors,
  });
});
