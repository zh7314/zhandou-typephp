// Saltline Coop P1 端到端联调：uid 续位重连 / ready / start / result / kick / host_away→host_back / stale 3s+15s / /doctor。
// 用法：node .doubao/ws_coop_p1_sim.mjs [ws://127.0.0.1:9501/ws]   （默认连本机 9501 容器）
// 依赖：Node >= 22（内置 WebSocket）。
const args = process.argv.slice(2);
const URL_ARG = args.find((a) => a.startsWith('ws://') || a.startsWith('wss://')) || 'ws://127.0.0.1:9501/ws';
const HTTP_BASE = URL_ARG.replace(/^ws/, 'http').replace(/\/ws$/, '');

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  [PASS] ${name}`); }
  else { fail++; console.log(`  [FAIL] ${name}${detail ? ' -> ' + detail : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];
    let closed = false;
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { msg = { __raw: String(ev.data) }; }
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
    ws.addEventListener('close', () => { closed = true; });
    ws.addEventListener('open', () => {
      const client = {
        ws,
        send(obj) { if (!closed) ws.send(JSON.stringify(obj)); },
        waitFor(pred, timeoutMs = 3000, label = '') {
          for (let i = 0; i < queue.length; i++) {
            if (pred(queue[i])) return Promise.resolve(queue.splice(i, 1)[0]);
          }
          return new Promise((res, rej) => {
            const w = {
              pred, resolve: res,
              timer: setTimeout(() => {
                const idx = waiters.indexOf(w);
                if (idx >= 0) waiters.splice(idx, 1);
                rej(new Error(`timeout waiting for ${label}`));
              }, timeoutMs),
            };
            waiters.push(w);
          });
        },
        drop(pred) { for (let i = queue.length - 1; i >= 0; i--) if (pred(queue[i])) queue.splice(i, 1); },
        lastOf(t) { for (let i = queue.length - 1; i >= 0; i--) if (queue[i].t === t) return queue[i]; return null; },
        beat() {
          const h = setInterval(() => client.send({ t: 'ping', c: Date.now() }), 1000);
          return () => clearInterval(h);
        },
        close() { try { ws.close(); } catch {} },
      };
      resolve(client);
    });
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
}

