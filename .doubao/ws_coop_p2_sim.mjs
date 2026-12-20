// Saltline Coop P2 端到端联调：result → MySQL 落库 → HTTP 只读接口（rooms / match / leaderboard）。
// 用法：node .doubao/ws_coop_p2_sim.mjs [ws://127.0.0.1:9501/ws]
// 前置：typephp 容器（含 P2 代码）与 mysql80 已启动；MySQL 中已执行 docker/mysql80-init/02_game.sql。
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

async function httpGet(path) {
  const res = await fetch(HTTP_BASE + path);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

async function main() {
  console.log(`target: ${URL_ARG}`);
  const stops = [];
  const ok = (c) => { stops.push(c.beat()); return c; };
  const runId = Date.now().toString(36);
  const hostUid = `p2-host-${runId}`.slice(0, 28);
  const peerUid = `p2-peer-${runId}`.slice(0, 28);

  try {
    // 1) 打一局：建房 → 加入 → start → result（win, score=4321, 4 relays? 否 3 上限 → 2）
    const alice = ok(await connect(URL_ARG));
    alice.send({ t: 'join', name: 'Alice', uid: hostUid });
    const wa = await alice.waitFor((m) => m.t === 'welcome', 3000, 'welcome A');
    const code = wa.code;

    const bob = ok(await connect(URL_ARG));
    bob.send({ t: 'join', name: 'Bob', room: code, uid: peerUid });
    const wb = await bob.waitFor((m) => m.t === 'welcome', 3000, 'welcome B');
    check('开局前：A=p1 host / B=p2', wa.you === 'p1' && wb.you === 'p2');

    alice.send({ t: 'start' });
    await alice.waitFor((m) => m.t === 'start', 3000, 'start');
    await bob.waitFor((m) => m.t === 'start', 3000, 'start B');

    const score = 4000 + Math.floor(Math.random() * 1000);
    alice.send({
      t: 'result', duration: 321, relays: 2, outcome: 'win', score,
      players: [{ id: 'p1', kills: 12, revives: 2 }, { id: 'p2', kills: 7, revives: 3 }],
    });
    const resA = await alice.waitFor((m) => m.t === 'result', 3000, 'result A');
    const resB = await bob.waitFor((m) => m.t === 'result', 3000, 'result B');
    check('result 广播双方一致（win/321/2/party=2）',
      resA.outcome === 'win' && resB.outcome === 'win' && resA.duration === 321 && resA.relays === 2 && resA.party.length === 2,
      JSON.stringify(resA).slice(0, 200));

    // 2) 等异步落库（协程 + 最多 3 次重试），然后查 leaderboard / match
    let found = null;
    let board = null;
    for (let i = 0; i < 20 && !found; i++) {
      await sleep(250);
      const r = await httpGet('/api/coop/leaderboard?limit=20');
      if (r.status !== 200 || !r.json || r.json.code !== 0) continue;
      board = r.json.data;
      const item = (board.items || []).find((x) => x.uid === hostUid && x.room === code && x.score === score);
      if (item) found = item;
    }
    check('GET /api/coop/leaderboard 200 且榜单含本局 host（uid/name/score/duration）',
      !!found && found.name === 'Alice' && found.score === score && found.duration === 321 && found.outcome === 'win',
      JSON.stringify(found));

    const recent = (board && board.recent ? board.recent : []).find((m) => m.room_code === code && m.score === score);
    check('leaderboard.recent 含本局（outcome=win/relays=2/player_count=2）',
      !!recent && recent.outcome === 'win' && recent.relays === 2 && recent.player_count === 2,
      JSON.stringify(recent));
    check('重复落库被防住：recent 中同一房间同分只 1 条',
      (board.recent || []).filter((m) => m.room_code === code && m.score === score).length === 1);

    if (recent) {
      const mr = await httpGet(`/api/coop/match/${recent.id}`);
      const match = mr.json && mr.json.code === 0 ? mr.json.data.match : null;
      check('GET /api/coop/match/{id} 200 且字段/party/players 完整',
        mr.status === 200 && !!match && match.room_code === code && match.duration === 321 && match.relays === 2
        && match.outcome === 'win' && match.score === score && match.player_count === 2
        && Array.isArray(match.party) && match.party.length === 2
        && match.party[0].pid === 'p1' && match.party[0].name === 'Alice' && match.party[0].kills === 12 && match.party[0].revives === 2
        && match.party[1].pid === 'p2' && match.party[1].kills === 7 && match.party[1].revives === 3
        && Array.isArray(match.players) && match.players.length === 2
        && match.players[0].uid === hostUid && match.players[1].uid === peerUid,
        JSON.stringify(match).slice(0, 300));
    } else {
      check('GET /api/coop/match/{id} 200 且字段/party/players 完整', false, 'no recent match id');
    }

    // 3) 重复 result → bad_state，不产生第二条记录
    alice.send({ t: 'result', duration: 321, relays: 2, outcome: 'win', score, players: [{ id: 'p1', kills: 12, revives: 2 }] });
    const dupErr = await alice.waitFor((m) => m.t === 'error', 2000, 'dup result bad_state');
    check('重复 result → bad_state', dupErr.code === 'bad_state', JSON.stringify(dupErr).slice(0, 120));
    await sleep(400);
    const lb2 = await httpGet('/api/coop/leaderboard?limit=20');
    const recent2 = (lb2.json && lb2.json.data ? lb2.json.data.recent : []).filter((m) => m.room_code === code && m.score === score);
    check('重复 result 未重复落库（recent 仍 1 条）', recent2.length === 1, `count=${recent2.length}`);

    // 4) 不存在的 match → 404
    const nf = await httpGet('/api/coop/match/999999999');
    check('GET /api/coop/match/999999999 → 404 + code=404', nf.status === 404 && !!nf.json && nf.json.code === 404, nf.text.slice(0, 120));

    // 5) 房间列表 + 我的房间：另开一间仍在 waiting 的房间
    const lobbyUid = `p2-lobby-${runId}`.slice(0, 28);
    const carol = ok(await connect(URL_ARG));
    carol.send({ t: 'join', name: 'Carol', uid: lobbyUid });
    const wc = await carol.waitFor((m) => m.t === 'welcome', 3000, 'welcome C');
    const code2 = wc.code;
    const rooms = await httpGet(`/api/coop/rooms?uid=${encodeURIComponent(lobbyUid)}`);
    const rd = rooms.json && rooms.json.code === 0 ? rooms.json.data : null;
    const mineRoom = rd ? (rd.rooms || []).find((r) => r.code === code2) : null;
    check('GET /api/coop/rooms 200 + degraded=false', rooms.status === 200 && !!rd && rd.degraded === false, rooms.text.slice(0, 160));
    check('rooms 列表含新建房间（phase=waiting/host=Carol/players=1/online=1/maxPlayers=4）',
      !!mineRoom && mineRoom.phase === 'waiting' && mineRoom.host === 'Carol' && mineRoom.players === 1 && mineRoom.online === 1 && mineRoom.maxPlayers === 4,
      JSON.stringify(mineRoom));
    check('rooms?uid= 返回 mine=我的房号', !!rd && rd.mine === code2, JSON.stringify(rd && rd.mine));
    const badUid = await httpGet('/api/coop/rooms?uid=x');
    check('非法 uid 不查 mine（mine=null）', badUid.status === 200 && badUid.json && badUid.json.code === 0 && badUid.json.data.mine === null);

    carol.send({ t: 'leave' });
    alice.send({ t: 'leave' });
    bob.close();
    await sleep(200);
  } catch (e) {
    fail++;
    console.log(`  [FAIL] 异常：${e && e.stack ? e.stack : e}`);
  } finally {
    for (const s of stops) { try { s(); } catch {} }
  }
  console.log(`\nP2 结果：${pass} 通过，${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
}

main();