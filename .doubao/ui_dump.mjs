#!/usr/bin/env node
/** 界面文案盘点：加载标题页/暂停页/设置面板，导出 #ui 内的可见文本与截图 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9341;
const BASE = 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.seq = 0; this.pending = new Map(); this.errors = [];
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); }
      else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; this.errors.push((d.exception && d.exception.description || d.text || 'exception').slice(0, 300)); }
    };
  }
  call(method, params = {}, timeoutMs = 20000) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error(method + ' timeout')); }, timeoutMs);
      this.pending.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  }
  async waitFor(expr, timeoutMs = 60000) { const t0 = Date.now(); while (Date.now() - t0 < timeoutMs) { try { if (await this.eval(expr)) return true; } catch {} await sleep(250); } throw new Error('waitFor 超时: ' + expr); }
  async shot(file) { try { await this.call('Page.bringToFront'); } catch {} const r = await this.call('Page.captureScreenshot', { format: 'png', fromSurface: true }, 90000); fs.writeFileSync(file, Buffer.from(r.data, 'base64')); console.log('shot ->', path.basename(file)); }
  close() { try { this.ws.close(); } catch {} }
}
async function fetchJson(url) { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 1000); try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); } }

const dumpUi = `(function(){
  const out = {};
  const menu = document.querySelector('.menu');
  out.screen = menu ? menu.dataset.screen : null;
  out.panelHidden = (()=>{const p=document.querySelector('.panel');return p?p.hidden:null})();
  const walk = (root) => {
    const arr = [];
    if(!root) return arr;
    for (const el of root.querySelectorAll('*')) {
      if (['SCRIPT','STYLE'].includes(el.tagName)) continue;
      const cs = getComputedStyle(el);
      if (cs.display==='none'||cs.visibility==='hidden'||cs.opacity==='0') continue;
      let direct = '';
      for (const n of el.childNodes) if (n.nodeType===3) direct += n.textContent;
      direct = direct.replace(/\\s+/g,' ').trim();
      if (direct) arr.push({ tag: el.tagName.toLowerCase(), cls: el.className && String(el.className).slice(0,40), id: el.id||'', text: direct.slice(0,200) });
    }
    return arr;
  };
  out.menuText = walk(menu);
  const ui = document.getElementById('ui');
  out.otherUi = walk(ui).filter(x => !x.cls.includes('m-') ).slice(0, 120);
  out.bodyChildren = [...document.body.children].map(e => e.tagName + '#' + e.id + '.' + String(e.className).slice(0,30));
  return out;
})()`;

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-edge-'));
  const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,760', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
  let page;
  try {
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) { try { ver = await fetchJson(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(250); } }
    if (!ver) throw new Error('Edge 调试端口未就绪');
    const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BASE + '/?name=UiProbe&q=low')}`, { method: 'PUT' });
    const info = await r.json();
    let target = null;
    for (let i = 0; i < 40 && !target; i++) { const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`); target = list.find((t) => t.id === info.id); if (!target) await sleep(150); }
    page = new Page(target.webSocketDebuggerUrl);
    await page.ready; await page.call('Runtime.enable'); await page.call('Page.enable');
    await page.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
    await page.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000);
    await sleep(800);
    const fmt = (x) => x.menuText.map(t => `[${t.tag}.${t.cls}#${t.id}] ${t.text}`).join('\n');
    console.log('=== TITLE screen=' + (await page.eval('document.querySelector(".menu").dataset.screen')) + ' ===');
    let d = await page.eval(dumpUi);
    console.log(fmt(d));
    console.log('--- otherUi ---'); console.log(d.otherUi.map(t => `[${t.tag}.${t.cls}#${t.id}] ${t.text}`).join('\n'));
    await page.shot(path.join(HERE, 'ui_title.png'));
    // settings panel
    await page.eval(`document.querySelector('.menu [data-act="settings"]').click(); true`);
    await sleep(300);
    d = await page.eval(dumpUi);
    console.log('\n=== SETTINGS PANEL ===');
    console.log(fmt(d));
    await page.shot(path.join(HERE, 'ui_settings.png'));
    await page.eval(`document.querySelector('.menu .tab[data-tab="controls"]').click(); true`);
    await sleep(300);
    d = await page.eval(dumpUi);
    console.log('\n=== CONTROLS TAB ===');
    console.log(fmt(d));
    await page.eval(`document.querySelector('.menu [data-act="close-panel"]').click(); true`);
    // start coop to see HUD, then pause
    await page.eval(`document.getElementById('coop-go').click(); true`);
    await page.waitFor('__COOP__.info.joined', 15000);
    await page.waitFor('["playing","paused"].includes(__G.game.state)', 20000).catch(() => {});
    await sleep(1500);
    d = await page.eval(dumpUi);
    console.log('\n=== IN GAME HUD (screen=' + d.screen + ') ===');
    console.log('--- menu ---'); console.log(fmt(d));
    console.log('--- otherUi ---'); console.log(d.otherUi.map(t => `[${t.tag}.${t.cls}#${t.id}] ${t.text}`).join('\n'));
    await page.shot(path.join(HERE, 'ui_hud.png'));
    // Esc -> pause
    await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(700);
    d = await page.eval(dumpUi);
    console.log('\n=== AFTER ESC (screen=' + d.screen + ', state=' + (await page.eval('__G.game.state')) + ') ===');
    console.log(fmt(d));
    await page.shot(path.join(HERE, 'ui_paused.png'));
    console.log('errors:', page.errors.length ? page.errors.join('\n') : '(无)');
  } finally {
    if (page) page.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}
main().catch((e) => { console.error('ui_dump 异常:', e && e.stack || e); process.exit(2); });