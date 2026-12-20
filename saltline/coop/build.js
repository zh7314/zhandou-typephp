#!/usr/bin/env node
/**
 * Saltline Coop 构建脚本：原版 index.html（一字节不动）+ 可复现补丁 + 注入 net.js → coop/index.html
 *
 * 用法：
 *   node coop/build.js                 # 生成 coop/index.html
 *   node coop/build.js --deploy        # 同时拷贝到 ../typephp/public/game/（静态挂载目录）
 *
 * 纪律：
 *   - 每条补丁写清 purpose + find（必须恰好命中 expected 次），锚点失效直接非零退出；
 *   - 生成物 coop/index.html 不进版本管理；net.js 是手写源码。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, '..', 'index.html');
const OUT = path.join(ROOT, 'index.html');
const NET = path.join(ROOT, 'net.js');
const DEPLOY_DIR = path.join(ROOT, '..', '..', 'typephp', 'public', 'game');
const DEPLOY = process.argv.includes('--deploy');

/**
 * 锚点补丁表。每项：{ id, purpose, find, replace, expected? }
 * - find 可以是字符串；expected 默认 1，命中数不符直接抛错。
 */
const PATCHES = [
  {
    id: 'pool-expand',
    purpose: '敌人对象池扩容到 poolGulls 16 / poolHounds 14（M1 人数缩放需要，单人原值 10/8）',
    find: 'poolGulls:10,poolHounds:8,maxWrecks:5',
    replace: 'poolGulls:16,poolHounds:14,maxWrecks:5',
    expected: 1,
  },
  {
    id: 'tune-typescale',
    purpose: '多人平衡表（M1 由 net.js 按人数改值，先把 2/3/4 人档位数据挂到 TUNE 上）',
    find: 'maxTokens:2,maxTokensCrowd:3,tokenGap:1.25',
    replace: 'maxTokens:2,maxTokensCrowd:3,tokenGap:1.25,mpScale:{2:{tokens:3,alive:12,wave:1.4},3:{tokens:4,alive:14,wave:1.8},4:{tokens:5,alive:16,wave:2.2}}',
    expected: 1,
  },
  {
    id: 'flow-typescale',
    purpose: '把同一张多人平衡表也挂到关卡流程对象 Yi（G.game.flow）上，net.js 的 applyPartyBalance 从 flow.mpScale 读档位',
    find: 'maxAlive:9,spawnStagger:.85',
    replace: 'maxAlive:9,mpScale:{2:{tokens:3,alive:12,wave:1.4},3:{tokens:4,alive:14,wave:1.8},4:{tokens:5,alive:16,wave:2.2}},spawnStagger:.85',
    expected: 1,
  },
  {
    id: 'expose-tune',
    purpose: '把敌人调参对象 Ui 挂到 G.enemies.debug.tune，供 net.js 按人数改 maxTokens/maxTokensCrowd（M1 人数平衡）',
    find: 'wrecks:n,bolts:g,mats:u,tris:{gull:f.tris+f.extra.tris,hound:p.tris}}',
    replace: 'wrecks:n,bolts:g,mats:u,tune:Ui,tris:{gull:f.tris+f.extra.tris,hound:p.tris}}',
    expected: 1,
  },
  {
    id: 'default-quality-medium',
    purpose: '联机默认画质 medium（F-M2-3）：未显式给 ?q= 时在 <head> 里补 q=medium',
    find: '<head>',
    replace: '<head><script>(function(){try{var u=new URL(location.href);if(!u.searchParams.has("q")){u.searchParams.set("q","medium");history.replaceState(null,"",u.href)}}catch(e){}})();</script>',
    expected: 1,
  },
];

function fail(msg) {
  console.error('[build] ' + msg);
  process.exit(1);
}

function main() {
  if (!fs.existsSync(SRC)) fail('缺少原版 index.html: ' + SRC);
  if (!fs.existsSync(NET)) fail('缺少 net.js: ' + NET);

  let html = fs.readFileSync(SRC, 'utf8');
  const origLen = html.length;
  const report = [];

  for (const p of PATCHES) {
    const expected = p.expected === undefined ? 1 : p.expected;
    const parts = html.split(p.find);
    const hits = parts.length - 1;
    if (hits !== expected) {
      fail(`锚点补丁 "${p.id}" 失效：期望命中 ${expected} 次，实际 ${hits} 次。请核对原版 index.html 是否更新。`);
    }
    html = parts.join(p.replace);
    report.push({ id: p.id, hits: hits, purpose: p.purpose });
  }

  // 注入 net.js：放在 </html> 前；缺少 </html> 直接失败
  const closeIdx = html.lastIndexOf('</html>');
  if (closeIdx < 0) fail('找不到 </html> 锚点');
  if (html.includes('coop/net.js')) fail('index.html 里已存在 coop/net.js 注入？');
  html = html.slice(0, closeIdx) + '<script src="./net.js"></script>\n' + html.slice(closeIdx);

  // 生成物标识（便于确认部署的是哪次构建）
  const meta = '\n<!-- coop build: ' + new Date().toISOString() + ' | patches=' + PATCHES.length + ' | net.js=' + fs.statSync(NET).size + 'B -->\n';
  html = html.replace('</html>', meta + '</html>');

  fs.writeFileSync(OUT, html, 'utf8');
  console.log(`[build] coop/index.html 生成完成：${origLen} → ${html.length} 字节，补丁 ${report.length} 条`);
  for (const r of report) console.log(`  - ${r.id}（${r.hits} 处）：${r.purpose}`);

  if (DEPLOY) {
    fs.mkdirSync(DEPLOY_DIR, { recursive: true });
    fs.copyFileSync(OUT, path.join(DEPLOY_DIR, 'index.html'));
    fs.copyFileSync(NET, path.join(DEPLOY_DIR, 'net.js'));
    console.log('[build] 已部署到 ' + DEPLOY_DIR);
    console.log('[build] 打开：http://<host>:9501/game/index.html（?room=ABCD 自动加入，?ws= 可覆盖 WS 地址）');
  }
}

main();