#!/usr/bin/env node
/**
 * 生成 README 用游戏截图（Saltline 标题/设置/单机/开镜/合作模式）。
 * 用法：node .doubao/readme_shots.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const SHOTS = path.join(ROOT, 'screenshots');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9347;
const BASE = process.env.COOP_BASE || 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
        this.errors.push((d.exception && d.exception.description || d.text || 'exception').slice(0, 300));
      }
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
    console.log('  screenshot ->', path.relative(ROOT, file));
  }
  close() { try { this.ws.close(); } catch {} }
}
async function fetchJson(url) { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 3000); try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); } }

// 截图前清掉联机调试信息条、鼠标捕获提示、超时提示等测试/环境噪声
const cleanOverlays = `(function(){
  var chip = document.getElementById('coop-chip');
  if (chip) chip.style.setProperty('display', 'none', 'important');
  for (var el of document.querySelectorAll('body *')) {
    if (el.children.length) continue;
    var t = el.textContent || '';
    if (t.indexOf('无法捕获鼠标') >= 0 || t.indexOf('长时间无操作') >= 0 || t.indexOf('点击画面以捕获鼠标') >= 0) {
      var target = el;
      var p = el.parentElement;
      if (p && /(^|\\s)(h-msg|toast|toasts|h-toast)(\\s|$)/.test(p.className || '')) target = p;
      target.style.setProperty('display', 'none', 'important');
    }
  }
  return true;
})()`;

async function main() {
  if (!fs.existsSync(EDGE)) throw new Error('未找到 Edge: ' + EDGE);
  fs.mkdirSync(SHOTS, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-edge-'));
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

    // ---------- 单页截图：标题 / 设置 / 单机游玩 / 开镜 ----------
    const page = await newPage(`${BASE}/?name=${encodeURIComponent('队员甲')}&q=medium`, 'solo');
    await page.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, 'solo ready');
    await page.waitFor(`(document.querySelector('.m-word') || {}).textContent === '盐线行动'`, 8000, '中文标题').catch(() => {});
    await sleep(1200);
    await page.shot(path.join(SHOTS, 'saltline-title.png'));

    await page.eval(`document.querySelector('.menu [data-act="settings"]').click(); true`);
    await sleep(450);
    await page.shot(path.join(SHOTS, 'saltline-settings.png'));
    await page.eval(`document.querySelector('.menu [data-act="close-panel"]').click(); true`);
    await sleep(250);

    // 单机开始行动（取当前可见的按钮）
    // 单机开始行动（无头环境里 intro 不推进，直接按联机同样的入口跳过 intro 开局）
    try { await page.call('Page.bringToFront'); } catch {}
    await page.eval(`__G.game.start({ skipIntro: true }); true`);
    await sleep(400);
    await page.waitFor(`['playing','paused'].includes(__G.game.state)`, 15000, 'single player playing');
    await sleep(4200);
    await page.eval(cleanOverlays);
    await sleep(300);
    await page.shot(path.join(SHOTS, 'saltline-gameplay.png'));

    // 右键点一下开镜
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 380 });
    await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 380, button: 'right', buttons: 2, clickCount: 1 });
    await sleep(120);
    await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 380, button: 'right', buttons: 0, clickCount: 1 });
    await page.waitFor(`!!(__G.input && __G.input.ads)`, 5000, 'ads on').catch(() => {});
    await sleep(1200);
    await page.eval(cleanOverlays);
    await page.shot(path.join(SHOTS, 'saltline-ads.png'));
    console.log('  solo errors:', page.errors.length ? page.errors.join(' | ') : '(无)');
    return; // 合作模式截图由 readme_coop_shot.mjs 单独跑（双浏览器窗口）

    // ---------- 双页签合作模式 ----------
    const host = await newPage(`${BASE}/?name=${encodeURIComponent('队员甲')}&q=medium`, 'host');
    await host.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000, 'host ready');
    await sleep(500);
    await host.eval(`document.getElementById('coop-go').click(); true`);
    await host.waitFor('__COOP__.info.joined && __COOP__.info.role === "host"', 15000, 'host joined');
    const room = await host.eval('__COOP__.info.code');
    console.log('  room =', room);
    const client = await newPage(`${BASE}/?room=${room}&name=${encodeURIComponent('队员乙')}&q=medium`, 'client');
    await client.waitFor('window.__ready === true && !!window.__COOP__ && __COOP__.info.joined', 90000, 'client joined');
    await host.waitFor('__COOP__.info.roster.length === 2 && __COOP__.info.peers.length >= 1', 20000, 'roster 2');
    await client.eval(`(function(){var b=document.querySelector('#coop-ready, [data-coop="ready"]');return true})()`);
    // 客端准备，房主开始任务
    await client.eval(`(function(){var btns=[...document.querySelectorAll('#coop-panel button')];var b=btns.find(x=>x.textContent.trim()==='准备');if(b)b.click();return true})()`);
    await sleep(700);
    await host.eval(`(function(){var btns=[...document.querySelectorAll('#coop-panel button')];var b=btns.find(x=>(x.textContent||'').indexOf('开始任务')>=0);if(b&&!b.disabled)b.click();return true})()`);
    await host.waitFor(`__G.game.state === 'playing'`, 15000, 'coop playing').catch(() => {});
    await sleep(1800);
    const h0 = await host.eval('({ pos: __COOP__.info.pos })');
    const bx = h0.pos[0], by = h0.pos[1], bz = h0.pos[2];
    await host.eval(`window.__shotLight = new __G.THREE.PointLight(0xfff0dc, 12, 10, 2); __G.scene.add(window.__shotLight); window.__shotLight.position.set(${bx - 1.2}, ${by + 2.3}, ${bz + 0.6}); true`);
    await host.eval(`__COOP__.debugTeleport([${bx}, ${by}, ${bz}], Math.PI / 2); __G.player.pitch = -0.16; true`);
    await client.eval(`__COOP__.debugTeleport([${bx - 2.3}, ${by}, ${bz}], -Math.PI / 2); true`);
    await sleep(1600);
    // 隐藏调试信息与提示条后截两张：正面站姿 / 行走姿态
    await host.eval(cleanOverlays);
    await sleep(250);
    await host.shot(path.join(SHOTS, 'saltline-coop.png'));
    console.log('  coop errors:', [...host.errors, ...client.errors].length ? [...host.errors, ...client.errors].join(' | ') : '(无)');
    host.close(); client.close();
  } finally {
    for (const p of pages) p.close();
    try { proc.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}
main().catch((e) => { console.error('readme_shots 异常:', e && e.stack || e); process.exit(2); });