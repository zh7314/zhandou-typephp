#!/usr/bin/env node
/** 右键点按切换开镜探针：第一次右键→开镜且松手保持；第二次右键→关镜；第三次→再开镜 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9338;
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
  state: G.game.state, mode: G.input.mode, locked: G.input.locked,
  adsInput: G.input.ads, adsDown: G.input.down('ads'), fireInput: G.input.fire,
  pAds: +(G.player.ads || 0).toFixed(3), fov: +G.camera.fov.toFixed(1), viewFov: G.viewCamera ? +G.viewCamera.fov.toFixed(1) : null
};})()`;

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adstoggle-edge-'));
  const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,760', '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
  const pages = [];
  try {
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) { try { ver = await fetchJson(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(250); } }
    if (!ver) throw new Error('Edge 调试端口未就绪');
    const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BASE + '/?name=AdsToggle&q=low')}`, { method: 'PUT' });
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
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 380 });
    const clickRight = async (label) => {
      await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 380, button: 'right', buttons: 2, clickCount: 1 });
      await sleep(120);
      console.log(label + ' press+120ms ', JSON.stringify(await page.eval(snap)));
      await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 380, button: 'right', buttons: 0, clickCount: 1 });
      await sleep(300);
      console.log(label + ' release+300ms', JSON.stringify(await page.eval(snap)));
    };
    console.log('init            ', JSON.stringify(await page.eval(snap)));

    await clickRight('click#1');
    await sleep(1300);
    const s1 = await page.eval(snap);
    console.log('click#1 +1.6s   ', JSON.stringify(s1));
    await page.shot(path.join(HERE, 'ads_toggle_on.png'));

    await clickRight('click#2');
    await sleep(1300);
    const s2 = await page.eval(snap);
    console.log('click#2 +1.6s   ', JSON.stringify(s2));
    await page.shot(path.join(HERE, 'ads_toggle_off.png'));

    await clickRight('click#3');
    await sleep(900);
    const s3 = await page.eval(snap);
    console.log('click#3 +1.2s   ', JSON.stringify(s3));

    // 左键开火仍正常，且不影响开镜状态
    await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 380, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(150);
    console.log('left down+150ms ', JSON.stringify(await page.eval(snap)));
    await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 380, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(250);
    console.log('left up+250ms   ', JSON.stringify(await page.eval(snap)));

    await clickRight('click#4');
    await sleep(250);
    const s4 = await page.eval(snap);
    console.log('click#4 +500ms  ', JSON.stringify(s4));

    const checks = [
      ['第1次右键后保持开镜', s1.adsInput === true && s1.adsDown === true && s1.adsInput === true],
      ['第2次右键后关闭', s2.adsInput === false && s2.adsDown === false],
      ['第3次右键后再次开镜', s3.adsInput === true],
      ['第4次右键后关闭', s4.adsInput === false],
    ];
    let fail = 0;
    for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) fail++; }
    console.log('errors:', page.errors.length ? page.errors.join('\n') : '(无)');
    const logs = page.logs.filter((l) => /error/i.test(l));
    console.log('error logs:', logs.length ? logs.slice(0, 10).join('\n') : '(无)');
    if (fail) process.exitCode = 1;
  } finally {
    for (const p of pages) p.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}
main().catch((e) => { console.error('ads_toggle_probe 异常:', e && e.stack || e); process.exit(2); });