async function main() {
  const t0 = Date.now();
  console.log(`target: ${URL_ARG}`);
  const stops = [];
  const ok = (c) => { stops.push(c.beat()); return c; };

  try {
    // 1) 房主建房（带稳定 uid），Bob 加入
    const alice = ok(await connect(URL_ARG));
    alice.send({ t: 'join', name: 'Alice', uid: 'host-uid-0001' });
    const wa = await alice.waitFor((m) => m.t === 'welcome', 3000, 'welcome A');
    const code = wa.code;
    check('A 建房：p1=host，welcome 带 phase/startedAt/result', wa.you === 'p1' && wa.hostId === 'p1' && wa.phase === 'waiting' && wa.startedAt === 0 && wa.result === null, JSON.stringify(wa).slice(0, 200));

    const bob = ok(await connect(URL_ARG));
    bob.send({ t: 'join', name: 'Bob', room: code, uid: 'bob-uid-0002' });
    const wb = await bob.waitFor((m) => m.t === 'welcome', 3000, 'welcome B');
    check('B 加入：p2', wb.you === 'p2' && wb.rejoined === false, JSON.stringify({ you: wb.you, rejoined: wb.rejoined }));

    // 2) B 断线（不发 leave）→ A 收到 host 在线、B online=false；同 uid 重连 → 复用 p2 + rejoined
    bob.close();
    const rosterOff = await alice.waitFor((m) => m.t === 'roster' && m.players && m.players.some((p) => p.id === 'p2' && p.online === false), 3000, 'roster bob offline');
    check('B 掉线：宽限内保留座位 roster 标记 online=false', rosterOff.players.length === 2 && rosterOff.players.find((p) => p.id === 'p2').online === false);
    const bob2 = ok(await connect(URL_ARG));
    bob2.send({ t: 'join', name: 'Bob', room: code, uid: 'bob-uid-0002' });
    const wb2 = await bob2.waitFor((m) => m.t === 'welcome', 3000, 'welcome B rejoin');
    check('B 同 uid 重连：复用 p2，rejoined=true', wb2.you === 'p2' && wb2.rejoined === true, JSON.stringify({ you: wb2.you, rejoined: wb2.rejoined }));
    const rosterOn = await alice.waitFor((m) => m.t === 'roster' && m.players && m.players.some((p) => p.id === 'p2' && p.online === true), 3000, 'roster bob online');
    check('A 收到 roster：p2 重新在线', rosterOn.players.find((p) => p.id === 'p2').online === true);

    // 3) ready
    alice.drop((m) => m.t === 'roster');
    bob2.send({ t: 'ready', ready: true });
    const rReady = await alice.waitFor((m) => m.t === 'roster' && m.players && m.players.find((p) => p.id === 'p2').ready === true, 3000, 'roster ready');
    check('B ready → roster 里 p2.ready=true；host 默认 ready', rReady.players.find((p) => p.id === 'p1').ready === true);

    // 4) 非 host 不能 start/result/kick
    bob2.drop((m) => m.t === 'error');
    bob2.send({ t: 'start' });
    const errStart = await bob2.waitFor((m) => m.t === 'error' && m.code === 'forbidden', 2000, 'bob start forbidden');
    check('非 host start → forbidden', errStart.code === 'forbidden');
    bob2.drop((m) => m.t === 'error');
    bob2.send({ t: 'result', duration: 10, relays: 1, outcome: 'win' });
    const errResult = await bob2.waitFor((m) => m.t === 'error' && m.code === 'forbidden', 2000, 'bob result forbidden');
    check('非 host result → forbidden', errResult.code === 'forbidden');
    bob2.drop((m) => m.t === 'error');
    bob2.send({ t: 'kick', pid: 'p1' });
    const errKick = await bob2.waitFor((m) => m.t === 'error' && m.code === 'forbidden', 2000, 'bob kick forbidden');
    check('非 host kick → forbidden', errKick.code === 'forbidden');

    // 5) waiting 阶段 result → bad_state；host start → 全房 start
    alice.drop((m) => m.t === 'error');
    alice.send({ t: 'result', duration: 100, relays: 2, outcome: 'win' });
    const errEarly = await alice.waitFor((m) => m.t === 'error' && m.code === 'bad_state', 2000, 'result before start');
    check('waiting 阶段 result → bad_state', errEarly.code === 'bad_state');
    bob2.drop((m) => m.t === 'start');
    alice.drop((m) => m.t === 'start');
    alice.send({ t: 'start' });
    const [stA, stB] = await Promise.all([
      alice.waitFor((m) => m.t === 'start', 3000, 'start A'),
      bob2.waitFor((m) => m.t === 'start', 3000, 'start B'),
    ]);
    check('host start：全房收到 start（含 startedAt/players）', stA.startedAt > 0 && stA.startedAt === stB.startedAt && stB.players.length === 2 && stB.from === 'p1');
    alice.drop((m) => m.t === 'error');
    alice.send({ t: 'start' });
    const errAgain = await alice.waitFor((m) => m.t === 'error' && m.code === 'bad_state', 2000, 'start twice');
    check('重复 start → bad_state', errAgain.code === 'bad_state');

    // 6) result 校验与广播
    alice.drop((m) => m.t === 'error');
    alice.send({ t: 'result', duration: 99999, relays: 1, outcome: 'win' });
    const errDur = await alice.waitFor((m) => m.t === 'error' && m.code === 'bad_request', 2000, 'bad duration');
    check('duration 超范围 → bad_request', errDur.code === 'bad_request');
    bob2.drop((m) => m.t === 'result');
    alice.send({ t: 'result', duration: 754, relays: 3, outcome: 'win', score: 4200, players: [{ id: 'p1', kills: 9, revives: 2 }, { id: 'p2', kills: 4, revives: 1 }] });
    const resB = await bob2.waitFor((m) => m.t === 'result', 3000, 'result B');
    check('host result → 全房广播（outcome/relays/party 补全名字）', resB.outcome === 'win' && resB.relays === 3 && resB.duration === 754 && resB.party.length === 2 && resB.party[0].name === 'Alice' && resB.party[1].name === 'Bob', JSON.stringify(resB).slice(0, 260));
    alice.drop((m) => m.t === 'error');
    alice.send({ t: 'result', duration: 100, relays: 1, outcome: 'fail' });
    const errDup = await alice.waitFor((m) => m.t === 'error' && m.code === 'bad_state', 2000, 'dup result');
    check('重复 result → bad_state（幂等）', errDup.code === 'bad_state');

    // 7) Carol 加入 → host 踢人 → Carol 收到 kicked 且连接被关；roster 少一人
    const carol = await connect(URL_ARG);
    carol.send({ t: 'join', name: 'Carol', room: code, uid: 'carol-uid-0003' });
    const wc = await carol.waitFor((m) => m.t === 'welcome', 3000, 'welcome C');
    check('第三人加入：p3', wc.you === 'p3');
    await alice.waitFor((m) => m.t === 'roster' && m.players && m.players.length === 3, 3000, 'roster 3');
    alice.drop((m) => m.t === 'roster');
    alice.send({ t: 'kick', pid: 'p3' });
    const kickedC = await carol.waitFor((m) => m.t === 'kicked', 3000, 'kicked C');
    check('kick：目标收到 kicked 帧', kickedC.pid === 'p3');
    await sleep(250);
    check('kick：目标连接被服务端关闭', carol.ws.readyState === 3 || carol.ws.readyState === 2, 'readyState=' + carol.ws.readyState);
    const roster2 = await alice.waitFor((m) => m.t === 'roster' && m.players && m.players.length === 2, 3000, 'roster after kick');
    check('kick：roster 剩 2 人', roster2.players.length === 2 && !roster2.players.some((p) => p.id === 'p3'));

    // 8) host 断线 → host_away + host_back（同 uid 重连）
    bob2.drop((m) => m.t === 'host_away');
    alice.close();
    const away = await bob2.waitFor((m) => m.t === 'host_away', 3000, 'host_away');
    check('host 断线 → 其余人收到 host_away（grace=60）', away.grace === 60 && away.pid === 'p1', JSON.stringify(away));
    const alice2 = ok(await connect(URL_ARG));
    bob2.drop((m) => m.t === 'host_back');
    alice2.send({ t: 'join', name: 'Alice', room: code, uid: 'host-uid-0001' });
    const wa2 = await alice2.waitFor((m) => m.t === 'welcome', 3000, 'welcome A2');
    check('host 同 uid 重连：复用 p1 且仍是 host，room phase 保持 ended', wa2.you === 'p1' && wa2.hostId === 'p1' && wa2.rejoined === true && wa2.phase === 'ended', JSON.stringify({ you: wa2.you, rejoined: wa2.rejoined, phase: wa2.phase }));
    const back = await bob2.waitFor((m) => m.t === 'host_back', 3000, 'host_back');
    check('其余人收到 host_back', back.by === 'p1');

    // 9) stale：新客户端加入后静音 → ~3s 广播 stale → ~15s 踢出
    const dave = await connect(URL_ARG);
    dave.send({ t: 'join', name: 'Dave', room: code, uid: 'dave-uid-0004' });
    const wd = await dave.waitFor((m) => m.t === 'welcome', 3000, 'welcome D');
    const davePid = wd.you;
    check('第四人加入：拿到非房主的独立 pid', typeof davePid === 'string' && davePid !== 'p1' && davePid !== 'p2' && wd.roster.length === 3, JSON.stringify({ you: wd.you, roster: wd.roster.map((p) => p.id) }));
    alice2.drop((m) => m.t === 'stale');
    const tStale = Date.now();
    const stale = await alice2.waitFor((m) => m.t === 'stale' && m.pid === davePid, 6000, 'stale dave');
    check('静音约 3s → 广播 stale（pid=' + davePid + '）', stale.pid === davePid && Date.now() - tStale >= 1500 && Date.now() - tStale < 5500, `idle=${stale.idle}s elapsed=${Date.now() - tStale}ms`);
    const kickedD = await dave.waitFor((m) => m.t === 'kicked' && m.reason === 'stale', 18000, 'kicked stale D');
    check('静音约 15s → 踢出（kicked reason=stale）', kickedD.reason === 'stale', `elapsed=${Date.now() - tStale}ms`);

    // 10) /doctor 的 coop 段
    const docRaw = await (await fetch(`${HTTP_BASE}/doctor`)).json();
    const doc = docRaw.data || docRaw;
    const coop = doc.coop || {};
    check('/doctor 暴露 coop 段（rooms/members/framesRelayed/limits）', typeof coop.rooms === 'number' && typeof coop.members === 'number' && typeof coop.framesRelayed === 'number' && coop.limits && coop.limits.maxPlayers === 4, JSON.stringify(coop).slice(0, 240));
    check('/doctor coop：本 worker 当前有成员', coop.members >= 2, `members=${coop.members} rooms=${coop.rooms}`);

    // 11) 斗地主协议不受影响
    const d = await connect(URL_ARG);
    d.send({ cmd: 'ping', req_id: 'r-p1' });
    const ddzPong = await d.waitFor((m) => m.cmd === 'pong', 2000, 'ddz pong');
    check('斗地主 cmd:ping 仍回 cmd:pong', ddzPong.req_id === 'r-p1');
    d.close();

    // 收尾：显式 leave 解散
    alice2.send({ t: 'leave' });
    bob2.send({ t: 'leave' });
    alice2.close(); bob2.close();
  } finally {
    for (const s of stops) { try { s(); } catch {} }
  }

  console.log(`\n结果：${pass} 通过，${fail} 失败 (${Date.now() - t0}ms)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', (e && e.stack) || e); process.exit(2); });