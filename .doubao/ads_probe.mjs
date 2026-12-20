#!/usr/bin/env node
/** ADS 右键开镜探针：headless Edge 加载页面 → 建房开局 → 派发右键按下/抬起 → 读取 input.ads/player.ads/fov */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9337;
const BASE = 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(wsUrl, name) {
    this.name = name; this.ws = new WebSocket(wsUrl); this.seq = 0; this.pending = new Map(); this.errors = []; this.logs = [];
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); }
      else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; this.errors.push((d.exception && d.exception.description || d.text || 'exception').slice(0, 400)); }
      else if (m.method === 'Runtime.consoleAPICalled') { const text = (m.params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' '); this.logs.push(`[${m.params.type}] ${text}`.slice(0, 300)); }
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
  async waitFor(expr, timeoutMs = 60000, label = expr) { const t0 = Date.now(); while (Date.now() - t0 < timeoutMs) { try { if (await this.eval(expr)) return true; } catch {} await sleep(250); } throw new Error(`${this.name} waitFor 超时: ${label}`); }
  async shot(file) { try { await this.call('Page.bringToFront'); } catch {} const r = await this.call('Page.captureScreenshot', { format: 'png', fromSurface: true }, 90000); fs.writeFileSync(file, Buffer.from(r.data, 'base64')); console.log('shot ->', path.basename(file)); }
  close() { try { this.ws.close(); } catch {} }
}
async function fetchJson(url) { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 1000); try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); } }

const snap = `(function(){var G=__G; return {
  mode: G.input.mode, locked: G.input.locked, adsInput: G.input.ads, fireInput: G.input.fire,
  pAds: G.player.ads, pBaseFov: G.player.baseFov, pEnabled: G.player.enabled, alive: G.player.alive,
  camFov: G.camera.fov, viewFov: G.viewCamera ? G.viewCamera.fov : null, postAds: G.render && G.render.post ? G.render.post.ads : null,
  weapon: G.weapon && G.weapon.name ? {name:G.weapon.name, ads:G.weapon.ads, state:G.weapon.state, ammo:G.weapon.ammo} : null,
  state: G.game.state, playing: !!G.input
};})()`;

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-edge-'));
  const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,760', '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
  const pages = [];
  try {
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) { try { ver = await fetchJson(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(250); } }
    if (!ver) throw new Error('Edge 调试端口未就绪');
    const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BASE + '/?name=AdsProbe&q=low')}`, { method: 'PUT' });
    const info = await r.json();
    let target = null;
    for (let i = 0; i < 40 && !target; i++) { const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`); target = list.find((t) => t.id === info.id); if (!target) await sleep(150); }
    const page = new Page(target.webSocketDebuggerUrl, 'p'); pages.push(page);
    await page.ready; await page.call('Runtime.enable'); await page.call('Page.enable');
    await page.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
    await page.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, 'ready');
    await page.eval(`document.getElementById('coop-go').click(); true`);
    await page.waitFor('__COOP__.info.joined', 15000, 'joined');
    await page.waitFor('["playing","paused"].includes(__G.game.state)', 20000, 'playing').catch(() => {});
    await sleep(1500);
    console.log('init ', JSON.stringify(await page.eval(snap)));
    // 派发右键按下
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 380 });
    await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 380, button: 'right', buttons: 2, clickCount: 1 });
    await sleep(150);
    console.log('right down+150ms', JSON.stringify(await page.eval(snap)));
    await sleep(1000);
    console.log('right held+1150ms', JSON.stringify(await page.eval(snap)));
    await page.shot(path.join(HERE, 'ads_hold.png'));
    await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 380, button: 'right', buttons: 0, clickCount: 1 });
    await sleep(1000);
    console.log('right up+1000ms', JSON.stringify(await page.eval(snap)));
    // 第二次：已锁定后再次按住右键
    await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 380, button: 'right', buttons: 2, clickCount: 1 });
    await sleep(200);
    console.log('2nd right down+200ms', JSON.stringify(await page.eval(snap)));
    await sleep(900);
    console.log('2nd right held+1100ms', JSON.stringify(await page.eval(snap)));
    await page.shot(path.join(HERE, 'ads_hold2.png'));
    await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 380, button: 'right', buttons: 0, clickCount: 1 });
    await sleep(900);
    console.log('2nd right up+900ms', JSON.stringify(await page.eval(snap)));
    await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 380, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(150);
    console.log('left down+150ms', JSON.stringify(await page.eval(snap)));
    await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 380, button: 'left', buttons: 0, clickCount: 1 });
    console.log('errors:', page.errors.length ? page.errors.join('\n') : '(无)');
    const logs = page.logs.filter((l) => /ads|scope|error|warn/i.test(l));
    console.log('logs:', logs.length ? logs.slice(0, 20).join('\n') : '(无)');
  } finally {
    for (const p of pages) p.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}
main().catch((e) => { console.error('ads_probe 异常:', e && e.stack || e); process.exit(2); });