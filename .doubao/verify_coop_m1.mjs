#!/usr/bin/env node
/**
 * Saltline Coop M1/M2 无头浏览器联调（headless Edge + CDP，双页签）
 * 覆盖：自动开局/人数平衡、继电器同步（主机直接切 + 队友代理切）、倒地→救援4s→40血、
 *       全员倒地失败+结算广播、结算后返回大厅的房间列表。
 * 用法：node .doubao/verify_coop_m1.mjs   （需要 typephp 容器在跑）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9334;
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
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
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
      this.pending.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  }
  async waitFor(expr, timeoutMs = 30000, label = expr) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try { if (await this.eval(expr)) return true; } catch {}
      await sleep(200);
    }
    throw new Error(`${this.name} waitFor 超时: ${label}`);
  }
  async screenshot(file) {
    try {
      const r = await this.call('Page.captureScreenshot', { format: 'png', fromSurface: true }, 45000);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    } catch {}
  }
  close() { try { this.ws.close(); } catch {} }
}

async function fetchJson(url, timeoutMs = 1200) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); }
}

async function main() {
  if (!fs.existsSync(EDGE)) throw new Error('未找到 Edge: ' + EDGE);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'coop-edge-m1-'));
  const args = [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    '--window-size=1280,760', '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--mute-audio', 'about:blank',
  ];
  const proc = spawn(EDGE, args, { stdio: 'ignore' });
  const pages = [];
  try {
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) {
      try { ver = await fetchJson(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(250); }
    }
    if (!ver) throw new Error('Edge 调试端口未就绪');

    async function newPage(url, name) {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
      const info = await r.json();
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
    await host.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, '__ready');
    // 大厅列表已渲染（无房间或已有）
    const lobbyRendered = await host.eval('!!document.getElementById("coop-lobby") && typeof __COOP__.info.lobby === "object"');
    check('大厅 DOM 存在且已拉取房间列表（F-M1-1）', lobbyRendered, await host.eval('document.getElementById("coop-lobby").innerText.slice(0,80)'));

    await host.eval(`document.getElementById('coop-go').click(); true`);
    await host.waitFor('__COOP__.info.joined && __COOP__.info.role === "host"', 15000, 'host joined');
    const room = await host.eval('__COOP__.info.code');
    console.log('房间码', room);

    const client = await newPage(`${BASE}/game/index.html?room=${room}&name=PeerB&q=low`, 'client');
    await client.waitFor('window.__ready === true && !!window.__COOP__ && __COOP__.info.joined', 90000, 'client joined');
    await host.waitFor('__COOP__.info.roster.length === 2', 20000, 'roster 2');
    await client.waitFor('__COOP__.info.roster.length === 2', 20000, 'client roster 2');

    // 客户端点「准备」→ 主机检测全员就绪自动 start → 双端 phase=playing
    await client.eval(`document.getElementById('coop-ready').click(); true`);
    await host.waitFor('__COOP__.info.phase === "playing"', 15000, 'host phase playing');
    await client.waitFor('__COOP__.info.phase === "playing"', 15000, 'client phase playing');
    await sleep(800);
    const st = await Promise.all([host.eval('__COOP__.info'), client.eval('__COOP__.info')]);
    check('全员就绪自动开局：双端 phase=playing / game.state=playing', st[0].phase === 'playing' && st[1].phase === 'playing' && st[0].state === 'playing' && st[1].state === 'playing', `${st[0].phase}/${st[0].state} ${st[1].phase}/${st[1].state}`);

    // F-M1-5 人数平衡（2 人档：maxAlive 12 / waves×1.4 / tokens 3）
    const bal = await host.eval('({ flow: __G.game.flow, tune: __G.enemies.debug && __G.enemies.debug.tune ? { maxTokens: __G.enemies.debug.tune.maxTokens, maxTokensCrowd: __G.enemies.debug.tune.maxTokensCrowd } : null })');
    check('人数平衡（2 人档）：maxAlive=12 / waves×1.4 / maxTokens=3', bal.flow && bal.flow.maxAlive === 12 && bal.flow.waves && bal.flow.waves[0].gull === 4 && bal.flow.waves[0].hound === 1 && bal.flow.waves[2].gull === 6 && bal.tune && bal.tune.maxTokens === 3 && bal.tune.maxTokensCrowd === 4, JSON.stringify(bal));

    // HUD 存在
    const hudOk = await host.eval('!!document.querySelector("#coop-hud.on") && document.querySelectorAll("#coop-hud .cp-t").length === 2 && !!document.getElementById("coop-markers")');
    check('HUD 队伍面板（2 人）/ 队友标记层已渲染（F-M1-4）', hudOk);

    // 任务同步 1：主机直接 debugCut（继电器 0）→ 客户端 run.cut 跟上
    await host.eval('__G.game.debugCut(); true');
    try {
      await client.waitFor('__COOP__.info.run && __COOP__.info.run.cut >= 1', 4000, 'client cut 1');
      check('主机切继电器 → 客户端继电器进度同步（cut=1）', true, JSON.stringify(await client.eval('__COOP__.info.run')));
    } catch (e) {
      check('主机切继电器 → 客户端继电器进度同步（cut=1）', false, String(e.message));
    }
    const cutHud = await Promise.all([host.eval('__COOP__.info.run.cut'), client.eval('__COOP__.info.run.cut')]);
    check('双端 mission.cut 一致（=1）', cutHud[0] === 1 && cutHud[1] === 1, JSON.stringify(cutHud));

    // 任务同步 2：队友代理切割（F-M1-2）：客户端瞬移到 relay 1 并按住 interact → 主机聚合进度完成第 2 个继电器
    const relayPos = await host.eval('__COOP__.debugRelayPos(1)');
    console.log('relay#1 位置', JSON.stringify(relayPos));
    if (relayPos) {
      await client.eval(`__COOP__.debugTeleport(${JSON.stringify([relayPos[0], relayPos[1], relayPos[2] + 0.8])}, 0); window.__origDown = window.__origDown || __G.input.down; __G.input.down = function(k){ return k === 'interact' ? true : __origDown.call(__G.input, k); }; true`);
      await sleep(600);
      // 客户端自己的切割交互在 net.js 里被禁用（输入拦截）→ 由 cut_hold 上报主机代理；等主机 cut=2
      let okProxy = false;
      try {
        await host.waitFor('__COOP__.info.run.cut >= 2', 6000, 'host proxy cut 2');
        await client.waitFor('__COOP__.info.run.cut >= 2', 4000, 'client cut 2');
        okProxy = true;
      } catch {}
      await client.eval('if (window.__origDown) { __G.input.down = __origDown; } true');
      const c2 = await Promise.all([host.eval('__COOP__.info.run.cut'), client.eval('__COOP__.info.run.cut')]);
      check('队友靠近继电器按住 F → 主机聚合进度切掉第 2 个继电器并同步（cut=2）', okProxy && c2[0] === 2 && c2[1] === 2, JSON.stringify(c2));
    } else {
      check('队友代理切割', false, 'debugRelayPos(1) 为空');
    }

    // 断线重连（F-M2-2）：客户端主动断 socket → 1s 退避重连 → rejoin + resync 拿回任务状态
    const uidBefore = await client.eval('__COOP__.info.uid');
    await client.eval('__COOP__.debugDropSocket(); true');
    await client.waitFor('!__COOP__.info.joined', 4000, 'client dropped');
    let reconnected = false;
    try {
      await client.waitFor('__COOP__.info.joined && __COOP__.info.uid === ' + JSON.stringify(uidBefore) + ' && __COOP__.info.phase === "playing"', 9000, 'client reconnected');
      reconnected = true;
    } catch (e) { console.log('  (wait)', e.message); }
    await sleep(800);
    const afterRe = await client.eval('({ joined: __COOP__.info.joined, uid: __COOP__.info.uid, role: __COOP__.info.role, cut: __COOP__.info.run && __COOP__.info.run.cut, roster: __COOP__.info.roster.length, state: __COOP__.info.state })');
    check('客户端断线 → 1s 退避自动重连（同 uid 回房）+ resync 恢复任务进度（cut=2）', reconnected && afterRe.joined && afterRe.uid === uidBefore && afterRe.cut === 2 && afterRe.roster === 2 && afterRe.state === 'playing', JSON.stringify(afterRe));
    await host.waitFor('__COOP__.info.roster.length === 2 && __COOP__.info.roster.every(p => p.online)', 5000, 'host roster online').then(() => check('主机侧队友重连后 roster 在线数恢复 2/2', true)).catch((e) => check('主机侧队友重连后 roster 在线数恢复 2/2', false, e.message));

    // 倒地：客户端受致命伤 → selfDown（未触发原版 dead/complete），主机看到 p2 down
    const cHpBefore = await client.eval('__G.player.health');
    await client.eval('__COOP__.debugHurt(999); true');
    await sleep(400);
    const cDown = await client.eval('({ down: __COOP__.info.selfDown, dead: __COOP__.info.selfDead, state: __G.game.state, hp: __G.player.health, alive: __G.player.alive })');
    check('客户端致命伤 → 倒地（selfDown，原版未进 dead，hp=0）', cDown.down === true && cDown.dead === false && cDown.state === 'playing' && cDown.hp === 0 && cDown.alive === true, JSON.stringify(cDown));
    try {
      await host.waitFor('__COOP__.info.down.some(d => d.pid === "p2" && d.down)', 3000, 'host sees p2 down');
      check('主机收到队友倒地状态', true, JSON.stringify(await host.eval('__COOP__.info.down')));
    } catch (e) { check('主机收到队友倒地状态', false, e.message); }
    // 倒地不能开枪
    const downShot = await client.eval(`(function(){ var p=__G.player,T=__G.THREE; return __G.combat.playerShot(new T.Vector3(p.pos.x,p.pos.y+1.6,p.pos.z), new T.Vector3(0,0,-1), {}) === null; })()`);
    check('倒地时无法开枪（playerShot 返回 null）', downShot === true);
    // 倒地 HUD
    const downHud = await client.eval('document.getElementById("coop-down").className.includes("on") && document.getElementById("coop-down").textContent.includes("倒地")');
    check('倒地提示 HUD 显示（F-M1-3）', downHud === true, await client.eval('document.getElementById("coop-down").textContent'));

    // 救援：主机瞬移到客户端旁边并按住 interact → 4s 救起，客户端回 40 血
    const cPos = await client.eval('__COOP__.info.pos');
    await host.eval(`__COOP__.debugTeleport(${JSON.stringify([cPos[0] + 1.2, cPos[1], cPos[2] + 0.6])}, 0); window.__origDownH = window.__origDownH || __G.input.down; __G.input.down = function(k){ return k === 'interact' ? true : __origDownH.call(__G.input, k); }; true`);
    const tRev0 = Date.now();
    let revived = false;
    try {
      await client.waitFor('!__COOP__.info.selfDown && __G.player.health >= 40', 8000, 'client revived');
      revived = true;
    } catch {}
    const revMs = Date.now() - tRev0;
    await host.eval('if (window.__origDownH) { __G.input.down = __origDownH; } true');
    const cAfter = await client.eval('({ hp: __G.player.health, alive: __G.player.alive, down: __COOP__.info.selfDown })');
    check('队友靠近按住 F 约 4s → 救起回 40 血（F-M1-3）', revived && cAfter.hp >= 40 && cAfter.hp <= 45 && cAfter.down === false && revMs >= 3200 && revMs <= 6500, `hp=${cAfter.hp} ms=${revMs}`);

    // 全员倒地 → 失败 → 结果广播（F-M1-3 + F-M1-2 评分）
    await client.eval('__COOP__.debugHurt(999); true');
    await host.eval('__COOP__.debugHurt(999); true');
    let failed = false;
    try {
      await Promise.all([
        host.waitFor('__COOP__.info.resultShown && __COOP__.info.lastResult && __COOP__.info.lastResult.outcome === "fail"', 8000, 'host fail result'),
        client.waitFor('__COOP__.info.resultShown && __COOP__.info.lastResult && __COOP__.info.lastResult.outcome === "fail"', 8000, 'client fail result'),
      ]);
      failed = true;
    } catch (e) { console.log('  (wait)', e.message); }
    const res = await Promise.all([host.eval('__COOP__.info.lastResult'), client.eval('__COOP__.info.lastResult')]);
    check('全员倒地 → 失败结算广播双端一致（outcome=fail / relays=2 / party=2）',
      failed && res[0] && res[1] && res[0].outcome === 'fail' && res[1].outcome === 'fail' && res[0].relays === 2 && res[1].relays === 2 && (res[0].party || []).length === 2,
      JSON.stringify(res[0]));
    const overlay = await client.eval('document.getElementById("coop-result").className.includes("on") && document.getElementById("coop-result").innerText.includes("结算")');
    check('结算弹层显示（结果/用时/继电器/得分/队员）', overlay === true, await client.eval('document.getElementById("coop-result").innerText.replace(/\\n/g," | ").slice(0,160)'));

    await host.screenshot(path.join(HERE, 'coop_m1_host.png'));
    await client.screenshot(path.join(HERE, 'coop_m1_client.png'));

    // 返回大厅 → 房间列表出现当前房间
    await client.eval(`document.querySelector('#coop-result [data-act="lobby"]').click(); true`);
    await client.waitFor('!__COOP__.info.joined', 5000, 'client lobby');
    await sleep(800);
    const lobby = await client.eval('({ joined: __COOP__.info.joined, rows: document.querySelectorAll("#coop-lobby .cp-rm").length, text: document.getElementById("coop-lobby").innerText.replace(/\\n/g," | ").slice(0,140) })');
    check('结算后「返回大厅」→ 拉取房间列表并显示房间（F-M1-1/M2-2）', lobby.joined === false && lobby.rows >= 1, JSON.stringify(lobby));

    const errs = [...host.errors, ...client.errors];
    check('双端页面无 JS 异常', errs.length === 0, errs.slice(0, 3).join(' || ').slice(0, 300));
  } finally {
    for (const p of pages) p.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n== M1 结果 ${passed}/${results.length} ==`);
  if (passed !== results.length) {
    for (const r of results.filter((x) => !x.ok)) console.log('  FAIL: ' + r.name + ' — ' + JSON.stringify(r.detail));
    process.exit(1);
  }
}

main().catch((e) => { console.error('verify_coop_m1 异常:', e && e.stack || e); process.exit(2); });