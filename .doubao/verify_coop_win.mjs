#!/usr/bin/env node
/**
 * Saltline Coop 胜利链路联调（F-M1-2 验收）：3 继电器 → 全员进圈撤离 → 结算 win 广播 → 排行榜落库
 * 用法：node .doubao/verify_coop_win.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9335;
const BASE = process.env.COOP_BASE || 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
}
class Page {
  constructor(wsUrl, name) {
    this.name = name; this.ws = new WebSocket(wsUrl); this.seq = 0; this.pending = new Map(); this.errors = [];
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result);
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
  close() { try { this.ws.close(); } catch {} }
}
async function fetchJson(url, timeoutMs = 1500) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); }
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'coop-edge-win-'));
  const proc = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    '--window-size=1280,760', '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--mute-audio', 'about:blank',
  ], { stdio: 'ignore' });
  const pages = [];
  try {
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) { try { ver = await fetchJson(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(250); } }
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
      pages.push(page); await page.ready;
      await page.call('Runtime.enable'); await page.call('Page.enable');
      await page.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
      return page;
    }
    const host = await newPage(`${BASE}/game/index.html?name=WinHost&q=low`, 'host');
    await host.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, '__ready');
    await host.eval(`document.getElementById('coop-go').click(); true`);
    await host.waitFor('__COOP__.info.joined && __COOP__.info.role === "host"', 15000, 'host joined');
    const room = await host.eval('__COOP__.info.code');
    console.log('房间码', room);
    const client = await newPage(`${BASE}/game/index.html?room=${room}&name=WinPeer&q=low`, 'client');
    await client.waitFor('window.__ready === true && !!window.__COOP__ && __COOP__.info.joined', 90000, 'client joined');
    await host.waitFor('__COOP__.info.roster.length === 2', 20000, 'roster 2');
    await client.eval(`document.getElementById('coop-ready').click(); true`);
    await host.waitFor('__COOP__.info.phase === "playing"', 15000, 'host playing');
    await client.waitFor('__COOP__.info.phase === "playing"', 15000, 'client playing');
    await sleep(600);

    const ext = await host.eval('({ p: [__G.level.extraction.pos.x, __G.level.extraction.pos.y, __G.level.extraction.pos.z], r: __G.level.extraction.radius || 2.5 })');
    console.log('撤离圈', JSON.stringify(ext));

    // 切完 3 个继电器（主机 debugCut 三次）
    await host.eval('__G.game.debugCut(); __G.game.debugCut(); __G.game.debugCut(); true');
    try {
      await Promise.all([
        host.waitFor('__COOP__.info.run && __COOP__.info.run.allCut === true && __COOP__.info.run.cut === 3', 5000, 'host allCut'),
        client.waitFor('__COOP__.info.run && __COOP__.info.run.allCut === true && __COOP__.info.run.cut === 3', 5000, 'client allCut'),
      ]);
      check('切完 3 个继电器：双端 run.cut=3 / allCut=true', true, JSON.stringify(await client.eval('__COOP__.info.run')));
    } catch (e) { check('切完 3 个继电器：双端 run.cut=3 / allCut=true', false, e.message); }

    // 只有主机进圈（在撤离圈 ± 偏移）：应被拦下，不能单人撤离
    await host.call('Page.bringToFront');
    await host.eval(`__COOP__.debugTeleport(${JSON.stringify([ext.p[0] + 0.5, ext.p[1] + 0.05, ext.p[2] + 0.5])}, 0); true`);
    await sleep(2600);
    const solo = await Promise.all([
      host.eval('({ shown: __COOP__.info.resultShown, state: __G.game.state, mission: __COOP__.info.mission })'),
      client.eval('({ shown: __COOP__.info.resultShown, state: __G.game.state, mission: __COOP__.info.mission })'),
    ]);
    check('全员进圈前单人进圈不触发撤离（主机仍 playing、无结算）', solo[0].shown === false && solo[1].shown === false && solo[0].state === 'playing' && solo[1].state === 'playing', JSON.stringify(solo));

    // 队友也进圈 → 全员到齐 → 撤离成功 → 双端 win 结算
    await client.eval(`__COOP__.debugTeleport(${JSON.stringify([ext.p[0] - 0.5, ext.p[1] + 0.05, ext.p[2] + 0.4])}, 0); true`);
    // 无头浏览器里新开的标签页会进入后台（rAF 暂停，主机游戏循环不跑）→ 把主机页切到前台模拟真实房主可见状态
    await host.call('Page.bringToFront');
    let winOk = false;
    try {
      await Promise.all([
        host.waitFor('__COOP__.info.resultShown && __COOP__.info.lastResult && __COOP__.info.lastResult.outcome === "win"', 12000, 'host win'),
        client.waitFor('__COOP__.info.resultShown && __COOP__.info.lastResult && __COOP__.info.lastResult.outcome === "win"', 12000, 'client win'),
      ]);
      winOk = true;
    } catch (e) { console.log('  (wait)', e.message); }
    const wr = await Promise.all([host.eval('__COOP__.info.lastResult'), client.eval('__COOP__.info.lastResult')]);
    check('全员进圈 → 撤离成功，双端收到 win 结算（relays=3 / score>0 / party=2）',
      winOk && wr[0] && wr[1] && wr[0].outcome === 'win' && wr[1].outcome === 'win' && wr[0].relays === 3 && wr[0].score > 0 && (wr[0].party || []).length === 2,
      JSON.stringify(wr[0]));

    // 排行榜 / 战绩接口能查到这场
    await sleep(1200);
    let lbOk = false, lbDetail = '';
    try {
      const lb = await fetchJson(`${BASE}/api/coop/leaderboard?limit=10`);
      const rows = (lb && lb.data && lb.data.recent) || [];
      const hit = rows.find((r) => r.room_code === room && r.outcome === 'win');
      lbOk = !!hit;
      lbDetail = JSON.stringify(rows.slice(0, 2));
    } catch (e) { lbDetail = String(e.message); }
    check('结算已落库：排行榜接口查到本房间 win 记录', lbOk, lbDetail);

    const errs = [...host.errors, ...client.errors];
    check('双端页面无 JS 异常', errs.length === 0, errs.slice(0, 2).join(' || '));
  } finally {
    for (const p of pages) p.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n== WIN 结果 ${passed}/${results.length} ==`);
  if (passed !== results.length) process.exit(1);
}
main().catch((e) => { console.error('verify_coop_win 异常:', e && e.stack || e); process.exit(2); });