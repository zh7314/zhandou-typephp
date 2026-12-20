// Saltline Coop P0 端到端冒烟：2 个客户端经 /ws 完成 join / roster / frame / ping / leave / 错误分支。
// 用法：node .doubao/ws_room_sim.mjs [ws://127.0.0.1:9501/ws] [--clients=2]
// 依赖：Node >= 22（内置 WebSocket）。

const args = process.argv.slice(2);
const URL_ARG = args.find((a) => a.startsWith('ws://') || a.startsWith('wss://')) || 'ws://127.0.0.1:9501/ws';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  [PASS] ${name}`);
  } else {
    fail++;
    console.log(`  [FAIL] ${name}${detail ? ' -> ' + detail : ''}`);
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        msg = { __raw: String(ev.data) };
      }
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      queue.push(msg);
    });
    ws.addEventListener('open', () => {
      const client = {
        ws,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        sendRaw(raw) {
          ws.send(raw);
        },
        waitFor(pred, timeoutMs = 3000, label = '') {
          for (let i = 0; i < queue.length; i++) {
            if (pred(queue[i])) {
              return Promise.resolve(queue.splice(i, 1)[0]);
            }
          }
          return new Promise((resolve, reject) => {
            const w = {
              pred,
              resolve,
              timer: setTimeout(() => {
                const idx = waiters.indexOf(w);
                if (idx >= 0) waiters.splice(idx, 1);
                reject(new Error(`timeout waiting for ${label}`));
              }, timeoutMs),
            };
            waiters.push(w);
          });
        },
        drop(pred) {
          for (let i = queue.length - 1; i >= 0; i--) {
            if (pred(queue[i])) queue.splice(i, 1);
          }
        },
        queued() {
          return queue;
        },
        close() {
          ws.close();
        },
      };
      resolve(client);
    });
    ws.addEventListener('error', (e) => reject(new Error('ws error ' + (e.message || ''))));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const t0 = Date.now();
  console.log(`target: ${URL_ARG}`);
  const a = await connect(URL_ARG);
  const b = await connect(URL_ARG);

  try {
    // 1) 建房
    a.send({ t: 'join', name: 'Alice' });
    const wa = await a.waitFor((m) => m.t === 'welcome', 3000, 'welcome A');
    const code = wa.code;
    check('A welcome: you/hostId 一致', wa.you === wa.hostId && typeof wa.you === 'string' && wa.you.length > 0, JSON.stringify(wa).slice(0, 200));
    check('A welcome: 房间码 4 位字符集', /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/.test(code || ''), String(code));
    check('A welcome: roster 1 人', Array.isArray(wa.roster) && wa.roster.length === 1);
    check('A welcome: limits.maxPlayers=4', wa.limits && wa.limits.maxPlayers === 4 && wa.limits.frameMax === 2048);

    // 2) 加入
    b.send({ t: 'join', name: 'Bob', room: code });
    const wb = await b.waitFor((m) => m.t === 'welcome', 3000, 'welcome B');
    check('B welcome: 非房主', wb.hostId === wa.you && wb.you !== wa.you, JSON.stringify(wb).slice(0, 200));
    check('B welcome: roster 2 人', wb.roster.length === 2);
    const rosterA = await a.waitFor((m) => m.t === 'roster' && m.players && m.players.length === 2, 3000, 'roster A 2');
    check('A 收到 roster 2 人', rosterA.players.length === 2);

    // 3) state 转发 + from/at 注入
    a.drop((m) => m.t === 'frame' || m.t === 'shot');
    b.drop((m) => m.t === 'frame');
    a.send({ t: 'frame', seq: 1, d: { pos: [1.25, 0, -3.5], yaw: 0.5 } });
    const frB = await b.waitFor((m) => m.t === 'frame' && m.seq === 1, 3000, 'frame B');
    check('B 收到 frame: from=A, at 时间戳', frB.from === wa.you && typeof frB.at === 'number' && frB.at > 1e12, JSON.stringify(frB));
    check('B 收到 frame: payload 完整', frB.d && frB.d.pos && frB.d.pos[0] === 1.25 && frB.d.yaw === 0.5);

    // 4) B 发 shot（非房主）→ 透传带 from；snapshot 仅房主可发
    b.drop((m) => m.t === 'shot');
    b.send({ t: 'shot', seq: 5, o: [0, 1.6, 0], d: [0, 0, -1] });
    const shotA = await a.waitFor((m) => m.t === 'shot' && m.seq === 5, 3000, 'shot A');
    check('A 收到 B 的 shot: from=B', shotA.from === wb.you, JSON.stringify(shotA));

    b.send({ t: 'snapshot', seq: 1, ents: [] });
    const forbid = await b.waitFor((m) => m.t === 'error' && m.ref !== 'ping', 2000, 'forbidden snapshot').catch(() => null);
    check('非房主发 snapshot 被拒 forbidden', forbid && forbid.code === 'forbidden', JSON.stringify(forbid));
    a.drop((m) => m.t === 'snapshot');
    a.send({ t: 'snapshot', seq: 2, ents: [] });
    const snapB = await b.waitFor((m) => m.t === 'snapshot' && m.seq === 2, 3000, 'snapshot B');
    check('房主 snapshot 透传', snapB.from === wa.you);

    // 5) ping/pong
    b.send({ t: 'ping', c: 987654 });
    const pong = await b.waitFor((m) => m.t === 'pong' && m.c === 987654, 2000, 'pong');
    check('pong 回 c 与 serverTime', typeof pong.serverTime === 'number' && pong.serverTime > 1e12);

    // 6) 超长帧
    b.send({ t: 'frame', seq: 2, d: { pad: 'x'.repeat(3000) } });
    const tooBig = await b.waitFor((m) => m.t === 'error' && m.code === 'frame_too_large', 2000, 'too large');
    check('超 2048B 帧被拒', tooBig.code === 'frame_too_large');

    // 7) 纯文本走 Echo（不误入 Coop）；未加入发帧 → not_joined；不存在的房间
    b.sendRaw('ping');
    const echoPong = await b.waitFor((m) => m.__raw === 'pong', 2000, 'echo pong');
    check('纯文本 ping 仍走 Echo → pong', echoPong.__raw === 'pong');
    const c = await connect(URL_ARG);
    c.send({ t: 'frame', seq: 1, d: {} });
    const nj = await c.waitFor((m) => m.t === 'error' && m.code === 'not_joined', 2000, 'not_joined');
    check('未加入发 frame → not_joined', nj.code === 'not_joined');
    c.send({ t: 'join', name: 'Carol', room: 'ZZZZ' });
    const nf = await c.waitFor((m) => m.t === 'error' && m.code === 'room_not_found', 2000, 'room_not_found');
    check('不存在的房间 → room_not_found', nf.code === 'room_not_found');
    c.send({ t: 'join', name: 'Carol', room: code });
    const wc = await c.waitFor((m) => m.t === 'welcome', 2000, 'welcome C');
    check('第三人加入 roster 3 人', wc.roster.length === 3);

    // 8) leave → roster 广播
    a.drop((m) => m.t === 'roster');
    b.send({ t: 'leave' });
    const rosterAfter = await a.waitFor((m) => m.t === 'roster' && m.players && m.players.length === 2, 3000, 'roster after leave');
    check('B leave 后 A 收到 roster 2 人', rosterAfter.players.length === 2 && !rosterAfter.players.some((p) => p.name === 'Bob'));

    // 9) 房主离开 → host_lost + 房间关闭
    c.drop((m) => m.t === 'host_lost');
    a.send({ t: 'leave' });
    const lost = await c.waitFor((m) => m.t === 'host_lost', 3000, 'host_lost');
    check('房主离开 → 其余人收到 host_lost', lost.code === code);
    c.send({ t: 'frame', seq: 9, d: {} });
    const nj2 = await c.waitFor((m) => m.t === 'error' && m.code === 'not_joined', 2000, 'not_joined after host lost');
    check('房间关闭后再发帧 → not_joined', nj2.code === 'not_joined');

    // 10) 斗地主协议不受影响：cmd ping → cmd pong
    const d = await connect(URL_ARG);
    d.send({ cmd: 'ping', req_id: 'r-coop' });
    const ddzPong = await d.waitFor((m) => m.cmd === 'pong', 2000, 'ddz pong');
    check('斗地主 cmd:ping 仍回 cmd:pong', ddzPong.req_id === 'r-coop');
    d.close();
    c.close();
    await sleep(30);
  } finally {
    try { a.close(); } catch {}
    try { b.close(); } catch {}
  }

  console.log(`\n结果：${pass} 通过，${fail} 失败 (${Date.now() - t0}ms)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('fatal:', e && e.stack || e);
  process.exit(2);
});