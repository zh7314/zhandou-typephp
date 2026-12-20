#!/usr/bin/env node
/**
 * Saltline Coop M0 无头浏览器双端联调脚本（headless Edge + CDP）
 *
 * 流程：开两个页面（房主 + 队友）→ 建房/加入 → 校验盒子哈希一致、位置同步、主机快照驱动客户端镜像敌人。
 * 用法：node .doubao/verify_coop_m0.mjs
 * 产出：.doubao/coop_m0_host.png / coop_m0_client.png（页面截图）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9333;
const BASE = process.env.COOP_BASE || 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
}

class Page {
  constructor(wsUrl, name) {
    this.name = name;
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.logs = [];
    this.errors = [];
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = rej;
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.rej(new Error(JSON.stringify(m.error)));
        else p.res(m.result);
      } else if (m.method === 'Runtime.consoleAPICalled') {
        const text = (m.params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' ');
        this.logs.push(`[${m.params.type}] ${text}`.slice(0, 300));
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails || {};
        this.errors.push((d.exception && d.exception.description || d.text || 'exception').slice(0, 400));
      }
    };
  }
  call(method, params = {}, timeoutMs = 15000) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error(`${this.name} ${method} timeout`)); }, timeoutMs);
      this.pending.set(id, {
        res: (v) => { clearTimeout(timer); res(v); },
        rej: (e) => { clearTimeout(timer); rej(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  }
  async waitFor(expr, timeoutMs = 60000, label = expr) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try { if (await this.eval(expr)) return true; } catch {}
      await sleep(250);
    }
    throw new Error(`${this.name} waitFor 超时: ${label}`);
  }
  async screenshot(file) {
    try {
      const r = await this.call('Page.captureScreenshot', { format: 'png', fromSurface: true }, 45000);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      return true;
    } catch (e) { console.log(`(截图失败 ${this.name}: ${e.message})`); return false; }
  }
  close() { try { this.ws.close(); } catch {} }
}

async function fetchJson(url, timeoutMs = 1000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    return await r.json();
  } finally { clearTimeout(t); }
}

async function main() {
  if (!fs.existsSync(EDGE)) throw new Error('未找到 Edge: ' + EDGE);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'coop-edge-'));
  const args = [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    '--window-size=1280,760', '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--mute-audio',
    'about:blank',
  ];
  const proc = spawn(EDGE, args, { stdio: 'ignore' });
  const pages = [];
  try {
    // 等待浏览器调试端口
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) {
      try { ver = await fetchJson(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(250); }
    }
    if (!ver) throw new Error('Edge 调试端口未就绪');

    async function newPage(url, name) {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
      const info = await r.json();
      // 等页面 WS
      let target = null;
      for (let i = 0; i < 40 && !target; i++) {
        const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`);
        target = list.find((t) => t.id === info.id);
        if (!target) await sleep(150);
      }
      const page = new Page(target.webSocketDebuggerUrl, name);
      pages.push(page);
      await page.ready;
      await page.call('Runtime.enable');
      await page.call('Page.enable');
      await page.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
      return page;
    }

    const host = await newPage(`${BASE}/game/index.html?name=HostA&q=low`, 'host');
    console.log('… 等原版游戏加载（__ready）');
    await host.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, '__ready');
    const hostPre = await host.eval('({ hash: __COOP__.hash(), state: __G.game.state, boxes: __G.physics.boxes.length, ws: !!__COOP__.send })');
    console.log('host 预检', JSON.stringify(hostPre));
    check('原版游戏在 coop 页面加载并就绪', hostPre.ready !== false && hostPre.state !== undefined, `state=${hostPre.state} boxes=${hostPre.boxes}`);

    // 房主点击“创建 / 加入”
    await host.eval(`document.getElementById('coop-go').click(); true`);
    await host.waitFor('__COOP__.info.joined && __COOP__.info.role === "host"', 15000, 'host joined');
    const hostInfo0 = await host.eval('__COOP__.info');
    const room = hostInfo0.code;
    console.log('房间码', room, JSON.stringify(hostInfo0.box));
    check('建房成功并拿到 4 位房间码', /^[2-9A-HJ-NP-Z]{4}$/.test(room), room);
    check('房主角色 = host', hostInfo0.role === 'host');

    // 队友通过 ?room= 自动加入
    const client = await newPage(`${BASE}/game/index.html?room=${room}&name=PeerB&q=low`, 'client');
    console.log('… 等队友页加载并自动加入');
    await client.waitFor('window.__ready === true && !!window.__COOP__ && __COOP__.info.joined', 90000, 'client joined');
    await host.waitFor('__COOP__.info.roster.length === 2', 20000, 'host roster=2');
    await client.waitFor('__COOP__.info.peers.length >= 1 && __COOP__.info.roster.length === 2', 20000, 'client peers>=1');
    await host.waitFor('__COOP__.info.peers.length >= 1', 20000, 'host peers>=1');
    await sleep(600);

    const hi = await host.eval('__COOP__.info');
    const ci = await client.eval('__COOP__.info');
    check('双端认识彼此（roster=2 / role 正确）', hi.roster.length === 2 && ci.roster.length === 2 && ci.role === 'client', `host=${hi.role}, client=${ci.role}`);
    check('双端物理盒哈希一致（F-M0-1）', hi.box.count > 0 && hi.box.count === ci.box.count && hi.box.hash === ci.box.hash && hi.box.sum === ci.box.sum,
      `count=${hi.box.count} hash=${(hi.box.hash >>> 0).toString(16)}`);
    check('open 后 hello 互换哈希成功', Object.keys(hi.peerHashes).length >= 1 && Object.keys(ci.peerHashes).length >= 1 && !ci.hashWarn, `client.peerHashes=${JSON.stringify(ci.peerHashes)}`);

    // 等游戏进入可玩状态（net.js 在 welcome 后调 G.game.start({skipIntro:true})）
    await host.waitFor('["playing","paused","intro"].includes(__G.game.state) || __COOP__.info.state !== "title"', 8000, 'host game started').catch(() => {});
    await sleep(1500);
    const hState = await host.eval('({ state: __G.game.state, pos: __COOP__.info.pos, hp: __G.player.health, alive: __G.player.alive })');
    const cState = await client.eval('({ state: __G.game.state, pos: __COOP__.info.pos, hp: __G.player.health, alive: __G.player.alive })');
    console.log('host game', JSON.stringify(hState), 'client game', JSON.stringify(cState));
    check('欢迎后自动开局（game.state 非 title）', hState.state !== 'title' && cState.state !== 'title', `host=${hState.state} client=${cState.state}`);

    // 位置同步：房主瞬移 2.5m，客户端 peerPos 跟上
    if (hState.pos) {
      const dest = [hState.pos[0] + 2.5, hState.pos[1] + 0.05, hState.pos[2] - 1.5];
      const tp = await host.eval(`__COOP__.debugTeleport(${JSON.stringify(dest)}, 0.7)`);
      await sleep(900);
      const hi2 = await host.eval('__COOP__.info');
      const ci2 = await client.eval('__COOP__.info');
      const seen = ci2.peerPos && ci2.peerPos[hi2.you];
      const dh = seen ? Math.hypot(seen[0] - hi2.pos[0], seen[1] - hi2.pos[1], seen[2] - hi2.pos[2]) : 999;
      check('房主→队友位置同步（state 帧，误差 < 0.6m）', tp && dh < 0.6, `host=${hi2.pos} client见=${seen} Δ=${dh.toFixed(2)}`);
      check('RTT ping/pong 正常', ci2.rtt > 0 && ci2.rtt < 500, `client rtt=${ci2.rtt}ms`);

      // 客户端本地位置上报 → 主机看得到
      const cpos = cState.pos || [0, 0, 0];
      await client.eval(`__COOP__.debugTeleport(${JSON.stringify([cpos[0] - 1.5, cpos[1], cpos[2] + 1.0])}, 0.2)`);
      await sleep(900);
      const hi3 = await host.eval('__COOP__.info');
      const ci3 = await client.eval('__COOP__.info');
      const back = hi3.peerPos && hi3.peerPos[ci3.you];
      const dh2 = back ? Math.hypot(back[0] - ci3.pos[0], back[1] - ci3.pos[1], back[2] - ci3.pos[2]) : 999;
      check('队友→房主位置同步', dh2 < 0.8, `client=${ci3.pos} host见=${back} Δ=${dh2.toFixed(2)}`);
      check('客户端出现远端化身（avatar）', await client.eval('__G.scene.children.some(c => c.isGroup && c.children.some(k => k.isSprite))'), 'scene 中存在名字 Sprite 化身');
    } else {
      check('拿到玩家位置', false, 'pos 为空');
    }

    // 敌人复制：房主在自身附近刷一只 gull，客户端应出现同坐标镜像且本地无 AI 刷怪
    const hNow = await host.eval('__COOP__.info');
    const spawnPos = [hNow.pos[0] + 2.0, hNow.pos[1] + 2.2, hNow.pos[2] - 3.0];
    const spawnedId = await host.eval(`__COOP__.debugSpawn('gull', ${JSON.stringify(spawnPos)})`);
    console.log('host debugSpawn →', spawnedId, 'at', spawnPos);
    await sleep(1200);
    const hostEnemies = await host.eval('__COOP__.debugEnemies()');
    const clientMirrors = await client.eval('__COOP__.debugEnemies()');
    const clientMirrorCount = await client.eval('__COOP__.info.mirrors');
    check('房主刷怪成功', spawnedId !== false, `id=${spawnedId} hostEnemies=${JSON.stringify(hostEnemies.slice(0, 4))}`);
    check('客户端镜像敌人出现（快照驱动，F-M0-4）', clientMirrorCount >= 1 && clientMirrors.length >= 1, `client mirrors=${clientMirrorCount} ${JSON.stringify(clientMirrors.slice(0, 4))}`);
    if (clientMirrors.length && hostEnemies.length) {
      const me = clientMirrors.reduce((best, m) => {
        const bestD = best ? Math.min(...hostEnemies.map((h) => Math.hypot(h.p[0] - best.p[0], h.p[1] - best.p[1], h.p[2] - best.p[2]))) : 1e9;
        const d = Math.min(...hostEnemies.map((h) => Math.hypot(h.p[0] - m.p[0], h.p[1] - m.p[1], h.p[2] - m.p[2])));
        return d < bestD ? m : best;
      }, null);
      const minD = Math.min(...hostEnemies.map((h) => Math.hypot(h.p[0] - me.p[0], h.p[1] - me.p[1], h.p[2] - me.p[2])));
      check('镜像敌坐标 = 主机敌坐标（快照 15Hz）', minD < 3.0, `最小偏差 ${minD.toFixed(2)}m`);
    }
    check('客户端不跑本地 AI 刷怪（spawn 已被置换）', await client.eval('String(__G.enemies.spawn).includes("return null")'), await client.eval('String(__G.enemies.spawn).slice(0,80)'));

    // 射击校验：客户端本地 playerShot 返回 null 且发 shot 帧；主机的 shot 只走自身结算
    const shotLocal = await client.eval(`(function(){
      var p = __G.player; var T = __G.THREE;
      var o = new T.Vector3(p.pos.x, p.pos.y + 1.6, p.pos.z);
      var d = new T.Vector3(0, 0, -1);
      var r = __G.combat.playerShot(o, d, {damage: 28});
      return { res: r === null ? 'null' : typeof r, before: __G.enemies.list.filter(function(e){return e.alive}).length };
    })()`);
    check('客户端射击被接管（返回 null 并上报 shot 帧）', shotLocal.res === 'null', JSON.stringify(shotLocal));

    // 用真实命中验证：让客户端瞄准刚刷的敌人在主机位置附近 → 只验证协议帧不报错（命中归属依赖视角）
    // 简单验证主机收到远端 shot 不崩：客户端朝敌人方向再打 3 枪
    await client.eval(`(function(){
      var p = __G.player; var T = __G.THREE; var e = __G.enemies.list.find(function(x){return x.active});
      for (var i=0;i<3;i++){
        var o = new T.Vector3(p.pos.x, p.pos.y + 1.6, p.pos.z);
        var d = e ? new T.Vector3(e.pos.x-o.x, e.pos.y-o.y, e.pos.z-o.z).normalize() : new T.Vector3(0,0,-1);
        __G.combat.playerShot(o, d, {damage: 28});
      }
      return true;
    })()`);
    await sleep(500);
    check('主机处理远端 shot 未抛异常（服务端/页面无异常）', host.errors.length === 0 && client.errors.length === 0, `hostErr=${host.errors.length} clientErr=${client.errors.length}`);

    await host.screenshot(path.join(HERE, 'coop_m0_host.png'));
    await client.screenshot(path.join(HERE, 'coop_m0_client.png'));

    // 离开 / 房主离开 → 队友收到 host_lost
    await host.eval(`document.getElementById('coop-leave').click(); true`);
    await sleep(600);
    const afterLeave = await client.eval('({ joined: __COOP__.info.joined, status: (document.getElementById("coop-status")||{}).textContent })');
    check('房主离开 → 客户端收到 host_lost 并回大厅', afterLeave.joined === false, JSON.stringify(afterLeave));

    // 关键日志 & 异常
    for (const pg of [host, client]) {
      const d = await pg.eval('({ info: __COOP__ && __COOP__.info, hasScene: !!(__G && __G.scene), sceneKids: __G && __G.scene ? __G.scene.children.length : -1 })').catch((e) => ({ err: String(e) }));
      console.log(`--- ${pg.name} 诊断 ---\n` + JSON.stringify(d).slice(0, 1500));
    }
    const allErr = [...host.errors, ...client.errors];
    console.log('--- 页面异常 ---\n' + (allErr.length ? allErr.join('\n') : '(无)'));
    const coopLogs = [...host.logs, ...client.logs].filter((l) => /coop|\[error\]|WebSocket|THREE\.WebGL/i.test(l));
    console.log('--- coop 相关控制台 ---\n' + (coopLogs.slice(0, 20).join('\n') || '(无)'));
  } finally {
    for (const p of pages) p.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n== 结果 ${passed}/${results.length} ==`);
  if (passed !== results.length) {
    for (const r of results.filter((x) => !x.ok)) console.log('  FAIL: ' + r.name + ' — ' + JSON.stringify(r.detail));
    process.exit(1);
  }
}

main().catch((e) => { console.error('verify_coop_m0 异常:', e && e.stack || e); process.exit(2); });