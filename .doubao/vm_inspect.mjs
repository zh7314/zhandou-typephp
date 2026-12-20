#!/usr/bin/env node
/** 检查原版 viewmodel (G.weapon.root) 结构/图层/包围盒，为第三人称化身复用做评估 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9343;
const BASE = 'http://127.0.0.1:9501';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJson(url) { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 1000); try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); } }
class Page {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.seq = 0; this.pending = new Map(); this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; }); this.ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); } }; }
  call(method, params = {}, timeoutMs = 30000) { const id = ++this.seq; return new Promise((res, rej) => { const timer = setTimeout(() => { this.pending.delete(id); rej(new Error(method + ' timeout')); }, timeoutMs); this.pending.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text); return r.result.value; }
  async waitFor(expr, timeoutMs = 60000) { const t0 = Date.now(); while (Date.now() - t0 < timeoutMs) { try { if (await this.eval(expr)) return true; } catch {} await sleep(250); } throw new Error('waitFor 超时: ' + expr); }
  close() { try { this.ws.close(); } catch {} }
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-edge-'));
const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=800,600', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
let page;
try {
  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) { try { ver = await fetchJson(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(250); } }
  const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BASE + '/?name=VmProbe&q=low')}`, { method: 'PUT' });
  const info = await r.json();
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`); target = list.find((t) => t.id === info.id); if (!target) await sleep(150); }
  page = new Page(target.webSocketDebuggerUrl); await page.ready;
  await page.call('Runtime.enable'); await page.call('Page.enable');
  await page.waitFor('window.__ready === true && !!window.__G && !!window.__COOP__', 90000);
  await page.eval(`document.getElementById('coop-go').click(); true`);
  await page.waitFor('__COOP__.info.joined', 15000);
  await sleep(1500);
  const out = await page.eval(`(function(){
    var G=__G, root=G.weapon && G.weapon.root;
    if(!root) return {err:'no root'};
    var T=G.THREE;
    var box=new T.Box3().setFromObject(root);
    var res={name:root.name, parentType:root.parent && root.parent.type, visible:root.visible, layersMask:root.layers.mask, cameraLayers:G.camera.layers.mask, viewCamLayers:G.viewCamera.layers.mask, children:[], meshes:0, tris:0, box:{min:box.min.toArray().map(function(v){return +v.toFixed(3)}), max:box.max.toArray().map(function(v){return +v.toFixed(3)})}};
    root.children.forEach(function(c,i){
      var b=new T.Box3().setFromObject(c);
      var mm = c.isMesh ? (c.material && c.material.name) : (c.type);
      var cnt=0,tri=0; c.traverse(function(k){ if(k.isMesh){cnt++; var pos=k.geometry&&k.geometry.attributes&&k.geometry.attributes.position; var idx=k.geometry&&k.geometry.index; tri += idx? idx.count/3 : (pos?pos.count/3:0);} });
      res.meshes+=cnt; res.tris+=tri;
      res.children.push({i:i, type:c.type, name:c.name||'', mat:mm, vis:c.visible, layers:c.layers.mask, pos:c.position.toArray().map(function(v){return +v.toFixed(3)}), quat:c.quaternion.toArray().map(function(v){return +v.toFixed(3)}), meshes:cnt, tris:Math.round(tri), box:{min:b.min.toArray().map(function(v){return +v.toFixed(3)}), max:b.max.toArray().map(function(v){return +v.toFixed(3)})}});
    });
    return res;
  })()`);
  console.log(JSON.stringify(out, null, 1));
} catch (e) { console.error('inspect err', e && e.stack || e); }
finally { if (page) page.close(); try { proc.kill(); } catch {} await sleep(200); try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} }