#!/usr/bin/env node
/** 生成 README 用合作模式截图：房主与队友各用独立无头浏览器窗口，确保房主页面始终可见并正常渲染 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const OUT = path.join(ROOT, 'screenshots', 'saltline-coop.png');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = process.env.COOP_BASE || 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(wsUrl, name) {
    this.name = name; this.ws = new WebSocket(wsUrl); this.seq = 0; this.pending = new Map(); this.errors = [];
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); }
      else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; this.errors.push((d.exception && d.exception.description || d.text || 'exception').slice(0, 300)); }
    };
  }
  call(method, params = {}, timeoutMs = 30000) {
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
  async shot(file) { const r = await this.call('Page.captureScreenshot', { format: 'png', fromSurface: true }, 90000); fs.writeFileSync(file, Buffer.from(r.data, 'base64')); console.log('  screenshot ->', path.relative(ROOT, file)); }
  close() { try { this.ws.close(); } catch {} }
}
async function fetchJson(url, timeoutMs = 2000) { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs); try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); } }

const cleanOverlays = `(function(){
  if (!document.getElementById('shot-clean')) {
    var st = document.createElement('style');
    st.id = 'shot-clean';
    st.textContent = '#coop-chip,#coop-banner,.h-msg{display:none!important}';
    document.head.appendChild(st);
  }
  return true;
})()`;

const procs = [];
async function launch(port, tag, url) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `readme-${tag}-`));
  const proc = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    '--window-size=1280,760', '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--mute-audio', 'about:blank',
  ], { stdio: 'ignore' });
  procs.push({ proc, profile });
  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) { try { ver = await fetchJson(`http://127.0.0.1:${port}/json/version`); } catch { await sleep(250); } }
  if (!ver) throw new Error('Edge 调试端口未就绪: ' + port);
  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json/list`);
      target = list.find((t) => t.type === 'page');
    } catch {}
    if (!target) await sleep(200);
  }
  if (!target) throw new Error('未找到页面目标: ' + tag);
  const page = new Page(target.webSocketDebuggerUrl, tag);
  await page.ready; await page.call('Runtime.enable'); await page.call('Page.enable');
  await page.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
  await page.call('Page.navigate', { url });
  return page;
}

async function main() {
  if (!fs.existsSync(EDGE)) throw new Error('未找到 Edge: ' + EDGE);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  try {
    const host = await launch(9348, 'host', `${BASE}/?name=${encodeURIComponent('队员甲')}&q=low`);
    await host.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, 'host ready');
    await sleep(600);
    await host.eval(`document.getElementById('coop-go').click(); true`);
    await host.waitFor('__COOP__.info.joined && __COOP__.info.role === "host"', 15000, 'host joined');
    const room = await host.eval('__COOP__.info.code');
    console.log('  room =', room);

    const client = await launch(9349, 'client', `${BASE}/?room=${room}&name=${encodeURIComponent('队员乙')}&q=low`);
    await client.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, 'client ready');
    await sleep(1500);
    console.log('  client info:', JSON.stringify(await client.eval(`({ info: __COOP__.info, panel: (document.getElementById('coop-panel')||{}).innerText || '' })`)));
    await client.waitFor('__COOP__.info.joined', 30000, 'client joined');
    await host.waitFor('__COOP__.info.roster.length === 2 && __COOP__.info.peers.length >= 1', 20000, 'roster 2');
    await host.waitFor(`['playing','paused'].includes(__G.game.state)`, 20000, 'host playing').catch(() => {});
    await sleep(1800);
    const h0 = await host.eval('({ pos: __COOP__.info.pos })');
    const bx = h0.pos[0], by = h0.pos[1], bz = h0.pos[2];
    await host.eval(`window.__shotLight = new __G.THREE.PointLight(0xfff0dc, 12, 10, 2); __G.scene.add(window.__shotLight); window.__shotLight.position.set(${bx - 1.2}, ${by + 2.3}, ${bz + 0.6}); true`);
    await host.eval(`__COOP__.debugTeleport([${bx}, ${by}, ${bz}], Math.PI / 2); __G.player.pitch = -0.16; true`);
    await client.eval(`__COOP__.debugTeleport([${bx - 2.3}, ${by}, ${bz}], -Math.PI / 2); true`);
    await sleep(1700);
    await host.eval(cleanOverlays);
    await sleep(300);
    console.log('  before shot:', JSON.stringify(await host.eval(`({ state: __G.game.state, hidden: document.hidden, vis: document.visibilityState, peers: __COOP__.info.peers.length, roster: __COOP__.info.roster.length })`)));
    await host.shot(OUT);
    console.log('  errors:', [...host.errors, ...client.errors].length ? [...host.errors, ...client.errors].join(' | ') : '(无)');
    host.close(); client.close();
  } finally {
    for (const { proc, profile } of procs) {
      try { proc.kill(); } catch {}
      await sleep(200);
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    }
  }
}
main().catch((e) => { console.error('readme_coop_shot 异常:', e && e.stack || e); process.exit(2); });