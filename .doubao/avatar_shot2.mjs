#!/usr/bin/env node
/**
 * 远端队友化身（新骨骼 + viewmodel 克隆 + 中文界面）多姿态验收：
 * 站姿正面 / 侧面 / 背面 / 行走 / 蹲姿 / 开镜 / 腾空。
 * 用法：node .doubao/avatar_shot2.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9345;
const BASE = process.env.COOP_BASE || 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(wsUrl, name) {
    this.name = name; this.ws = new WebSocket(wsUrl); this.seq = 0; this.pending = new Map(); this.errors = []; this.logs = [];
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails || {};
        this.errors.push((d.exception && d.exception.description || d.text || 'exception').slice(0, 400));
      } else if (m.method === 'Runtime.consoleAPICalled') {
        const text = (m.params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' ');
        this.logs.push(`[${m.params.type}] ${text}`.slice(0, 300));
      }
    };
  }
  call(method, params = {}, timeoutMs = 20000) {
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
  async waitFor(expr, timeoutMs = 60000, label = expr) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try { if (await this.eval(expr)) return true; } catch {}
      await sleep(250);
    }
    throw new Error(`${this.name} waitFor 超时: ${label}`);
  }
  async shot(file) {
    try { await this.call('Page.bringToFront'); } catch {}
    const r = await this.call('Page.captureScreenshot', { format: 'png', fromSurface: true }, 90000);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('  screenshot ->', path.basename(file));
  }
  close() { try { this.ws.close(); } catch {} }
}
async function fetchJson(url) { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 1000); try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); } }

async function main() {
  if (!fs.existsSync(EDGE)) throw new Error('未找到 Edge: ' + EDGE);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar2-edge-'));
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
      for (let i = 0; i < 40 && !target; i++) { const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`); target = list.find((t) => t.id === info.id); if (!target) await sleep(150); }
      const page = new Page(target.webSocketDebuggerUrl, name);
      pages.push(page);
      await page.ready; await page.call('Runtime.enable'); await page.call('Page.enable');
      await page.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
      return page;
    }
    const host = await newPage(`${BASE}/?name=HostA&q=low`, 'host');
    await host.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, 'host ready');
    await host.eval(`document.getElementById('coop-go').click(); true`);
    await host.waitFor('__COOP__.info.joined && __COOP__.info.role === "host"', 15000, 'host joined');
    const room = await host.eval('__COOP__.info.code');
    console.log('room =', room);
    const client = await newPage(`${BASE}/?room=${room}&name=PeerB&q=low`, 'client');
    await client.waitFor('window.__ready === true && !!window.__COOP__ && __COOP__.info.joined', 90000, 'client joined');
    await host.waitFor('__COOP__.info.roster.length === 2 && __COOP__.info.peers.length >= 1', 20000, 'roster 2');
    await host.waitFor('["playing","paused"].includes(__G.game.state)', 20000, 'host playing').catch(() => {});
    await sleep(1500);
    const h0 = await host.eval('({ pos: __COOP__.info.pos })');
    const bx = h0.pos[0], by = h0.pos[1], bz = h0.pos[2];
    await host.eval(`window.__dbgLight = new __G.THREE.PointLight(0xfff0dc, 12, 10, 2); __G.scene.add(window.__dbgLight); true`);
    const setLight = (lx, ly, lz) => host.eval(`window.__dbgLight.position.set(${lx}, ${ly}, ${lz}); true`);
    await host.eval(`__COOP__.debugTeleport([${bx}, ${by}, ${bz}], Math.PI / 2); __G.player.pitch = -0.16; true`);

    // 1) 正面站姿
    await client.eval(`__COOP__.debugTeleport([${bx - 2.3}, ${by}, ${bz}], -Math.PI / 2); true`);
    await setLight(bx - 1.2, 2.3, bz + 0.6);
    await sleep(1400);
    await host.shot(path.join(HERE, 'avatar2_front.png'));

    // 2) 侧前 3/4
    await client.eval(`__COOP__.debugTeleport([${bx - 1.7}, ${by}, ${bz + 1.5}], Math.atan2(-1.7, 1.5)); true`);
    await setLight(bx - 1.0, 2.3, bz + 1.2);
    await sleep(1300);
    await host.shot(path.join(HERE, 'avatar2_side.png'));

    // 3) 背面
    await client.eval(`__COOP__.debugTeleport([${bx - 2.2}, ${by}, ${bz - 0.3}], Math.PI / 2); true`);
    await setLight(bx - 1.0, 2.3, bz - 0.3);
    await sleep(1300);
    await host.shot(path.join(HERE, 'avatar2_back.png'));

    // 4) 行走中（侧视，来回跑动保持高速步态）
    await client.eval(`__COOP__.debugTeleport([${bx - 2.4}, ${by}, ${bz}], 0); true`);
    await setLight(bx - 1.0, 2.3, bz + 1.0);
    await sleep(400);
    {
      const t0 = Date.now(); let k = 0;
      while (Date.now() - t0 < 1500) {
        const z = bz + 0.8 * Math.sin(k * 0.55);
        await client.eval(`__COOP__.debugTeleport([${bx - 2.4}, ${by}, ${z}], 0); true`).catch(() => {});
        k++; await sleep(45);
      }
    }
    const walker = setInterval(() => {
      const z = bz + 0.8 * Math.sin(Date.now() / 170);
      client.eval(`__COOP__.debugTeleport([${bx - 2.4}, ${by}, ${z}], 0); true`).catch(() => {});
    }, 45);
    await host.shot(path.join(HERE, 'avatar2_walk.png'));
    clearInterval(walker);

    // 5) 蹲姿
    await client.eval(`__COOP__.debugTeleport([${bx - 2.1}, ${by}, ${bz}], -Math.PI / 2); Object.defineProperty(__G.player, 'crouching', { get: () => true, set: () => {}, configurable: true }); __COOP__.debugTeleport([${bx - 2.1}, ${by}, ${bz}], -Math.PI / 2); true`);
    await setLight(bx - 1.1, 2.3, bz + 0.5);
    await sleep(1300);
    await host.shot(path.join(HERE, 'avatar2_crouch.png'));
    await client.eval(`delete __G.player.crouching; true`).catch(() => {});

    // 6) 开镜（ADS 旗标）
    await client.eval(`Object.defineProperty(__G.player, 'ads', { get: () => 1, set: () => {}, configurable: true }); __COOP__.debugTeleport([${bx - 2.1}, ${by}, ${bz}], -Math.PI / 2); true`);
    await setLight(bx - 1.1, 2.3, bz + 0.5);
    await sleep(1500);
    await host.shot(path.join(HERE, 'avatar2_ads.png'));
    await client.eval(`delete __G.player.ads; true`).catch(() => {});

    // 7) 腾空收腿（侧视，连续上下抖动采样保持 airborne）
    await client.eval(`__COOP__.debugTeleport([${bx - 2.6}, ${by}, ${bz + 0.2}], 0); true`);
    await host.eval(`__G.player.pitch = -0.05; true`);
    await setLight(bx - 1.2, 2.4, bz + 0.8);
    await sleep(500);
    let flip = 0;
    const jumper = setInterval(() => {
      const y = by + (flip++ % 2 ? 0.40 : 0.26);
      client.eval(`__COOP__.debugTeleport([${bx - 2.6}, ${y}, ${bz + 0.2}], 0); true`).catch(() => {});
    }, 45);
    await sleep(700);
    await host.shot(path.join(HERE, 'avatar2_jump.png'));
    clearInterval(jumper);
    await sleep(1200);
    await client.eval(`__COOP__.debugTeleport([${bx - 2.6}, ${by}, ${bz}], 0); true`);

    console.log('host text sample:', JSON.stringify(await host.eval(`(function(){var m=document.querySelector('.menu');var out={screen:m&&m.dataset.screen,title:(m&&m.querySelector('.m-word')||{}).textContent, deploy:(m&&m.querySelector('[data-act=deploy]')||{}).textContent, obj:((document.querySelector('.h-obj')||{}).innerText||'').slice(0,80), hud:((document.querySelector('.cp-h')||{}).textContent||'')};return out;})()`)));
    console.log('host errors:', host.errors.length ? host.errors.join('\n') : '(无)');
    console.log('client errors:', client.errors.length ? client.errors.join('\n') : '(无)');
    const warn = [...host.logs, ...client.logs].filter((l) => /ensureAvatar|viewmodel|\[error\]|warn/i.test(l));
    console.log('coop logs:', warn.length ? warn.slice(0, 12).join('\n') : '(无)');
  } finally {
    for (const p of pages) p.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}
main().catch((e) => { console.error('avatar_shot2 异常:', e && e.stack || e); process.exit(2); });