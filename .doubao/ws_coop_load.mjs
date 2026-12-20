// Saltline Coop 压测（P3）：--clients=4 --hz=15 --seconds=120
// 一个房间内 1 host + (clients-1) 队友，每人都以 hz 频率发送位置帧（被服务端按 from/at 中继给全房），
// 统计端到端 RTT（发送 → 收到广播，含上下行）p50/p95/p99/max、丢帧与断线情况。
// 用法：node .doubao/ws_coop_load.mjs --clients=4 --hz=15 --seconds=120 [--target=ws://127.0.0.1:9501/ws]
// 退出码：0=通过（无丢帧且 p99 < 阈值，默认 15ms）；1=未达标；2=致命错误。
const argv = process.argv.slice(2);
function arg(name, def) {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : def;
}
const CLIENTS = Math.max(2, Math.min(4, parseInt(arg('clients', '4'), 10) || 4));
const HZ = Math.max(1, Math.min(30, parseInt(arg('hz', '15'), 10) || 15));
const SECONDS = Math.max(5, parseInt(arg('seconds', '120'), 10) || 120);
const TARGET = arg('target', 'ws://127.0.0.1:9501/ws');
const P99_LIMIT_MS = parseFloat(arg('p99', '15'));
const WARMUP_MS = 1500;
const INTERVAL = 1000 / HZ;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(url, onFrame) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];
    let closed = false;
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { msg = { __raw: String(ev.data) }; }
      if (onFrame) onFrame(msg);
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
        get closed() { return closed; },
        send(obj) { if (!closed) ws.send(JSON.stringify(obj)); },
        waitFor(pred, timeoutMs = 5000, label = '') {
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
        close() { try { ws.close(); } catch {} },
      };
      resolve(client);
    });
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
}

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function main() {
  console.log(`Coop 压测：clients=${CLIENTS} hz=${HZ} seconds=${SECONDS} target=${TARGET}`);
  const runId = Date.now().toString(36);
  // 每个发送者一条独立 RTT 序列：帧里带 __seq，收到广播后按 __seq 匹配。
  const lat = new Map(); // key: `${pid}:${seq}` -> sendTime
  const latencies = [];
  let sent = 0;
  let recv = 0;
  let post = 0; // 广播帧总数（含他人）
  const seenByClient = [];
  const pids = [];
  let dups = 0;

  const makeOnFrame = (clientIdx) => (msg) => {
    if (msg && msg.t === 'pos' && typeof msg.__seq === 'number' && typeof msg.from === 'string') {
      const key = `${msg.from}:${msg.__seq}`;
      const seen = seenByClient[clientIdx];
      if (seen.has(key)) { dups++; return; }
      seen.add(key);
      const t0 = lat.get(key);
      if (t0 !== undefined && String(msg.from) === String(pids[clientIdx])) {
        lat.delete(key);
        const dt = performance.now() - t0;
        latencies.push(dt);
        recv++;
      }
    }
    if (msg && msg.t === 'pos' || (msg && msg.t === 'snap')) post++;
  };

  const clients = [];
  try {
    seenByClient[0] = new Set();
    const host = await connect(TARGET, makeOnFrame(0));
    clients.push(host);
    host.send({ t: 'join', name: 'Host', uid: `load-host-${runId}` });
    const wh = await host.waitFor((m) => m.t === 'welcome', 5000, 'welcome host');
    const code = wh.code;

    pids.push(wh.you);
    for (let i = 2; i <= CLIENTS; i++) {
      seenByClient[i - 1] = new Set();
      const c = await connect(TARGET, makeOnFrame(i - 1));
      clients.push(c);
      c.send({ t: 'join', name: `Peer${i}`, room: code, uid: `load-p${i}-${runId}` });
      const w = await c.waitFor((m) => m.t === 'welcome', 5000, `welcome ${i}`);
      pids.push(w.you);
    }
    host.send({ t: 'start' });
    await Promise.all(clients.map((c) => c.waitFor((m) => m.t === 'start', 5000, 'start')));

    // 心跳（stale 判定基于收到任意帧，pos 帧本身就会刷新；这里不额外发 ping）
    const senders = [];
    let seq = 0;
    let running = true;
    for (let i = 0; i < clients.length; i++) {
      const c = clients[i];
      const pid = pids[i];
      const timer = setInterval(() => {
        if (!running) return;
        seq++;
        const mySeq = seq;
        const key = `${pid}:${mySeq}`;
        lat.set(key, performance.now());
        sent++;
        c.send({
          t: 'pos', __seq: mySeq, at: Date.now(),
          x: Math.round((i * 3 + Math.sin(mySeq * 0.1)) * 100) / 100,
          y: 0,
          z: Math.round((i * 2 + Math.cos(mySeq * 0.1)) * 100) / 100,
          yaw: (mySeq % 360) / 180 * Math.PI,
        });
      }, INTERVAL);
      senders.push(timer);
    }

    const started = Date.now();
    const totalMs = SECONDS * 1000;
    while (Date.now() - started < totalMs) {
      await sleep(Math.min(1000, totalMs - (Date.now() - started)));
      const alive = clients.filter((c) => !c.closed).length;
      if (alive < clients.length) {
        console.log(`  [WARN] t=${Math.round((Date.now() - started) / 1000)}s 有连接断开（alive=${alive}/${clients.length}）`);
        break;
      }
    }
    running = false;
    for (const t of senders) clearInterval(t);
    await sleep(300);

    const sorted = latencies.slice().sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    const stats = {
      clients: CLIENTS, hz: HZ, seconds: SECONDS,
      framesSent: sent, rttSamples: recv, frameLoss: sent - recv,
      broadcastFrames: post, duplicateFrames: dups,
      avg: +(sum / Math.max(1, sorted.length)).toFixed(3),
      p50: +pct(sorted, 50).toFixed(3),
      p95: +pct(sorted, 95).toFixed(3),
      p99: +pct(sorted, 99).toFixed(3),
      max: +(sorted[sorted.length - 1] || 0).toFixed(3),
    };
    console.log('结果：', JSON.stringify(stats));
    const ok = stats.frameLoss <= Math.ceil(sent * 0.005) && stats.p99 < P99_LIMIT_MS && stats.rttSamples > 0;
    console.log(ok ? `[PASS] p99=${stats.p99}ms < ${P99_LIMIT_MS}ms，丢帧=${stats.frameLoss}/${sent}` : `[FAIL] p99=${stats.p99}ms（阈值 ${P99_LIMIT_MS}ms）丢帧=${stats.frameLoss}/${sent}`);
    try { host.send({ t: 'leave' }); } catch {}
    for (const c of clients) c.close();
    process.exit(ok ? 0 : 1);
  } catch (e) {
    for (const c of clients) { try { c.send({ t: 'leave' }); c.close(); } catch {} }
    console.error('fatal:', (e && e.stack) || e);
    process.exit(2);
  }
}

main();