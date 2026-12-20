/*
 * Saltline Coop 网络层（外挂脚本，不修改原版 index.html；补丁集中在 coop/build.js）。
 *
 * 阶段：M1 + M2（主机权威合作联机）
 *   - 身份：uid 存 sessionStorage（同浏览器多标签页 = 多玩家）；?room=&name=&ws=&api=&coop=0
 *   - 大厅：进入先拉 GET /api/coop/rooms?uid= 显示房间列表与「继续」；不自动跳回上一局（除非带 ?room=）
 *   - 房间：ready / start / kick / result 控制帧；断线指数退避重连（1/2/3/4/5s，最多 5 次）+ resync
 *   - 任务：主机权威（继电器聚合切割 / 波次 / 全员进圈撤离 / 队伍评分）；客户端镜像 HUD 与 debugCut 同步
 *   - 倒地：血量归零 → 倒地 30s 可爬不能开枪；队友靠近按住 F 4s 救起回 40 血；全员倒地 → 失败
 *   - 表现：主机 15Hz snapshot（敌人 150ms 插值 + 外推）、远端 100ms 插值 + 外推、事件 seq 去重、
 *           result 快照重发兜底、时钟 5s 校偏、远端开火音效/弹道、visibilitychange 主机提醒
 *
 * 调试入口：window.__COOP__（info / hash / send / debug*），联调脚本放项目 .doubao/
 */
(function () {
  'use strict';

  const Q = new URLSearchParams(location.search);
  if (Q.get('coop') === '0') return;

  const PROTO = 2;
  const TICK = { stateHz: 20, snapHz: 15, pingMs: 2000, interpDelayMs: 100, enemyDelayMs: 150, extrapMaxMs: 150 };
  const FLAG = { ALIVE: 1, CROUCH: 2, SPRINT: 4, ADS: 8, DOWN: 16 };
  const ROOM_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;
  const BACKOFF = [1000, 2000, 3000, 4000, 5000];
  const DOWN_MS = 30000;
  const REVIVE_MS = 4000;
  const REVIVE_RANGE = 3.2;
  const RELAY_PROXY_RANGE = 3.2;

  function defaultWsUrl() {
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    }
    return 'ws://127.0.0.1:9501/ws';
  }
  function defaultApiBase() {
    if (location.protocol === 'http:' || location.protocol === 'https:') return location.origin;
    return 'http://127.0.0.1:9501';
  }
  function loadUid() {
    try {
      let v = sessionStorage.getItem('saltline:uid');
      if (!v || !/^[A-Za-z0-9_\-]{4,40}$/.test(v)) {
        v = 'tab-' + Math.random().toString(36).slice(2, 10);
        sessionStorage.setItem('saltline:uid', v);
      }
      return v;
    } catch { return 'tab-' + Math.random().toString(36).slice(2, 10); }
  }

  const cfg = {
    wsUrl: Q.get('ws') || defaultWsUrl(),
    apiBase: (Q.get('api') || defaultApiBase()).replace(/\/$/, ''),
    name: (Q.get('name') || sessionStorage.getItem('saltline:name') || '').trim(),
    autoRoom: (Q.get('room') || '').trim().toUpperCase(),
    uid: loadUid(),
  };

  let G = null;
  let ws = null;
  let manualClose = true;
  let wantRoom = '';
  let reconnectTimer = null;
  let reconnectIdx = 0;
  let joining = false;

  let role = '';            // '' | 'host' | 'client'
  let joined = false;
  let you = '';
  let hostId = '';
  let code = '';
  let phase = 'waiting';    // waiting | playing | ended
  let startedAt = 0;
  let roster = [];          // [{id,name,ready,host,online}]
  const names = new Map();  // pid -> name
  const peerHashes = new Map(); // pid -> {count, hash, sum}
  let hashWarn = '';

  const peers = new Map();  // pid -> { samples, avatar, labelSprite, lastPos, lastSeen, hp, fl, shot:{tokens,at}, down, dead, downAt, reviveBy }
  const mirrors = new Map(); // host enemy id -> { e, samples, lastSeen }

  let orig = { enemiesUpdate: null, playerShot: null, spawn: null, playerDamage: null, gameUpdate: null, playerUpdate: null, inputDown: null, playerReset: null };
  let installed = false;

  // 任务 / 状态机
  const mission = {
    started: false, cut: 0, total: 3, allCut: false, hostTime: 0, teamExtracted: false, failed: false,
    outcome: '', score: 0, cutProg: { id: '', t: 0 }, syncedAt: 0, lastMissionAt: 0,
  };
  let teamBalanceN = 0;
  const baseWaves = []; // 原版 waves 备份（主机首次应用人数平衡时记录）

  // 倒地 / 救援
  let selfDown = false;
  let selfDead = false;
  let downAt = 0;
  let reviveHeldTarget = '';     // 本端正在救援的队友
  let reviveProgress = new Map(); // targetPid -> { by, t, until }（HUD 进度环）
  const hostDowns = new Map();    // host: pid -> { down, dead, at }
  const hostReviveHold = new Map(); // host: `${by}>${target}` -> { by, target, lastAt, prog }
  const hostRelayHold = new Map();  // host: pid -> { id, lastAt }

  // 结果 / 重发兜底
  let lastResult = null;
  let resultShown = false;
  let resultAt = 0;
  let lastResendAt = 0;

  // 网络统计
  let stateSeq = 0;
  let snapSeq = 0;
  let shotSeq = 0;
  let hostEvtSeq = 0;
  let lastStateAt = 0;
  let lastSnapAt = 0;
  let lastPingAt = 0;
  let rtt = 0;
  let pingC = 0;
  let clockOffset = 0;
  let lastClockAt = 0;
  let tickCount = 0;
  let lastTickErr = '';
  let sentCount = 0;
  let errLogged = false;
  let hostAway = 0;
  let bannerTimer = null;
  let bannerText = '';
  let lobbyBusy = false;
  let lobbyData = { rooms: [], mine: null, degraded: false, err: '' };
  let lobbyTimer = null;
  let lastAutoStartAt = 0;
  let interactHeld = false;
  let lastInteractAt = 0;
  let lastReviveSendAt = 0;
  let lastCutSendAt = 0;

  const seenEvents = new Map();
  const boxInfo = { count: 0, hash: 0, sum: 0 };

  // ---------------------------------------------------------------- utils
  const nowMs = () => performance.now();
  const r2 = (v) => Math.round(v * 100) / 100;
  const r3 = (v) => Math.round(v * 1000) / 1000;
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function vec3(a) {
    if (!Array.isArray(a) || a.length < 3) return null;
    const x = +a[0], y = +a[1], z = +a[2];
    if (!isFinite(x) || !isFinite(y) || !isFinite(z)) return null;
    return [x, y, z];
  }
  function dist3(a, b) {
    const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }
  function distXZ(a, b) { return Math.hypot(a[0] - b[0], a[2] - b[2]); }
  function once(key) {
    if (seenEvents.has(key)) return false;
    seenEvents.set(key, nowMs());
    if (seenEvents.size > 900) {
      const keys = Array.from(seenEvents.keys()).slice(0, 450);
      for (const k of keys) seenEvents.delete(k);
    }
    return true;
  }
  function send(obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); sentCount++; return true; } catch (e) { lastTickErr = 'send:' + e; return false; }
    }
    return false;
  }
  function sendHostEvent(obj) {
    obj.t = 'event';
    obj.seq = ++hostEvtSeq;
    obj.hostTime = Date.now() + clockOffset;
    return send(obj);
  }

  // ---------------------------------------------------------------- 物理盒哈希
  function computeBoxHash(physics) {
    const boxes = (physics && physics.boxes) || [];
    let h = 2166136261 >>> 0;
    let sum = 0;
    let count = 0;
    const q = (v) => Math.round(v * 100) | 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (!b || !b.min || !b.max) continue;
      count++;
      const vals = [q(b.min.x), q(b.min.y), q(b.min.z), q(b.max.x), q(b.max.y), q(b.max.z)];
      for (let k = 0; k < vals.length; k++) {
        h ^= vals[k] >>> 0;
        h = Math.imul(h, 16777619) >>> 0;
        sum = (sum + vals[k]) >>> 0;
      }
    }
    return { count: count, hash: h >>> 0, sum: sum >>> 0 };
  }

  // ---------------------------------------------------------------- UI：样式 / 面板 / HUD
  let ui = null;

  function injectStyle() {
    if (document.getElementById('coop-style')) return;
    const st = document.createElement('style');
    st.id = 'coop-style';
    st.textContent = `
      #coop-panel{position:fixed;top:14px;left:14px;z-index:9600;width:316px;padding:12px 14px;border-radius:10px;
        background:rgba(8,14,20,.84);border:1px solid rgba(140,190,220,.28);color:#dfeaf2;
        font:12.5px/1.5 "IBM Plex Mono",ui-monospace,Consolas,monospace;backdrop-filter:blur(6px);box-shadow:0 8px 26px rgba(0,0,0,.45)}
      #coop-panel h4{margin:0 0 8px;font-size:13px;letter-spacing:.12em;color:#8fd3ff;font-weight:600}
      #coop-panel .cp-row{display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap}
      #coop-panel input{flex:1;min-width:0;padding:6px 8px;border-radius:6px;border:1px solid rgba(140,190,220,.3);
        background:rgba(0,0,0,.35);color:#e8f3fa;font:inherit;outline:none}
      #coop-panel input:focus{border-color:#5fb8e8}
      #coop-panel button{padding:5px 9px;border-radius:6px;border:1px solid rgba(120,190,235,.45);
        background:rgba(40,110,150,.35);color:#e8f3fa;font:inherit;cursor:pointer;white-space:nowrap}
      #coop-panel button:hover{background:rgba(60,140,190,.5)}
      #coop-panel button:disabled{opacity:.45;cursor:default}
      #coop-panel button.primary{background:rgba(35,135,120,.5);border-color:rgba(110,230,200,.55)}
      #coop-panel button.small{padding:2px 6px;font-size:11px}
      #coop-status{margin:2px 0 6px;color:#b8c9d6;word-break:break-all}
      #coop-status.warn{color:#ffcf70}
      #coop-status.err{color:#ff8a80}
      #coop-lobby{max-height:168px;overflow:auto;margin-bottom:6px;border-top:1px solid rgba(140,190,220,.16);padding-top:6px}
      #coop-lobby .cp-rm{display:flex;justify-content:space-between;align-items:center;gap:6px;padding:3px 4px;border-radius:5px;cursor:pointer}
      #coop-lobby .cp-rm:hover{background:rgba(60,140,190,.25)}
      #coop-lobby .cp-rm b{color:#9fe0ff}
      #coop-lobby .cp-empty{color:#7f95a6;padding:2px 4px}
      #coop-roster{display:flex;flex-direction:column;gap:3px;margin-top:4px}
      #coop-roster .cp-pl{display:flex;justify-content:space-between;align-items:center;gap:6px}
      #coop-roster .cp-pl b{color:#9fe0ff;font-weight:600}
      #coop-roster .cp-pl .off{color:#ff8a80}
      #coop-chip{position:fixed;left:14px;bottom:14px;z-index:9600;padding:6px 10px;border-radius:8px;
        background:rgba(8,14,20,.74);border:1px solid rgba(140,190,220,.22);color:#bcd2e0;
        font:12px/1.4 "IBM Plex Mono",ui-monospace,Consolas,monospace;pointer-events:none;white-space:pre}
      #coop-banner{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:9700;padding:7px 16px;border-radius:8px;
        background:rgba(20,28,36,.9);border:1px solid rgba(255,190,90,.55);color:#ffe2a8;display:none;max-width:70vw;text-align:center;
        font:13px/1.4 "IBM Plex Mono",ui-monospace,Consolas,monospace}
      #coop-banner.on{display:block}
      #coop-banner.err{border-color:rgba(255,120,110,.65);color:#ffb4ab}
      #coop-banner.ok{border-color:rgba(120,230,180,.55);color:#bdf5d9}
      #coop-hud{position:fixed;right:14px;top:14px;z-index:9600;width:232px;padding:9px 11px;border-radius:10px;
        background:rgba(8,14,20,.78);border:1px solid rgba(140,190,220,.25);color:#dfeaf2;display:none;
        font:12px/1.45 "IBM Plex Mono",ui-monospace,Consolas,monospace}
      #coop-hud.on{display:block}
      #coop-hud .cp-h{font-size:11px;letter-spacing:.16em;color:#8fd3ff;margin-bottom:5px}
      #coop-hud .cp-m{color:#cfe0ec;margin-bottom:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #coop-hud .cp-tm{display:flex;flex-direction:column;gap:4px}
      #coop-hud .cp-t{display:grid;grid-template-columns:1fr 54px 64px;gap:6px;align-items:center}
      #coop-hud .cp-t .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #coop-hud .cp-t .nm i{font-style:normal;color:#7f95a6}
      #coop-hud .cp-t .st{text-align:right;color:#9fb7c7;font-size:11px}
      #coop-hud .cp-t.down .st{color:#ff8a80}
      #coop-hud .cp-t.dead .st{color:#8a6a6a}
      #coop-hud .cp-t.you .nm{color:#9fe0ff;font-weight:600}
      #coop-hp{height:5px;border-radius:3px;background:rgba(255,255,255,.12);overflow:hidden}
      #coop-hp i{display:block;height:100%;background:#6fe3b0;width:100%;transition:width .15s}
      #coop-hp.low i{background:#ffb454}
      #coop-hp.crit i{background:#ff6f61}
      #coop-markers{position:fixed;inset:0;z-index:9500;pointer-events:none;overflow:hidden}
      #coop-markers .cp-mk{position:absolute;transform:translate(-50%,-100%);padding:2px 6px;border-radius:5px;
        background:rgba(8,14,20,.62);border:1px solid rgba(140,190,220,.28);color:#e8f4ff;white-space:nowrap;
        font:11px/1.3 "IBM Plex Mono",ui-monospace,Consolas,monospace}
      #coop-markers .cp-mk.down{border-color:rgba(255,110,100,.7);color:#ffb4ab}
      #coop-markers .cp-mk.dead{border-color:rgba(120,110,110,.5);color:#9a8b8b}
      #coop-markers .cp-mk .cp-mb{height:3px;margin-top:2px;background:rgba(255,255,255,.14);border-radius:2px;overflow:hidden}
      #coop-markers .cp-mk .cp-mb i{display:block;height:100%;background:#6fe3b0}
      #coop-down{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:9700;display:none;
        padding:8px 16px;border-radius:9px;background:rgba(30,10,10,.85);border:1px solid rgba(255,120,110,.6);color:#ffd0ca;
        font:13px/1.45 "IBM Plex Mono",ui-monospace,Consolas,monospace;text-align:center;max-width:72vw}
      #coop-down.on{display:block}
      #coop-down .cp-ring{font-weight:700;color:#ffb4ab}
      #coop-result{position:fixed;inset:0;z-index:9800;display:none;align-items:center;justify-content:center;
        background:rgba(4,8,12,.62);backdrop-filter:blur(3px)}
      #coop-result.on{display:flex}
      #coop-result .cp-card{width:min(440px,88vw);padding:18px 20px;border-radius:12px;background:rgba(10,18,26,.95);
        border:1px solid rgba(140,190,220,.35);color:#e8f3fa;font:13px/1.6 "IBM Plex Mono",ui-monospace,Consolas,monospace;
        box-shadow:0 14px 50px rgba(0,0,0,.6)}
      #coop-result h3{margin:0 0 8px;font-size:16px;letter-spacing:.1em;color:#8fd3ff}
      #coop-result .cp-line{display:flex;justify-content:space-between;gap:12px;padding:2px 0}
      #coop-result .cp-pt{margin:8px 0;border-top:1px solid rgba(140,190,220,.18);padding-top:6px}
      #coop-result .cp-pt .cp-line b{font-weight:500}
      #coop-result .cp-note{margin:8px 0 10px;color:#ffcf70;font-size:12px}
      #coop-result button{padding:6px 12px;border-radius:6px;border:1px solid rgba(120,190,235,.45);
        background:rgba(40,110,150,.4);color:#e8f3fa;font:inherit;cursor:pointer}
      #coop-result button:hover{background:rgba(60,140,190,.55)}
    `;
    document.head.appendChild(st);
  }

  function buildUi() {
    if (ui) return ui;
    injectStyle();
    const root = document.getElementById('app') || document.body;
    const p = document.createElement('div');
    p.id = 'coop-panel';
    p.innerHTML = `
      <h4>盐线行动 · 联机合作</h4>
      <div class="cp-row">
        <input id="coop-name" placeholder="昵称" maxlength="16" autocomplete="off">
        <input id="coop-room" placeholder="房间码（留空=建房）" maxlength="4" autocomplete="off">
      </div>
      <div class="cp-row">
        <button id="coop-go" class="primary">创建 / 加入</button>
        <button id="coop-leave" style="display:none">离开</button>
        <button id="coop-ready" style="display:none">取消准备</button>
        <button id="coop-start" class="primary" style="display:none">开始任务</button>
      </div>
      <div id="coop-status">准备连接…</div>
      <div id="coop-lobby"></div>
      <div id="coop-roster"></div>
    `;
    root.appendChild(p);
    const chip = document.createElement('div');
    chip.id = 'coop-chip';
    chip.style.display = 'none';
    root.appendChild(chip);
    ['coop-banner', 'coop-hud', 'coop-markers', 'coop-down', 'coop-result'].forEach((id) => {
      const d = document.createElement('div');
      d.id = id;
      root.appendChild(d);
    });

    ui = {
      panel: p,
      name: p.querySelector('#coop-name'),
      room: p.querySelector('#coop-room'),
      go: p.querySelector('#coop-go'),
      leave: p.querySelector('#coop-leave'),
      ready: p.querySelector('#coop-ready'),
      start: p.querySelector('#coop-start'),
      status: p.querySelector('#coop-status'),
      lobby: p.querySelector('#coop-lobby'),
      roster: p.querySelector('#coop-roster'),
      chip: chip,
      banner: document.getElementById('coop-banner'),
      hud: document.getElementById('coop-hud'),
      markers: document.getElementById('coop-markers'),
      down: document.getElementById('coop-down'),
      result: document.getElementById('coop-result'),
    };
    if (!cfg.name) cfg.name = '队员' + Math.floor(100 + Math.random() * 900);
    ui.name.value = cfg.name;
    ui.room.value = cfg.autoRoom;

    ui.name.addEventListener('change', () => {
      cfg.name = (ui.name.value || '').trim().slice(0, 16) || '队员';
      try { sessionStorage.setItem('saltline:name', cfg.name); } catch {}
    });
    ui.go.addEventListener('click', () => {
      cfg.name = (ui.name.value || '').trim().slice(0, 16) || '队员';
      try { sessionStorage.setItem('saltline:name', cfg.name); } catch {}
      const rc = (ui.room.value || '').trim().toUpperCase();
      if (rc && !ROOM_RE.test(rc)) { setStatus('房间码为 4 位（字符集 23456789A-Z 去 0O1I）', 'err'); return; }
      manualClose = false;
      reconnectIdx = 0;
      wantRoom = rc;
      connect(rc, false);
    });
    ui.leave.addEventListener('click', () => doLeave('已离开房间'));
    ui.ready.addEventListener('click', () => {
      const me = roster.find((p2) => p2.id === you);
      const next = !(me && me.ready);
      send({ t: 'ready', ready: next });
    });
    ui.start.addEventListener('click', () => {
      if (role !== 'host') return;
      send({ t: 'start' });
    });
    ui.lobby.addEventListener('click', (ev) => {
      const el = ev.target && ev.target.closest ? ev.target.closest('[data-room]') : null;
      if (!el) return;
      const rc = String(el.getAttribute('data-room') || '').toUpperCase();
      if (!ROOM_RE.test(rc)) return;
      cfg.name = (ui.name.value || '').trim().slice(0, 16) || cfg.name;
      ui.room.value = rc;
      manualClose = false;
      reconnectIdx = 0;
      wantRoom = rc;
      connect(rc, false);
    });
    ui.result.addEventListener('click', (ev) => {
      const el = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!el) return;
      const act = el.getAttribute('data-act');
      if (act === 'lobby') doLeave('已返回大厅');
    });
    return ui;
  }

  function doLeave(msg) {
    manualClose = true;
    wantRoom = '';
    reconnectIdx = 0;
    clearTimeout(reconnectTimer);
    if (joined) send({ t: 'leave' });
    leaveRoomState();
    try { if (ws) ws.close(); } catch {}
    ws = null;
    manualClose = true;
    setStatus(msg || '已离开房间');
    refreshUi();
    refreshLobby();
  }

  function setStatus(text, cls) {
    if (!ui) return;
    ui.status.textContent = text;
    ui.status.className = cls || '';
  }

  function showBanner(text, cls, ms) {
    if (!ui) return;
    bannerText = text || '';
    ui.banner.textContent = bannerText;
    ui.banner.className = 'on' + (cls ? ' ' + cls : '');
    clearTimeout(bannerTimer);
    if (ms && ms > 0) {
      bannerTimer = setTimeout(() => {
        if (bannerText === text) { ui.banner.className = ''; bannerText = ''; }
      }, ms);
    }
  }
  function clearBanner() {
    if (!ui) return;
    clearTimeout(bannerTimer);
    bannerText = '';
    ui.banner.className = '';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------------------------------------------------------------- 大厅列表（F-M1-1）
  async function refreshLobby() {
    if (joined || lobbyBusy) return;
    lobbyBusy = true;
    try {
      const r = await fetch(cfg.apiBase + '/api/coop/rooms?uid=' + encodeURIComponent(cfg.uid), { cache: 'no-store' });
      const j = await r.json();
      const d = j && j.data ? j.data : {};
      lobbyData = {
        rooms: Array.isArray(d.rooms) ? d.rooms : [],
        mine: d.mine || null,
        degraded: !!d.degraded,
        err: '',
      };
    } catch (e) {
      lobbyData = { rooms: [], mine: null, degraded: false, err: String(e && e.message || e) };
    } finally {
      lobbyBusy = false;
      renderLobby();
    }
  }
  function startLobbyPoll() {
    if (lobbyTimer) return;
    refreshLobby();
    lobbyTimer = setInterval(() => { if (!joined && !document.hidden) refreshLobby(); }, 5000);
  }
  function stopLobbyPoll() {
    if (lobbyTimer) { clearInterval(lobbyTimer); lobbyTimer = null; }
  }
  function renderLobby() {
    if (!ui) return;
    if (joined) { ui.lobby.innerHTML = ''; return; }
    const rows = [];
    if (lobbyData.mine) {
      rows.push(`<div class="cp-rm" data-room="${escapeHtml(lobbyData.mine)}"><b>继续 ${escapeHtml(lobbyData.mine)}</b><span>回到上一局</span></div>`);
    }
    for (const r of lobbyData.rooms) {
      if (!r || !ROOM_RE.test(String(r.code || ''))) continue;
      const ph = r.phase === 'playing' ? '进行中' : r.phase === 'ended' ? '已结算' : '等待中';
      rows.push(`<div class="cp-rm" data-room="${escapeHtml(r.code)}"><span><b>${escapeHtml(r.code)}</b> ${escapeHtml(r.host || '?')}</span><span>${Number(r.online || r.players || 0)}/${Number(r.maxPlayers || 4)} · ${ph}</span></div>`);
    }
    if (!rows.length) {
      rows.push(`<div class="cp-empty">${lobbyData.err ? '大厅服务不可用（可直接输入房间码加入）' : (lobbyData.degraded ? '大厅暂不可用（Redis 降级）' : '暂无房间，输入昵称点「创建 / 加入」开一间')}</div>`);
    }
    ui.lobby.innerHTML = rows.join('');
  }

  // ---------------------------------------------------------------- 网络连接（F-M1-1 重连）
  function connect(room, isReconnect) {
    clearTimeout(reconnectTimer);
    if (ws) {
      const old = ws;
      ws = null;
      try { old.onclose = null; old.onmessage = null; old.close(); } catch {}
    }
    stopLobbyPoll();
    joining = true;
    setStatus((isReconnect ? '重连中 ' : '连接 ') + cfg.wsUrl + ' …');
    let sock;
    try {
      sock = new WebSocket(cfg.wsUrl);
    } catch (e) {
      setStatus('无效 WS 地址：' + cfg.wsUrl, 'err');
      return;
    }
    ws = sock;
    sock.onopen = () => {
      send({ t: 'join', name: cfg.name, room: room || '', uid: cfg.uid, ver: PROTO });
    };
    sock.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (!m || typeof m !== 'object') return;
      try { onMessage(m); } catch (e) { console.error('[coop] onMessage', m.t, e); }
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      const wasJoined = joined;
      const hadRoom = wantRoom || code;
      leaveRoomState();
      refreshUi();
      if (manualClose) return;
      if (wasJoined && hadRoom && reconnectIdx < BACKOFF.length) {
        const delay = BACKOFF[reconnectIdx];
        reconnectIdx++;
        setStatus(`连接断开，${Math.round(delay / 1000)}s 后重连（${reconnectIdx}/${BACKOFF.length}）…`, 'warn');
        showBanner('连接断开，正在重连…', '', 0);
        reconnectTimer = setTimeout(() => connect(hadRoom, true), delay);
      } else if (wasJoined) {
        setStatus('连接断开，已停止重连', 'err');
        showBanner('连接断开，请返回大厅重新加入', 'err', 0);
      } else {
        setStatus('连接已关闭', 'err');
      }
    };
    sock.onerror = () => {
      setStatus('连接失败：' + cfg.wsUrl, 'err');
    };
  }

  function leaveRoomState() {
    joined = false;
    joining = false;
    role = '';
    you = '';
    hostId = '';
    code = '';
    phase = 'waiting';
    startedAt = 0;
    roster = [];
    names.clear();
    peerHashes.clear();
    hashWarn = '';
    hostAway = 0;
    mission.started = false; mission.failed = false; mission.teamExtracted = false; mission.cut = 0; mission.allCut = false; mission.outcome = '';
    selfDown = false; selfDead = false; downAt = 0; reviveHeldTarget = '';
    reviveProgress.clear();
    for (const el of markerEls.values()) { try { el.el.remove(); } catch {} }
    markerEls.clear();
    hostDowns.clear();
    hostReviveHold.clear();
    hostRelayHold.clear();
    lastResult = null; resultShown = false; resultAt = 0;
    seenEvents.clear();
    stopTicker();
    teardownWrappers();
    destroyAllAvatars();
    mirrors.clear();
    if (ui) {
      ui.result.className = '';
      ui.result.innerHTML = '';
      ui.hud.className = '';
      ui.markers.innerHTML = '';
      ui.markers.innerHTML = '';
      ui.down.className = '';
    }
    clearBanner();
  }

  function backToLobby(msg, cls) {
    manualClose = true;
    wantRoom = '';
    reconnectIdx = 0;
    clearTimeout(reconnectTimer);
    try { if (ws) ws.close(); } catch {}
    ws = null;
    leaveRoomState();
    setStatus(msg || '已返回大厅', cls || '');
    refreshUi();
    startLobbyPoll();
  }

  // ---------------------------------------------------------------- 消息分发
  function onMessage(m) {
    switch (m.t) {
      case 'welcome': onWelcome(m); return;
      case 'roster': onRoster(m); return;
      case 'error': onError(m); return;
      case 'host_lost': onHostLost(m); return;
      case 'host_away': onHostAway(m); return;
      case 'host_back': onHostBack(m); return;
      case 'kicked': onKicked(m); return;
      case 'stale': onStale(m); return;
      case 'start': onStart(m); return;
      case 'result': onResult(m); return;
      case 'pong': onPong(m); return;
      case 'hello': onHello(m); return;
      case 'state': if (m.from && m.from !== you) onPeerState(m.from, m); return;
      case 'snapshot': if (role === 'client' && m.from !== you) applySnapshot(m); return;
      case 'shot': if (m.from && m.from !== you) onRemoteShot(m.from, m); return;
      case 'event': if (m.from !== you) onRemoteEvent(m); return;
      case 'resync': if (role === 'host' && m.from && m.from !== you) onResyncRequest(m.from); return;
      default: return;
    }
  }

  function onWelcome(m) {
    const wasReconnect = joined === false && reconnectIdx > 0;
    joined = true;
    joining = false;
    reconnectIdx = 0;
    you = String(m.you || '');
    hostId = String(m.hostId || '');
    code = String(m.code || '');
    wantRoom = code;
    phase = typeof m.phase === 'string' ? m.phase : 'waiting';
    startedAt = Number(m.startedAt) || 0;
    roster = Array.isArray(m.roster) ? m.roster : [];
    role = you !== '' && you === hostId ? 'host' : 'client';
    if (cfg.autoRoom) cfg.autoRoom = '';
    if (m.result && typeof m.result === 'object') {
      lastResult = m.result;
      resultAt = nowMs();
    } else if (phase !== 'ended') {
      lastResult = null;
    }
    hostAway = 0;
    stopLobbyPoll();
    rebuildNames();
    rebuildPeersFromRoster();
    installWrappers();
    startTicker();
    ensureGameStarted();
    sendHello();
    clearBanner();
    if (role === 'host') {
      applyPartyBalance(roster.length);
      setStatus(`房间 ${code} · 你是房主（把 ?room=${code} 发给朋友）`, '');
    } else {
      setStatus(`已加入 ${code}，房主 ${names.get(hostId) || hostId}`, '');
    }
    refreshUi();
    sendLocalState(nowMs(), true);
    if (role === 'host' && phase === 'playing') { try { hostSnapshot(); sendMissionNow(); } catch {} }
    if (phase === 'ended' && lastResult) {
      resultShown = true;
      showResultOverlay(lastResult, '');
    } else if (phase === 'playing' || m.rejoined || wasReconnect) {
      // 断线重连 / 中途加入：向主机要一份全量快照 + 任务状态
      send({ t: 'resync', ver: PROTO });
    }
    if (m.rejoined) showBanner('已重连回房间 ' + code, 'ok', 2500);
  }

  function onRoster(m) {
    roster = Array.isArray(m.players) ? m.players : [];
    rebuildNames();
    const alive = new Set(roster.map((p) => p.id));
    for (const pid of Array.from(peers.keys())) {
      if (!alive.has(pid)) {
        dropPeer(pid);
        peerHashes.delete(pid);
        hostDowns.delete(pid);
      }
    }
    for (const pid of Array.from(hostDowns.keys())) {
      if (!alive.has(pid)) hostDowns.delete(pid);
    }
    rebuildPeersFromRoster();
    if (role === 'host') applyPartyBalance(roster.length);
    sendHello();
    // 房主：全员就绪自动开局（≥2 人 & 所有在线非房主 ready）
    if (role === 'host' && joined && phase === 'waiting') {
      const now = nowMs();
      const members = roster.filter((p) => p && p.online !== false);
      const others = members.filter((p) => p.id !== you);
      const allReady = others.length > 0 && others.every((p) => p.ready === true);
      if (allReady && members.length >= 2 && now - lastAutoStartAt > 400) {
        lastAutoStartAt = now;
        setTimeout(() => {
          if (role === 'host' && joined && phase === 'waiting') send({ t: 'start' });
        }, 120);
      }
    }
    refreshUi();
  }

  function sendHello() {
    send({ t: 'hello', ver: PROTO, boxCount: boxInfo.count, boxHash: boxInfo.hash, boxSum: boxInfo.sum, scene: G && G.scene ? G.scene.children.length : -1 });
  }

  function rebuildNames() {
    names.clear();
    for (const pl of roster) {
      if (pl && typeof pl.id === 'string') names.set(pl.id, String(pl.name || 'player'));
    }
    if (you && !names.has(you)) names.set(you, cfg.name);
  }

  function rebuildPeersFromRoster() {
    for (const pl of roster) {
      if (!pl || pl.id === you || peers.has(pl.id)) continue;
      peers.set(pl.id, {
        samples: [], avatar: null, labelSprite: null, lastPos: null, lastSeen: nowMs(),
        hp: 100, fl: FLAG.ALIVE, shot: { tokens: 18, at: nowMs() },
        down: false, dead: false, downAt: 0, reviveBy: '',
      });
    }
  }

  function onError(m) {
    const c = String(m.code || '');
    const msg = String(m.msg || '');
    if (c === 'room_not_found' || c === 'room_full' || c === 'already_joined') {
      if (!joined) {
        manualClose = true;
        wantRoom = '';
        const wasReconnect = reconnectIdx > 0;
        reconnectIdx = 0;
        setStatus('加入失败：' + (c === 'room_full' ? '房间已满（4 人）' : c === 'room_not_found' ? '房间不存在或已关闭' : msg), 'err');
        try { if (ws) ws.close(); } catch {}
        ws = null;
        if (wasReconnect) { leaveRoomState(); refreshUi(); startLobbyPoll(); }
        return;
      }
      if (c === 'room_not_found' && role) {
        backToLobby('房间不存在或已关闭（' + msg + '）', 'err');
        return;
      }
    }
    setStatus('服务端错误：' + c + ' ' + msg, 'warn');
  }

  function onHostAway(m) {
    hostAway = nowMs();
    const grace = Number(m.grace) || 60;
    showBanner(`房主掉线，等待重连（${grace}s 内可恢复）…`, '', 0);
    setStatus(`房主掉线，等待重连（${grace}s）…`, 'warn');
    refreshUi();
  }
  function onHostBack(m) {
    hostAway = 0;
    clearBanner();
    showBanner('房主已重新连接', 'ok', 2200);
    setStatus(`房主 ${names.get(String(m.by || hostId)) || hostId} 已回来`, '');
    refreshUi();
  }
  function onKicked(m) {
    if (String(m.pid || '') !== you) return;
    const reason = String(m.reason || 'kicked');
    manualClose = true;
    wantRoom = '';
    reconnectIdx = 0;
    showBanner(reason === 'stale' ? '你因长时间无操作被移出房间' : '你已被房主移出房间', 'err', 0);
    leaveRoomState();
    try { if (ws) ws.close(); } catch {}
    ws = null;
    setStatus(reason === 'stale' ? '长时间无操作，已被移出房间' : '已被房主移出房间', 'err');
    refreshUi();
    startLobbyPoll();
  }
  function onStale(m) {
    const pid = String(m.pid || '');
    if (pid === you) {
      showBanner('长时间无操作，即将被移出房间（动一下鼠标/按键）', 'err', 0);
    } else {
      const p = peers.get(pid);
      if (p) p.stale = true;
      showBanner(`${names.get(pid) || pid} 长时间无响应`, '', 2500);
    }
    refreshUi();
  }

  function onStart(m) {
    phase = 'playing';
    startedAt = Number(m.startedAt) || Date.now();
    mission.started = true; mission.failed = false; mission.teamExtracted = false; mission.outcome = '';
    mission.cut = 0; mission.allCut = false;
    resultShown = false; lastResult = null;
    selfDown = false; selfDead = false; downAt = 0;
    reviveProgress.clear(); hostDowns.clear(); hostReviveHold.clear(); hostRelayHold.clear();
    teamBalanceN = 0;
    hideResultOverlay();
    clearBanner();
    // 新一局：按 host 指令重开原版流程（保留 retries 之外的干净状态）
    restartLocalGame(true);
    if (role === 'host') {
      applyPartyBalance(roster.length);
      sendMissionNow();
    }
    setStatus(`任务开始 · 房间 ${code} · ${roster.filter((p) => p.online !== false).length} 人`, '');
    refreshUi();
    sendLocalState(nowMs(), true);
  }

  function onResult(m) {
    const res = {
      duration: Number(m.duration) || 0, relays: Number(m.relays) || 0, outcome: String(m.outcome || 'abort'),
      score: Number(m.score) || 0, party: Array.isArray(m.party) ? m.party : [],
      from: m.from || '', at: m.at || 0, recordedAt: m.recordedAt || 0,
    };
    if (!once('result:' + (m.recordedAt || m.at || 0) + ':' + res.outcome + ':' + res.score)) return;
    applyResult(res);
  }
  function applyResult(res) {
    lastResult = res;
    resultAt = nowMs();
    resultShown = true;
    phase = 'ended';
    mission.outcome = res.outcome;
    mission.score = res.score;
    showResultOverlay(res, hostAway ? '房主掉线中：结算已保留' : '');
    refreshUi();
  }

  function onResyncRequest(pid) {
    // 主机：给重连/中途加入的队友立刻补发快照 + 任务状态 + 结果
    hostSnapshot();
    sendMissionNow();
    if (lastResult) {
      try { send({ t: 'snapshot', seq: ++snapSeq, e: [], ms: missionCompact(), rs: lastResult }); } catch {}
    }
  }

  function onPong(m) {
    if (pingC && m.c === pingC) {
      rtt = Math.round(nowMs() - pingC);
      rtt = Math.round(rtt * 0.6 + (nowMs() - pingC) * 0.4);
      if (m.serverTime) {
        const off = Number(m.serverTime) + rtt / 2 - Date.now();
        if (isFinite(off)) {
          clockOffset = lastClockAt ? (clockOffset * 0.8 + off * 0.2) : off;
          lastClockAt = nowMs();
        }
      }
    }
    refreshUi();
  }

  function onHello(m) {
    const from = String(m.from || '');
    if (!from || from === you) return;
    peerHashes.set(from, { count: +m.boxCount || 0, hash: +m.boxHash || 0, sum: +m.boxSum || 0 });
    const bad = (+m.boxCount || 0) !== boxInfo.count || (+m.boxHash || 0) !== boxInfo.hash || (+m.boxSum || 0) !== boxInfo.sum;
    if (bad) {
      hashWarn = `哈希不一致（对端 ${m.boxCount}/${(m.boxHash >>> 0).toString(16)}）`;
      if (role === 'host') sendHostEvent({ k: 'hash_mismatch', peer: from, local: boxInfo });
    }
    refreshUi();
  }

  // ---------------------------------------------------------------- 玩家状态上报 / 倒地
  function localFlags(pl) {
    let f = 0;
    if (pl.alive !== false && !selfDead) f |= FLAG.ALIVE;
    if (pl.crouching) f |= FLAG.CROUCH;
    if (pl.sprinting) f |= FLAG.SPRINT;
    if (pl.ads > 0.5) f |= FLAG.ADS;
    if (selfDown || selfDead) f |= FLAG.DOWN;
    return f;
  }

  function sendLocalState(now, force) {
    if (!joined || !G || !G.player) return;
    if (!force && now - lastStateAt < 1000 / TICK.stateHz) return;
    const pl = G.player;
    lastStateAt = now;
    const p = pl.pos || { x: 0, y: 0, z: 0 };
    send({
      t: 'state',
      seq: ++stateSeq,
      p: [r2(p.x), r2(p.y), r2(p.z)],
      yw: r3(pl.yaw || 0),
      pt: r3(pl.pitch || 0),
      hp: selfDead ? 0 : selfDown ? 0 : Math.round(pl.health || 0),
      fl: localFlags(pl),
    });
  }

  function onPeerState(pid, m) {
    if (!joined) return;
    let peer = peers.get(pid);
    if (!peer) {
      peer = {
        samples: [], avatar: null, labelSprite: null, lastPos: null, lastSeen: nowMs(),
        hp: 100, fl: FLAG.ALIVE, shot: { tokens: 18, at: nowMs() },
        down: false, dead: false, downAt: 0, reviveBy: '',
      };
      peers.set(pid, peer);
    }
    const p = vec3(m.p);
    if (!p) return;
    const now = nowMs();
    peer.lastSeen = now;
    peer.lastPos = p;
    peer.hp = +m.hp || 0;
    peer.fl = +m.fl || 0;
    peer.down = !!(peer.fl & FLAG.DOWN);
    peer.samples.push({ rt: now, p: p, yw: +m.yw || 0, pt: +m.pt || 0, fl: peer.fl });
    if (peer.samples.length > 12) peer.samples.splice(0, peer.samples.length - 12);
    // 预览：收到队友 DOWN 但没收到 down 事件（丢包）时兜底标记
    if (peer.down && !peer.dead && !peer.downAt) peer.downAt = now;
    if (!peer.down) { peer.downAt = 0; peer.dead = false; peer.reviveBy = ''; }
    ensureAvatar(pid);
    if (peer.avatar && peer.labelSprite) peer.labelSprite.visible = peer.samples.length > 0;
    refreshUi();
  }

  function broadcastDown() {
    if (role === 'host') hostDowns.set(you, { down: selfDown, dead: selfDead, at: downAt });
    sendHostOrPeerEvent({ k: selfDead ? 'dead' : 'down', pid: you, at: Date.now() + clockOffset });
    sendLocalState(nowMs(), true);
  }
  function sendHostOrPeerEvent(obj) {
    // 任意端都可以发事件：服务器转发时会补 from/at；事件自带 seq 供对端去重
    obj.t = 'event';
    obj.seq = ++hostEvtSeq;
    return send(obj);
  }

  function enterDown() {
    if (selfDown || selfDead || !joined) return;
    selfDown = true;
    selfDead = false;
    downAt = nowMs();
    const pl = G && G.player;
    if (pl) {
      pl.health = 0;
      pl.invulnerable = true;
      pl.sprinting = false;
      pl.ads = 0;
      pl.vel && (pl.vel.x = 0, pl.vel.z = 0);
    }
    broadcastDown();
    showBanner('你已倒地！队友靠近按住 F 可救援（30s）', 'err', 3200);
    refreshUi();
  }

  function markSelfDead() {
    if (selfDead) return;
    selfDead = true;
    const pl = G && G.player;
    if (pl) { pl.enabled = false; pl.vel && (pl.vel.x = 0, pl.vel.z = 0); }
    broadcastDown();
    showBanner('失血过多 — 等待队友清场后从检查点重试', 'err', 3600);
    refreshUi();
  }

  function reviveSelf(byPid, hp) {
    selfDown = false;
    selfDead = false;
    downAt = 0;
    reviveProgress.delete(you);
    const pl = G && G.player;
    if (pl) {
      pl.enabled = true;
      pl.invulnerable = false;
      pl.alive = true;
      pl.health = clamp(Number(hp) || 40, 1, pl.maxHealth || 100);
    }
    sendLocalState(nowMs(), true);
    showBanner('已被 ' + (names.get(byPid) || byPid || '队友') + ' 救起', 'ok', 2200);
    refreshUi();
  }

// ---------------------------------------------------------------- 远端化身
  // 第三人称战术干员：躯干/四肢按关节分组（髋-膝-踝、腰-胸-头、肩-上臂），
  // 持枪动作直接克隆原版第一人称 viewmodel（G.weapon.root：PAC-9 高精度枪模 + 战术手套 + 袖管），
  // 动作由状态旗标（蹲/疾跑/开镜）+ 采样速度/垂直速度驱动：步态两骨 IK、腾空收腿、落地缓冲。
  const AVATAR_COLORS = [0x6ec6ff, 0xffc857, 0x7be495, 0xff8fa3, 0xb39ddb, 0x4dd0c8];
  const AV_REST = { hipsY: 0.98, hipDrop: -0.03, hipX: 0.105, thighLen: 0.45, shinLen: 0.40 };
  let AV_ASSETS = null;
  const AV_ACCENTS = new Map();

  function avatarAccent(T, color) {
    let a = AV_ACCENTS.get(color);
    if (a) return a;
    a = {
      lens: new T.MeshStandardMaterial({ color: color, roughness: 0.2, metalness: 0.35, emissive: color, emissiveIntensity: 0.28, side: T.DoubleSide }),
      band: new T.MeshStandardMaterial({ color: color, roughness: 0.55, metalness: 0.1, side: T.DoubleSide }),
      patch: new T.MeshStandardMaterial({ color: color, roughness: 0.7, metalness: 0.05 }),
    };
    AV_ACCENTS.set(color, a);
    return a;
  }

  // 几何体与基础材质全队共享（每进程只建一次）；只有识别色材质按颜色缓存
  function avatarAssets(T) {
    if (AV_ASSETS) return AV_ASSETS;
    const std = (color, roughness, metalness, extra) => new T.MeshStandardMaterial(Object.assign({ color: color, roughness: roughness, metalness: metalness || 0 }, extra || {}));
    const m = {
      cloth: std(0x2b3138, 0.9, 0.03),
      sleeve: std(0x24303f, 0.92, 0.02),
      pants: std(0x30363d, 0.92, 0.03),
      vest: std(0x3f4a3a, 0.86, 0.05),
      pouch: std(0x4b5642, 0.88, 0.04),
      pack: std(0x394336, 0.88, 0.04),
      rubber: std(0x1a1e22, 0.94, 0.02),
      boot: std(0x1f2327, 0.8, 0.08),
      helmet: std(0x323941, 0.58, 0.22),
      metal: std(0x272c32, 0.4, 0.62),
      polymer: std(0x1f2429, 0.72, 0.24),
      glove: std(0x978c6a, 0.84, 0.03),
      goggleFrame: std(0x15181c, 0.6, 0.3, { side: T.DoubleSide }),
    };
    const g = {
      // 腿/脚
      thigh: new T.CylinderGeometry(0.092, 0.078, 0.45, 10),
      shin: new T.CylinderGeometry(0.073, 0.056, 0.40, 10),
      cuff: new T.CylinderGeometry(0.064, 0.08, 0.09, 10),
      knee: new T.SphereGeometry(0.072, 10, 8),
      bootUpper: new T.BoxGeometry(0.115, 0.13, 0.145),
      bootToe: new T.BoxGeometry(0.112, 0.085, 0.15),
      sole: new T.BoxGeometry(0.125, 0.03, 0.3),
      thighRing: new T.CylinderGeometry(0.097, 0.097, 0.03, 12),
      holster: new T.BoxGeometry(0.05, 0.17, 0.1),
      holsterGrip: new T.BoxGeometry(0.03, 0.085, 0.04),
      dropPouch: new T.BoxGeometry(0.07, 0.13, 0.09),
      // 躯干
      pelvis: new T.CylinderGeometry(0.17, 0.158, 0.18, 12),
      belt: new T.CylinderGeometry(0.178, 0.176, 0.055, 12),
      buckle: new T.BoxGeometry(0.05, 0.045, 0.02),
      beltPouch: new T.BoxGeometry(0.07, 0.095, 0.05),
      abdomen: new T.CylinderGeometry(0.165, 0.152, 0.22, 12),
      chest: new T.CylinderGeometry(0.195, 0.17, 0.3, 12),
      vestBody: new T.CylinderGeometry(0.203, 0.188, 0.28, 12),
      frontPlate: new T.BoxGeometry(0.25, 0.25, 0.04),
      backPlate: new T.BoxGeometry(0.27, 0.27, 0.045),
      strap: new T.BoxGeometry(0.075, 0.05, 0.3),
      magPouch: new T.BoxGeometry(0.062, 0.13, 0.04),
      magTop: new T.BoxGeometry(0.045, 0.045, 0.03),
      adminPouch: new T.BoxGeometry(0.11, 0.07, 0.03),
      radio: new T.BoxGeometry(0.05, 0.11, 0.035),
      antenna: new T.CylinderGeometry(0.006, 0.008, 0.2, 6),
      sidePouch: new T.BoxGeometry(0.04, 0.1, 0.08),
      backpack: new T.BoxGeometry(0.26, 0.3, 0.13),
      packRoll: new T.CylinderGeometry(0.06, 0.06, 0.24, 10),
      packPocket: new T.BoxGeometry(0.055, 0.18, 0.09),
      packBand: new T.BoxGeometry(0.265, 0.04, 0.012),
      // 手臂/手（上臂为关节骨骼，前臂+手用原版 viewmodel 克隆；gloveBox/foreArm 仅作兜底）
      shoulder: new T.SphereGeometry(0.062, 12, 10),
      elbow: new T.SphereGeometry(0.050, 10, 8),
      upperArm: new T.CylinderGeometry(0.056, 0.045, 1, 10),
      foreArm: new T.CylinderGeometry(0.042, 0.052, 1, 10),
      armBand: new T.CylinderGeometry(0.058, 0.058, 0.05, 10, 1, true),
      gloveBox: new T.BoxGeometry(0.075, 0.09, 0.1),
      // 头部
      neck: new T.CylinderGeometry(0.058, 0.068, 0.1, 10),
      head: new T.SphereGeometry(0.105, 14, 12),
      goggleBand: new T.CylinderGeometry(0.104, 0.104, 0.056, 14, 1, true, Math.PI - 0.95, 1.9),
      lensBand: new T.CylinderGeometry(0.106, 0.106, 0.036, 14, 1, true, Math.PI - 0.9, 1.8),
      helmetDome: new T.SphereGeometry(0.142, 16, 10, 0, Math.PI * 2, 0, 1.2),
      helmetBand: new T.CylinderGeometry(0.142, 0.145, 0.03, 16, 1, true),
      nvgMount: new T.BoxGeometry(0.05, 0.05, 0.03),
      rail: new T.BoxGeometry(0.022, 0.035, 0.11),
      earCup: new T.CylinderGeometry(0.042, 0.042, 0.045, 10),
      micBoom: new T.BoxGeometry(0.016, 0.014, 0.13),
      // 步枪（仅作 viewmodel 克隆失败时的兜底，沿 -Z 为枪口方向）
      receiver: new T.BoxGeometry(0.05, 0.09, 0.3),
      handguard: new T.BoxGeometry(0.048, 0.062, 0.3),
      railTop: new T.BoxGeometry(0.03, 0.016, 0.4),
      barrel: new T.CylinderGeometry(0.012, 0.012, 0.22, 8),
      muzzle: new T.CylinderGeometry(0.021, 0.021, 0.07, 10),
      stock: new T.BoxGeometry(0.045, 0.085, 0.24),
      buttPad: new T.BoxGeometry(0.052, 0.11, 0.03),
      pistolGrip: new T.BoxGeometry(0.036, 0.11, 0.05),
      magazine: new T.BoxGeometry(0.032, 0.16, 0.065),
      triggerGuard: new T.BoxGeometry(0.03, 0.012, 0.07),
      sightBase: new T.BoxGeometry(0.045, 0.02, 0.09),
      sightBody: new T.BoxGeometry(0.05, 0.055, 0.07),
      sightGlass: new T.BoxGeometry(0.038, 0.04, 0.006),
      foregrip: new T.CylinderGeometry(0.018, 0.02, 0.11, 8),
    };
    const add = (parent, geo, mat, x, y, z, rx, ry, rz, sx, sy, sz) => {
      const mesh = new T.Mesh(geo, mat);
      mesh.position.set(x || 0, y || 0, z || 0);
      if (rx || ry || rz) mesh.rotation.set(rx || 0, ry || 0, rz || 0);
      if (sx !== undefined) mesh.scale.set(sx, sy === undefined ? sx : sy, sz === undefined ? sx : sz);
      parent.add(mesh);
      return mesh;
    };
    const tmp = {
      v1: new T.Vector3(), v2: new T.Vector3(), v3: new T.Vector3(),
      v4: new T.Vector3(), v5: new T.Vector3(), vDown: new T.Vector3(0, -1, 0),
      q1: new T.Quaternion(), q2: new T.Quaternion(), q3: new T.Quaternion(),
    };
    const poses = {
      // 低姿持枪（枪托贴右肩前，枪口朝左下前方）⇄ 抵肩瞄准（枪口朝正前）
      qLow: new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 0, -1), new T.Vector3(-0.26, -0.29, -0.92).normalize()),
      qAim: new T.Quaternion(),
      pLow: new T.Vector3(0.095, 0.215, -0.20),
      pAim: new T.Vector3(0.125, 0.325, -0.145),
      axisX: new T.Vector3(1, 0, 0),
      axisY: new T.Vector3(0, 1, 0),
    };
    AV_ASSETS = { m: m, g: g, add: add, tmp: tmp, poses: poses };
    return AV_ASSETS;
  }

  // 矢状面两骨腿 IK：目标点相对根节点（脚底 y=0、髋部中轴 z=0）
  function avSolveLeg(leg, hipJY, targetY, targetZ, footPitch) {
    const L1 = AV_REST.thighLen, L2 = AV_REST.shinLen;
    let dy = targetY - hipJY, dz = targetZ;
    let D = Math.sqrt(dy * dy + dz * dz);
    const dMin = Math.abs(L1 - L2) + 0.02, dMax = L1 + L2 - 0.008;
    if (D < dMin) {
      if (D < 1e-4) { dy = -dMin; dz = 0; } else { const k = dMin / D; dy *= k; dz *= k; }
      D = dMin;
    } else if (D > dMax) {
      const k = dMax / D; dy *= k; dz *= k; D = dMax;
    }
    const phi = Math.atan2(-dz, -dy); // 朝前（-Z）为正
    const ca = (L1 * L1 + D * D - L2 * L2) / (2 * L1 * D);
    const cb = (L2 * L2 + D * D - L1 * L1) / (2 * L2 * D);
    const A = Math.acos(Math.max(-1, Math.min(1, ca)));
    const B = Math.acos(Math.max(-1, Math.min(1, cb)));
    const thigh = phi + A;
    const knee = -(A + B);
    const shinRot = thigh + knee;
    leg.hip.rotation.x = thigh;
    leg.knee.rotation.x = knee;
    leg.ankle.rotation.x = -shinRot + footPitch;
  }

  // 上臂骨骼：肩关节 pivot → 袖口末端 target（动态求方向与长度）
  function avPlaceArm(pivot, mesh, elbow, band, sx, sy, sz, tx, ty, tz, tmp, shoulderMat) {
    pivot.position.set(sx, sy, sz);
    const dx = tx - sx, dy = ty - sy, dz = tz - sz;
    const len = Math.max(0.10, Math.min(0.55, Math.sqrt(dx * dx + dy * dy + dz * dz)));
    tmp.v4.set(dx, dy, dz);
    if (tmp.v4.lengthSq() < 1e-8) tmp.v4.set(0, -1, 0);
    tmp.v4.normalize();
    pivot.quaternion.setFromUnitVectors(tmp.vDown, tmp.v4);
    mesh.scale.y = len;
    mesh.position.y = -len * 0.5;
    if (elbow) elbow.position.y = -len;
    if (band) band.position.y = -len * 0.52;
  }

  function ensureAvatar(pid) {
    if (!G || !G.scene || !G.THREE) return null;
    let peer = peers.get(pid);
    if (!peer) return null;
    if (peer.avatar) return peer.avatar;
    const T = G.THREE;
    try {
      const A = avatarAssets(T);
      const g = A.g, m = A.m, add = A.add;
      const group = new T.Group();
      let hash = 0;
      for (let i = 0; i < pid.length; i++) hash = (hash * 31 + pid.charCodeAt(i)) >>> 0;
      const accent = avatarAccent(T, AVATAR_COLORS[hash % AVATAR_COLORS.length]);

      // ---- 骨架根：hips（骨盆 / 腰带，世界 y=0.98 为髋部支点）----
      const hips = new T.Group();
      hips.position.set(0, AV_REST.hipsY, 0);
      group.add(hips);
      add(hips, g.pelvis, m.pants, 0, 0, 0, 0, 0, 0, 1, 1, 0.7);
      add(hips, g.belt, m.rubber, 0, 0.085, 0, 0, 0, 0, 1, 1, 0.72);
      add(hips, g.buckle, m.metal, 0, 0.085, -0.128);
      add(hips, g.beltPouch, m.pouch, -0.16, 0.04, 0.01);
      add(hips, g.beltPouch, m.pouch, 0.16, 0.04, 0.01);
      add(hips, g.beltPouch, m.pouch, 0, 0.03, 0.128);

      // ---- 腿：髋关节(hip) → 膝关节(knee) → 踝关节(ankle) ----
      const buildLeg = (side) => {
        const hip = new T.Group();
        hip.position.set(side * AV_REST.hipX, AV_REST.hipDrop, 0);
        const knee = new T.Group();
        knee.position.set(0, -AV_REST.thighLen, 0);
        const ankle = new T.Group();
        ankle.position.set(0, -AV_REST.shinLen, 0);
        hip.add(knee); knee.add(ankle);
        add(hip, g.thigh, m.pants, 0, -AV_REST.thighLen / 2, 0);
        add(knee, g.knee, m.rubber, 0, -0.015, -0.043, 0, 0, 0, 1.05, 1.1, 0.9);
        add(knee, g.shin, m.pants, 0, -AV_REST.shinLen / 2 + 0.01, 0);
        add(knee, g.cuff, m.pants, 0, -AV_REST.shinLen + 0.035, 0);
        // 靴子：脚底在 ankle 局部 y=-0.10，站立时正好贴地 y=0
        add(ankle, g.bootUpper, m.boot, 0, -0.03, -0.02);
        add(ankle, g.bootToe, m.boot, 0, -0.055, -0.145);
        add(ankle, g.sole, m.rubber, 0, -0.085, -0.075);
        if (side > 0) {
          add(hip, g.thighRing, m.rubber, 0, -0.20, 0);
          add(hip, g.thighRing, m.rubber, 0, -0.31, 0);
          add(hip, g.holster, m.polymer, 0.105, -0.27, 0);
          add(hip, g.holsterGrip, m.polymer, 0.115, -0.16, 0.015, 0, 0, 0.22);
        } else {
          add(hip, g.dropPouch, m.pouch, -0.10, -0.25, 0.01);
        }
        return { hip: hip, knee: knee, ankle: ankle };
      };
      const legL = buildLeg(-1), legR = buildLeg(1);
      hips.add(legL.hip, legR.hip);

      // ---- 躯干（相对 hips y=0.08 → 世界 1.06 为腰部支点） ----
      const torso = new T.Group();
      torso.position.set(0, 0.08, 0);
      hips.add(torso);
      add(torso, g.abdomen, m.cloth, 0, 0.11, 0, 0, 0, 0, 1, 1, 0.68);
      add(torso, g.chest, m.cloth, 0, 0.34, 0, 0, 0, 0, 1, 1, 0.66);
      add(torso, g.vestBody, m.vest, 0, 0.32, 0, 0, 0, 0, 1, 1, 0.7);
      add(torso, g.frontPlate, m.vest, 0, 0.34, -0.14);
      add(torso, g.backPlate, m.vest, 0, 0.35, 0.135);
      add(torso, g.strap, m.vest, -0.11, 0.485, 0);
      add(torso, g.strap, m.vest, 0.11, 0.485, 0);
      for (let i = -1; i <= 1; i++) {
        add(torso, g.magPouch, m.pouch, i * 0.072, 0.23, -0.172);
        add(torso, g.magTop, m.metal, i * 0.072, 0.295, -0.176);
      }
      add(torso, g.adminPouch, m.pouch, 0, 0.405, -0.168);
      add(torso, g.radio, m.rubber, -0.135, 0.4, -0.12, 0, 0.35, 0);
      add(torso, g.antenna, m.rubber, -0.152, 0.555, -0.1, 0, 0, 0.1);
      add(torso, g.sidePouch, m.pouch, -0.19, 0.19, 0);
      add(torso, g.sidePouch, m.pouch, 0.19, 0.19, 0);
      // 背包 + 顶部卷包 + 识别横条
      add(torso, g.backpack, m.pack, 0, 0.33, 0.225);
      add(torso, g.packRoll, m.pack, 0, 0.5, 0.205, 0, 0, Math.PI / 2);
      add(torso, g.packPocket, m.pack, -0.155, 0.3, 0.21);
      add(torso, g.packPocket, m.pack, 0.155, 0.3, 0.21);
      add(torso, g.packBand, accent.patch, 0, 0.41, 0.292);
      add(torso, g.shoulder, m.sleeve, -0.22, 0.43, 0);
      add(torso, g.shoulder, m.sleeve, 0.22, 0.43, 0);

      // ---- 头部（颈部关节，相对躯干 y=0.56 → 世界 1.62） ----
      const head = new T.Group();
      head.position.set(0, 0.56, 0);
      torso.add(head);
      add(head, g.neck, m.cloth, 0, -0.055, 0);
      add(head, g.head, m.cloth, 0, 0.035, 0, 0, 0, 0, 0.93, 1.06, 1);
      add(head, g.goggleBand, m.goggleFrame, 0, 0.045, 0, 0, 0, 0, 0.98, 1, 1.03);
      add(head, g.lensBand, accent.lens, 0, 0.045, 0, 0, 0, 0, 0.985, 1, 1.035);
      add(head, g.helmetDome, m.helmet, 0, 0.07, 0, 0, 0, 0, 0.98, 0.92, 1.08);
      add(head, g.helmetBand, accent.band, 0, 0.085, 0, 0, 0, 0, 0.99, 1, 1.08);
      add(head, g.nvgMount, m.rubber, 0, 0.158, -0.148);
      add(head, g.rail, m.rubber, -0.136, 0.115, 0);
      add(head, g.rail, m.rubber, 0.136, 0.115, 0);
      add(head, g.earCup, m.rubber, -0.118, 0.03, 0.005, 0, 0, Math.PI / 2);
      add(head, g.earCup, m.rubber, 0.118, 0.03, 0.005, 0, 0, Math.PI / 2);
      add(head, g.micBoom, m.rubber, -0.07, -0.045, -0.095, 0.1, 0.55, 0);

      // ---- 上臂关节（肩部 pivot；前臂/手由下面克隆的 viewmodel 提供） ----
      const armR = new T.Group(), armL = new T.Group();
      armR.position.set(0.22, 0.43, 0);
      armL.position.set(-0.22, 0.43, 0);
      torso.add(armR, armL);
      const armMeshR = add(armR, g.upperArm, m.sleeve, 0, -0.16, 0);
      const elbowR = add(armR, g.elbow, m.sleeve, 0, -0.32, 0);
      const armMeshL = add(armL, g.upperArm, m.sleeve, 0, -0.16, 0);
      const elbowL = add(armL, g.elbow, m.sleeve, 0, -0.32, 0);
      const band = add(armL, g.armBand, accent.band, 0, -0.17, 0);

      // ---- 持枪：克隆原版第一人称 viewmodel（PAC-9 枪模 + 战术手套 + 袖管） ----
      const weapon = new T.Group();
      torso.add(weapon);
      let handRRef = null, handLRef = null, clonedVm = false;
      const vmSrc = G.weapon && G.weapon.root;
      if (vmSrc && vmSrc.isObject3D && typeof vmSrc.clone === 'function') {
        try {
          const clone = vmSrc.clone(true);
          clone.position.set(0, 0, 0);
          clone.quaternion.identity();
          clone.scale.set(1, 1, 1);
          clone.traverse((o) => {
            o.layers.set(0); // 原版 viewmodel 在 layer 1（只给第一人称相机），第三人称要进 layer 0
            if (o.isMesh) { o.castShadow = false; o.receiveShadow = true; }
          });
          weapon.add(clone);
          const grps = clone.children.filter((c) => c.isGroup);
          if (grps.length >= 2) { handRRef = grps[grps.length - 2]; handLRef = grps[grps.length - 1]; }
          clonedVm = true;
        } catch (e) {
          console.warn('[coop] viewmodel clone failed, fallback gun', e);
        }
      }
      if (!clonedVm) {
        // 兜底：原版 viewmodel 不可用时的简化枪 + 手套盒
        add(weapon, g.receiver, m.metal, 0, 0, 0);
        add(weapon, g.handguard, m.polymer, 0, 0.004, -0.29);
        add(weapon, g.railTop, m.metal, 0, 0.048, -0.19);
        add(weapon, g.barrel, m.metal, 0, 0.008, -0.52, Math.PI / 2, 0, 0);
        add(weapon, g.muzzle, m.metal, 0, 0.008, -0.635, Math.PI / 2, 0, 0);
        add(weapon, g.stock, m.polymer, 0, -0.012, 0.235);
        add(weapon, g.buttPad, m.rubber, 0, -0.012, 0.365);
        add(weapon, g.pistolGrip, m.polymer, 0, -0.085, 0.085, -0.28, 0, 0);
        add(weapon, g.magazine, m.polymer, 0, -0.115, -0.045, -0.16, 0, 0);
        add(weapon, g.triggerGuard, m.metal, 0, -0.06, 0.03);
        add(weapon, g.sightBase, m.metal, 0, 0.066, -0.02);
        add(weapon, g.sightBody, m.metal, 0, 0.1, -0.02);
        add(weapon, g.sightGlass, accent.lens, 0, 0.102, -0.056);
        add(weapon, g.foregrip, m.polymer, 0, -0.062, -0.26);
        add(weapon, g.gloveBox, m.glove, 0, -0.1, 0.085);
        add(weapon, g.gloveBox, m.glove, 0, -0.11, -0.26);
      }
      // 两只手袖口末端（相对枪本地坐标）：上臂骨骼的末端目标
      const dirR = new T.Vector3(0.27, -0.44, 0.86).normalize();
      const dirL = new T.Vector3(-0.5, -0.35, 0.79).normalize();
      const endR = handRRef ? handRRef.position.clone().addScaledVector(dirR, 0.385) : new T.Vector3(0.09, -0.25, 0.37);
      const endL = handLRef ? handLRef.position.clone().addScaledVector(dirL, 0.385) : new T.Vector3(-0.17, -0.23, 0.0);

      // ---- 名牌 ----
      const label = names.get(pid) || 'player';
      const cv = document.createElement('canvas');
      cv.width = 256; cv.height = 64;
      const ctx = cv.getContext('2d');
      if (ctx) {
        ctx.fillStyle = 'rgba(8,14,20,0.6)';
        ctx.fillRect(28, 8, 200, 48);
        ctx.fillStyle = '#e8f4ff';
        ctx.font = 'bold 30px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label.slice(0, 10), 128, 33);
      }
      const tex = new T.CanvasTexture(cv);
      if ('colorSpace' in tex && T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
      const spr = new T.Sprite(new T.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
      spr.position.set(0, 2.08, 0);
      spr.scale.set(1.5, 0.375, 1);
      group.add(spr);

      group.visible = false;
      G.scene.add(group);
      peer.avatar = group;
      peer.labelSprite = spr;
      peer.bodyMat = accent.patch;
      peer.avatarPos = new T.Vector3();
      peer.parts = {
        hips: hips, torso: torso, head: head, legL: legL, legR: legR,
        armR: armR, armL: armL, armMeshR: armMeshR, armMeshL: armMeshL,
        elbowR: elbowR, elbowL: elbowL, band: band, weapon: weapon,
        endR: endR, endL: endL, hipsBaseY: AV_REST.hipsY,
      };
      peer.anim = {
        speed: 0, walkT: 0, air: 0, airTarget: 0, groundY: null, airStart: 0, lastVy: 0,
        landX: 0, landV: 0, crouch: 0, sprint: 0, ads: 0, gait: 0,
        seed: (hash % 628) / 100, tickT: 0,
      };
      peer.downBlend = 0;
      peer.animSeed = (hash % 628) / 100;
      peer.walkT = 0;
      peer.animSpeed = 0;
      peer.lastTickT = 0;
      return group;
    } catch (e) {
      console.error('[coop] ensureAvatar failed', e);
      return null;
    }
  }

  function dropPeer(pid) {
    const peer = peers.get(pid);
    if (!peer) return;
    if (peer.avatar && peer.avatar.parent) {
      try { peer.avatar.parent.remove(peer.avatar); } catch {}
    }
    peers.delete(pid);
  }

  function destroyAllAvatars() {
    for (const pid of Array.from(peers.keys())) dropPeer(pid);
    peers.clear();
  }

  // 远端位置：100ms 插值缓冲 + 最多 150ms 外推（F-M2-1）
  function interpolatePeer(peer, now) {
    const s = peer.samples;
    if (!s.length) return null;
    const target = now - TICK.interpDelayMs;
    if (s.length === 1) return s[0];
    const first = s[0], last = s[s.length - 1];
    if (target <= first.rt) return first;
    if (target >= last.rt) {
      // 外推：用最近两帧速度，最多 150ms
      const prev = s[s.length - 2];
      const span = Math.max(16, last.rt - prev.rt);
      const ext = clamp((target - last.rt) / span, 0, TICK.extrapMaxMs / span);
      return {
        rt: last.rt, p: [last.p[0] + (last.p[0] - prev.p[0]) * ext, last.p[1] + (last.p[1] - prev.p[1]) * ext, last.p[2] + (last.p[2] - prev.p[2]) * ext],
        yw: last.yw + (last.yw - prev.yw) * ext, pt: last.pt, fl: last.fl,
      };
    }
    for (let i = s.length - 1; i > 0; i--) {
      const a = s[i - 1], b = s[i];
      if (a.rt <= target && target <= b.rt) {
        const t = (target - a.rt) / Math.max(1, b.rt - a.rt);
        let dy = b.yw - a.yw;
        while (dy > Math.PI) dy -= Math.PI * 2;
        while (dy < -Math.PI) dy += Math.PI * 2;
        return {
          rt: target,
          p: [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t, a.p[2] + (b.p[2] - a.p[2]) * t],
          yw: a.yw + dy * t, pt: a.pt + (b.pt - a.pt) * t, fl: b.fl,
        };
      }
    }
    return last;
  }

  function peerVisualPos(peer) {
    if (!peer) return null;
    if (peer.avatar && peer.avatar.visible) return [peer.avatar.position.x, peer.avatar.position.y, peer.avatar.position.z];
    if (peer.lastPos) return peer.lastPos;
    return null;
  }

  function tickAvatars(now) {
    for (const peer of peers.values()) {
      const avatar = peer.avatar;
      if (!avatar) continue;
      const st = interpolatePeer(peer, now);
      if (!st || now - peer.lastSeen > 10000) { avatar.visible = false; continue; }
      const parts = peer.parts, anim = peer.anim;
      const T = G.THREE;
      if (!parts || !anim || !T) continue;
      const A = avatarAssets(T), tmp = A.tmp, poses = A.poses;
      const down = !!(peer.down || peer.dead);
      avatar.visible = true;
      avatar.position.set(st.p[0], st.p[1], st.p[2]);
      avatar.rotation.y = st.yw;

      const dt = Math.min(0.1, Math.max(0.001, (now - (anim.tickT || now)) / 1000));
      anim.tickT = now;

      // ---- 采样速度 / 垂直速度 ----
      let spd = 0, vy = 0;
      const s = peer.samples;
      if (s && s.length >= 2) {
        const a = s[s.length - 2], b = s[s.length - 1];
        const span = Math.max(16, b.rt - a.rt);
        const hd = Math.hypot(b.p[0] - a.p[0], b.p[2] - a.p[2]);
        if (hd > 0.008) spd = Math.min(8.5, hd / (span / 1000));
        vy = (b.p[1] - a.p[1]) / (span / 1000);
      }
      anim.speed += (spd - anim.speed) * Math.min(1, dt * 10);
      const asSpeed = anim.speed;

      // ---- 垂直状态：离地 / 落地缓冲（远端只有位置采样，用高度差 + 垂直速度判定腾空）----
      const py = st.p[1];
      if (anim.groundY == null) anim.groundY = py;
      if (!anim.airTarget) {
        const above = py - anim.groundY;
        if (!down && above > 0.055 && vy > 0.45) {
          anim.airTarget = 1; anim.airStart = now; anim.lastVy = vy;
        } else if (!down && above < -0.30) {
          anim.groundY = py; // 被传送/瞬移
        } else if (!down && vy < -2.4 && above < 0.06) {
          anim.airTarget = 1; anim.airStart = now; // 走下高台开始坠落
        } else {
          anim.groundY += (py - anim.groundY) * Math.min(1, dt * 12); // 贴地：跟随楼梯/斜坡
        }
      } else {
        const above = py - anim.groundY;
        // 落地只认「贴近地面」或「已经落到原地面以下并稳住」，避免在最高点短暂 vy≈0 时误判落地
        const hitGround = above <= 0.06 && vy < 0.35;
        const settledLow = above <= 0.16 && Math.abs(vy) < 0.35;
        if (hitGround || (now - anim.airStart > 300 && settledLow) || down || now - anim.airStart > 2600) {
          const vImpact = Math.min(vy, anim.lastVy || vy);
          if (vImpact < -1.1) anim.landV = Math.max(-3.6, Math.min(-0.8, vImpact * 0.5));
          anim.airTarget = 0;
          anim.groundY = py;
        }
      }
      const prevAir = anim.air;
      anim.air += ((anim.airTarget ? 1 : 0) - anim.air) * Math.min(1, dt * 13);
      anim.air = Math.max(0, Math.min(1, anim.air));
      const air = anim.air;
      // 刚落地那一下给一个缓冲冲击（即使速度采样丢了也保证有下蹲回弹）
      if (prevAir > 0.35 && anim.airTarget === 0 && !anim._landed) {
        anim.landV = Math.min(anim.landV, -1.3);
        anim._landed = true;
        setTimeout(() => { anim._landed = false; }, 350);
      }
      anim.lastVy = vy;
      // 落地阻尼弹簧（负值 = 下蹲，随后回弹）
      anim.landV += (-96 * anim.landX - 13.5 * anim.landV) * dt;
      anim.landX = Math.max(-0.27, Math.min(0.06, anim.landX + anim.landV * dt));
      const landAmt = Math.max(0, -anim.landX);

      // ---- 状态旗标：蹲 / 疾跑 / 开镜 ----
      const fl = st.fl || peer.fl || 0;
      const tCrouch = down ? 0 : (fl & FLAG.CROUCH) ? 1 : 0;
      const tSprint = down ? 0 : ((fl & FLAG.SPRINT) ? 1 : 0) * (asSpeed > 1.2 ? 1 : 0.35);
      const tAds = down ? 0 : (fl & FLAG.ADS) ? 1 : 0;
      anim.crouch += (tCrouch - anim.crouch) * Math.min(1, dt * 9);
      anim.sprint += (tSprint - anim.sprint) * Math.min(1, dt * 7);
      anim.ads += (tAds - anim.ads) * Math.min(1, dt * 12);
      const crouch = anim.crouch, sprint = anim.sprint, ads = anim.ads;

      // ---- 步态相位 ----
      const gaitTarget = Math.min(1, asSpeed / 3.8);
      anim.gait += (gaitTarget - anim.gait) * Math.min(1, dt * 8);
      const gait = anim.gait;
      if (gait > 0.02 && air < 0.5) anim.walkT += dt * (1.4 + asSpeed * 1.75);
      const ph = anim.walkT;

      peer.downBlend = (peer.downBlend || 0) + ((down ? 1 : 0) - (peer.downBlend || 0)) * Math.min(1, dt * 10);
      const downBlend = peer.downBlend;
      avatar.rotation.z = downBlend * 1.25;

      // ---- 髋部：基础 - 蹲 - 落地缓冲 + 步态起伏；倒地整体下沉 ----
      const crouchDrop = crouch * 0.27;
      const bob = -0.024 * gait * (1 - Math.abs(Math.cos(ph)));
      const hipsY = parts.hipsBaseY - crouchDrop + anim.landX + bob - air * 0.02 - downBlend * 0.30;
      parts.hips.position.y = hipsY;
      parts.hips.rotation.y = Math.sin(ph) * gait * 0.055 * (1 - downBlend);
      parts.hips.rotation.z = -Math.sin(ph) * gait * 0.035 * (1 - downBlend);

      // ---- 腿：两骨 IK（站姿/蹲/走跑/腾空收腿统一由脚目标驱动）----
      const S = Math.min(0.46, 0.04 + asSpeed * 0.095) * Math.min(1, 0.25 + gait);
      const H = Math.min(0.26, 0.035 + asSpeed * 0.048) * Math.min(1, 0.25 + gait);
      const hipJY = hipsY + AV_REST.hipDrop;
      const szL = -S * Math.sin(ph);
      const liftL = H * Math.max(0, Math.cos(ph));
      const szR = S * Math.sin(ph);
      const liftR = H * Math.max(0, -Math.cos(ph));
      // 腾空收腿：左腿屈膝前收、右腿后摆
      let tyL = 0.10 + liftL, tzL = szL;
      let tyR = 0.10 + liftR, tzR = szR;
      if (air > 0.001) {
        tyL += (hipJY - 0.33 - tyL) * air; tzL += (-0.34 - tzL) * air;
        tyR += (hipJY - 0.53 - tyR) * air; tzR += (0.34 - tzR) * air;
      }
      avSolveLeg(parts.legL, hipJY, tyL, tzL, (liftL / Math.max(0.001, H)) * 0.22 * (1 - air) - air * 0.36);
      avSolveLeg(parts.legR, hipJY, tyR, tzR, (liftR / Math.max(0.001, H)) * 0.22 * (1 - air) - air * 0.08);
      if (downBlend > 0.01) {
        const b = downBlend;
        parts.legL.hip.rotation.x = parts.legL.hip.rotation.x * (1 - b) + (-0.42) * b;
        parts.legL.knee.rotation.x = parts.legL.knee.rotation.x * (1 - b) + (-1.02) * b;
        parts.legL.ankle.rotation.x = parts.legL.ankle.rotation.x * (1 - b) + (0.55) * b;
        parts.legR.hip.rotation.x = parts.legR.hip.rotation.x * (1 - b) + (0.14) * b;
        parts.legR.knee.rotation.x = parts.legR.knee.rotation.x * (1 - b) + (-0.50) * b;
        parts.legR.ankle.rotation.x = parts.legR.ankle.rotation.x * (1 - b) + (0.30) * b;
      }

      // ---- 躯干 / 头部：前倾、扭腰、呼吸、抬头低头 ----
      const breathe = Math.sin(now * 0.0017 + anim.seed) * 0.011;
      const lean = (0.03 * gait + 0.09 * sprint + 0.13 * crouch + 0.14 * air + 1.15 * landAmt) * (1 - downBlend);
      parts.torso.rotation.x = lean + breathe * 0.3 - downBlend * 0.05;
      parts.torso.rotation.y = Math.sin(ph) * 0.14 * gait * (1 - downBlend) + downBlend * 0.15;
      parts.torso.rotation.z = -Math.sin(ph) * 0.03 * gait * (1 - downBlend);
      parts.torso.position.y = 0.08;
      parts.head.rotation.x = Math.max(-0.55, Math.min(0.55, (st.pt || 0) * 0.45)) * (1 - downBlend) - lean * 0.55 + breathe * 0.4;
      parts.head.rotation.y = -parts.torso.rotation.y * 0.7;
      parts.head.rotation.z = downBlend * 0.2;

      // ---- 持枪姿态：低姿 ⇄ 抵肩瞄准，疾跑压枪 / 腾空抬枪 / 行走起伏 ----
      const wq = tmp.q1.copy(poses.qLow).slerp(poses.qAim, ads);
      const extraPitch = (-0.11 * sprint * (1 - ads) + 0.10 * air * (1 - ads) + 0.03 * crouch) * (1 - downBlend);
      if (Math.abs(extraPitch) > 0.0001) wq.multiply(tmp.q2.setFromAxisAngle(poses.axisX, extraPitch));
      const wp = tmp.v1.copy(poses.pLow).lerp(poses.pAim, ads);
      wp.y += Math.sin(ph * 2) * 0.011 * gait + 0.065 * air - 0.02 * crouch;
      wp.x += Math.sin(ph) * 0.012 * gait;
      wp.z += Math.sin(ph * 2 + 0.6) * 0.008 * gait;
      if (downBlend > 0.001) {
        wp.y -= downBlend * 0.26;
        wp.x += downBlend * 0.05;
        wq.slerp(tmp.q2.setFromAxisAngle(poses.axisX, 0.55), downBlend);
      }
      parts.weapon.position.copy(wp);
      parts.weapon.quaternion.copy(wq);
      parts.weapon.updateMatrix();

      // ---- 上臂骨骼：肩 → 袖口末端（随持枪姿态实时更新） ----
      const tR = tmp.v2.copy(parts.endR).applyMatrix4(parts.weapon.matrix);
      const tL = tmp.v3.copy(parts.endL).applyMatrix4(parts.weapon.matrix);
      avPlaceArm(parts.armR, parts.armMeshR, parts.elbowR, null, 0.22, 0.43, 0, tR.x, tR.y, tR.z, tmp);
      avPlaceArm(parts.armL, parts.armMeshL, parts.elbowL, parts.band, -0.22, 0.43, 0, tL.x, tL.y, tL.z, tmp);

      // LOD：远处隐藏名字牌（F-M2-3）
      if (peer.labelSprite) {
        let dist = 999;
        const lp = G && G.player && G.player.pos;
        if (lp) dist = Math.hypot(lp.x - avatar.position.x, lp.y - avatar.position.y, lp.z - avatar.position.z);
        peer.labelSprite.visible = !peer.dead && dist < 38;
      }
    }
  }

  // ---------------------------------------------------------------- 主机：快照 / 平衡 / 任务状态机
  function applyPartyBalance(n) {
    if (!G || !G.game || role !== 'host') return;
    const cnt = Math.max(2, Math.min(4, n || 2));
    const flow = G.game.flow || {};
    const scale = flow.mpScale && flow.mpScale[cnt];
    if (!scale) return;
    if (!baseWaves.length && Array.isArray(flow.waves)) {
      for (const w of flow.waves) baseWaves.push({ gull: w.gull, hound: w.hound });
    }
    if (cnt === teamBalanceN) return;
    teamBalanceN = cnt;
    try {
      flow.maxAlive = scale.alive;
      if (baseWaves.length) {
        flow.waves = baseWaves.map((w) => ({
          gull: Math.max(w.gull, Math.round(w.gull * scale.wave)),
          hound: Math.max(w.hound, Math.round(w.hound * scale.wave)),
        }));
      }
      const tune = G.enemies && G.enemies.debug && G.enemies.debug.tune;
      if (tune) {
        tune.maxTokens = scale.tokens;
        tune.maxTokensCrowd = scale.tokens + 1;
      }
    } catch (e) { console.warn('[coop] applyPartyBalance', e); }
  }

  function missionCompact() {
    const run = G && G.game && G.game.run;
    if (!run) return [0, 3, 0, 0, 0];
    let mask = 0;
    for (let i = 0; i < run.relays.length; i++) if (run.relays[i] && run.relays[i].cut) mask |= (1 << i);
    return [run.cut | 0, run.relays.length | 0, run.allCut ? 1 : 0, Math.round((run.time || 0) * 10) / 10, mask];
  }

  function sendMissionNow() {
    if (role !== 'host' || !G || !G.game) return;
    const run = G.game.run;
    if (!run) return;
    const relays = [];
    let progId = '', progT = 0;
    for (const r of run.relays) {
      relays.push(r && r.cut ? 1 : 0);
      if (r && r.cutting && !r.cut) { progId = r.id || ''; progT = Math.min(1, (r.t || 0)); }
    }
    // 远端队友代理切割进度
    if (!progId && mission.cutProg && mission.cutProg.id && mission.cutProg.t > 0) { progId = mission.cutProg.id; progT = mission.cutProg.t; }
    const payload = {
      k: 'mission', cut: run.cut | 0, total: run.relays.length | 0, allCut: run.allCut ? 1 : 0,
      time: Math.round((run.time || 0) * 10) / 10, mask: relays, progId: progId, progT: Math.round(progT * 100) / 100,
      state: String(G.game.state || ''), extracted: mission.teamExtracted ? 1 : 0,
      failed: mission.failed ? 1 : 0, outcome: mission.outcome || '',
    };
    seenEvents.set('mission:' + (hostEvtSeq + 1), nowMs());
    hostEvtSeq++;
    payload.t = 'event'; payload.seq = hostEvtSeq; payload.hostTime = Date.now() + clockOffset;
    send(payload);
    mission.lastMissionAt = nowMs();
  }

  function hostSnapshot() {
    if (!G || !G.enemies) return;
    const list = G.enemies.list || [];
    const ents = [];
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!e || !e.active) continue;
      if (!e.alive && !(e.dieT > 0)) continue;
      ents.push([e.id, e.type === 'gull' ? 'g' : 'h', r2(e.pos.x), r2(e.pos.y), r2(e.pos.z), r3(e.yaw || 0), Math.round(e.hp), e.alive ? 1 : 0]);
    }
    const now = nowMs();
    let msg = { t: 'snapshot', seq: ++snapSeq, e: ents, ms: missionCompact() };
    // 关键结果重发兜底（F-M2-1）：最近 15s 内每秒随快照带一次
    if (lastResult && now - resultAt < 15000 && now - lastResendAt > 900) {
      msg.rs = lastResult;
      lastResendAt = now;
    }
    while (ents.length > 0 && JSON.stringify(msg).length > 1900) {
      ents.pop();
      msg = { t: 'snapshot', seq: snapSeq, e: ents, ms: msg.ms };
      if (msg.rs) delete msg.rs;
    }
    if (JSON.stringify(msg).length > 1900) delete msg.rs;
    send(msg);
  }

  // 主机任务 tick（20Hz）：汇总队友交互（切继电器 / 救援）、校验撤离、队伍全灭
  function hostMissionTick(now, dt) {
    if (!G || !G.game || !G.game.run) return;
    const run = G.game.run;
    mission.cut = run.cut | 0; mission.total = run.relays.length | 0; mission.allCut = !!run.allCut;
    // 1) 队友代理切割继电器：peer 上报 cutHold id，校验距离
    for (const [pid, hold] of Array.from(hostRelayHold.entries())) {
      if (now - hold.lastAt > 700) { hostRelayHold.delete(pid); continue; }
      const relay = run.relays.find((r) => r && !r.cut && (r.id === hold.id || hold.id === ''));
      if (!relay) continue;
      const peer = peers.get(pid);
      const pos = peer && peer.lastPos;
      if (!pos) continue;
      if (!peer || peer.down || peer.dead) continue;
      const rp = relay.o && relay.o.pos;
      if (!rp) continue;
      if (Math.hypot(pos[0] - rp.x, pos[2] - rp.z) > RELAY_PROXY_RANGE || Math.abs(pos[1] - (rp.y || 0)) > 3) continue;
      mission.cutProg.by = pid;
      mission.cutProg.id = relay.id || '';
      mission.cutProg.t = Math.min(1, (mission.cutProg.t || 0) + dt / 2.4);
      if (mission.cutProg.t >= 1) {
        mission.cutProg.t = 0; mission.cutProg.id = '';
        try { if (typeof G.game.debugCut === 'function') G.game.debugCut(); } catch {}
        sendMissionNow();
      }
    }
    if (!hostRelayHold.size && mission.cutProg.by && !mission.cutProg.id) { mission.cutProg.t = 0; }

    // 2) 救援进度
    for (const [key, h] of Array.from(hostReviveHold.entries())) {
      if (now - h.lastAt > 700) { hostReviveHold.delete(key); reviveProgress.delete(h.target); continue; }
      const targetDown = h.target === you ? selfDown : (hostDowns.get(h.target) || {}).down;
      const targetDead = h.target === you ? selfDead : (hostDowns.get(h.target) || {}).dead;
      const byDown = h.by === you ? (selfDown || selfDead) : ((hostDowns.get(h.by) || {}).down === true || (hostDowns.get(h.by) || {}).dead === true);
      if (!targetDown || targetDead || byDown) { hostReviveHold.delete(key); reviveProgress.delete(h.target); continue; }
      const tp = h.target === you ? (G.player ? [G.player.pos.x, G.player.pos.y, G.player.pos.z] : null) : (peers.get(h.target) && peers.get(h.target).lastPos);
      const bp = h.by === you ? (G.player ? [G.player.pos.x, G.player.pos.y, G.player.pos.z] : null) : (peers.get(h.by) && peers.get(h.by).lastPos);
      if (tp && bp && distXZ(tp, bp) > REVIVE_RANGE + 0.6) { reviveProgress.delete(h.target); continue; }
      h.prog = Math.min(1, (h.prog || 0) + dt * 1000 / REVIVE_MS);
      reviveProgress.set(h.target, { by: h.by, t: h.prog, until: now + 800 });
      if (h.prog >= 1) {
        hostReviveHold.delete(key);
        reviveProgress.delete(h.target);
        if (h.target === you) { reviveSelf(h.by, 40); } else {
          const hp = hostDowns.get(h.target);
          if (hp) { hp.down = false; hp.dead = false; hp.at = 0; }
          const pp = peers.get(h.target);
          if (pp) { pp.down = false; pp.dead = false; pp.downAt = 0; pp.reviveBy = ''; }
        }
        sendHostEvent({ k: 'revived', pid: h.target, by: h.by, hp: 40 });
        // 由主机统一记账：谁完成的救援记到谁头上（party 统计 / 评分用，F-M1-2/F-M1-3）
        if (h.by === you) ownRevives++;
        else if (h.by) peerRevives.set(h.by, (peerRevives.get(h.by) || 0) + 1);
        showBanner(`${names.get(h.target) || h.target} 已被救起`, 'ok', 1800);
      }
    }
    // 定期广播救援进度（4Hz 左右）
    if (hostReviveHold.size && now - (hostMissionTick._rpAt || 0) > 250) {
      hostMissionTick._rpAt = now;
      for (const [target, rp] of reviveProgress.entries()) {
        sendHostEvent({ k: 'revive_progress', pid: target, by: rp.by, t: Math.round(rp.t * 100) / 100 });
      }
    }

    // 3) 全员进圈撤离（F-M1-2）
    const ext = G.level && G.level.extraction;
    if (run.allCut && ext && ext.pos && !mission.failed && !resultShown) {
      const rad = ext.radius || 2.5;
      const inZone = (pos) => {
        if (!pos) return false;
        const lp = G.player.pos;
        return Math.hypot(pos[0] - ext.pos.x, pos[2] - ext.pos.z) < rad + 0.4 && Math.abs(pos[1] - (ext.pos.y || 0)) < 3.8;
      };
      let allIn = true;
      let any = false;
      for (const pl of roster) {
        if (!pl || pl.online === false) continue;
        any = true;
        if (pl.id === you) { if (!inZone([G.player.pos.x, G.player.pos.y, G.player.pos.z])) allIn = false; }
        else {
          const peer = peers.get(pl.id);
          if (!peer || !inZone(peer.lastPos)) allIn = false;
        }
        if (!allIn) break;
      }
      hostMissionTick.allInZone = any && allIn;
    } else {
      hostMissionTick.allInZone = false;
    }

    // 4) 全员倒地 → 失败
    if (mission.started && !mission.failed && !resultShown && (phase === 'playing')) {
      let anyOnline = false;
      let allDown = true;
      for (const pl of roster) {
        if (!pl || pl.online === false) continue;
        anyOnline = true;
        if (pl.id === you) {
          if (selfDown || selfDead) { /* down */ } else allDown = false;
        } else {
          const d = hostDowns.get(pl.id);
          const peer = peers.get(pl.id);
          const down = (d && (d.down || d.dead)) || (peer && (peer.down || peer.dead));
          if (!down) allDown = false;
        }
        if (!allDown) break;
      }
      if (anyOnline && allDown && roster.some((p) => p && p.online !== false)) {
        // 单人房不判负（至少 2 人）
        if (roster.filter((p) => p && p.online !== false).length >= 1 && missionHostAllDown()) teamDown();
      }
    }
    // 5) 主机本人倒地的 30s 失血
    if (selfDown && !selfDead && now - downAt > DOWN_MS) markSelfDead();
  }
  function missionHostAllDown() { return true; }

  function teamDown() {
    if (mission.failed || resultShown) return;
    mission.failed = true;
    mission.outcome = 'fail';
    mission.failedAt = nowMs();
    sendHostEvent({ k: 'team_down' });
    showBanner('全员倒地 — 任务失败', 'err', 0);
    setTimeout(() => { if (role === 'host' && !resultShown) hostSendResult('fail'); }, 350);
  }

  function computeScore(outcome) {
    const run = G && G.game && G.game.run;
    const time = run ? Math.max(0, run.time || 0) : 0;
    const relays = run ? (run.cut | 0) : 0;
    let kills = 0;
    try { kills = (G.combat && G.combat.stats && G.combat.stats.kills) || 0; } catch {}
    let revives = ownRevives;
    for (const v of peerRevives.values()) revives += v;
    if (outcome === 'win') {
      const timeBonus = Math.max(0, 300 - time) * 4;
      return clamp(Math.round(1000 + relays * 800 + timeBonus + kills * 50 + revives * 120), 0, 1000000);
    }
    return clamp(Math.round(relays * 500 + kills * 40 + revives * 80), 0, 1000000);
  }
  let ownRevives = 0;

  function hostSendResult(outcome) {
    if (role !== 'host' || !G || !G.game || !G.game.run) return;
    const run = G.game.run;
    const party = [];
    for (const pl of roster) {
      if (!pl || !pl.id) continue;
      let kills = 0;
      if (pl.id === you) {
        try { kills = (G.combat && G.combat.stats && G.combat.stats.kills) || 0; } catch {}
        party.push({ id: you, kills: kills | 0, revives: ownRevives | 0 });
      } else {
        const k = peerKills.get(pl.id) || 0;
        const rv = peerRevives.get(pl.id) || 0;
        party.push({ id: pl.id, kills: k | 0, revives: rv | 0 });
      }
    }
    const duration = clamp(Math.round(run.time || 0), 0, 10800);
    const relays = clamp(run.cut | 0, 0, 3);
    const score = computeScore(outcome);
    mission.outcome = outcome;
    mission.score = score;
    lastResult = {
      duration: duration, relays: relays, outcome: outcome, score: score,
      party: party.map((p) => ({ pid: p.id, name: names.get(p.id) || 'guest', kills: p.kills, revives: p.revives })),
      from: you, at: Date.now() + clockOffset, recordedAt: Date.now() + clockOffset,
    };
    resultAt = nowMs();
    lastResendAt = 0;
    send({ t: 'result', duration: duration, relays: relays, outcome: outcome, score: score, players: party });
    // 兜底：若 1.2s 内没收到服务器 result 广播（极端丢帧），重发一次（服务端幂等拒绝重复，但快照 rs 也会兜底）
    setTimeout(() => {
      if (role === 'host' && !resultShown && lastResult) {
        send({ t: 'result', duration: duration, relays: relays, outcome: outcome, score: score, players: party });
      }
    }, 1400);
  }
  const peerKills = new Map();
  const peerRevives = new Map();

  // ---------------------------------------------------------------- 事件（去重 / 任务 / 救援 / 命中）
  function onRemoteEvent(m) {
    const k = String(m.k || '');
    const from = String(m.from || '');
    const key = `${from}:${k}:${m.seq || 0}`;
    if (!once(key)) return;

    if (k === 'mission') {
      if (role === 'host') return;
      applyMission(m);
      return;
    }
    if (k === 'down' || k === 'dead') {
      const pid = String(m.pid || from);
      if (pid === you) return;
      let peer = peers.get(pid);
      if (!peer) {
        peer = { samples: [], avatar: null, labelSprite: null, lastPos: null, lastSeen: nowMs(), hp: 0, fl: 0, shot: { tokens: 18, at: nowMs() }, down: true, dead: k === 'dead', downAt: nowMs(), reviveBy: '' };
        peers.set(pid, peer);
      }
      peer.down = true;
      peer.dead = k === 'dead';
      if (!peer.downAt) peer.downAt = nowMs();
      peer.hp = 0;
      hostDowns.set(pid, { down: true, dead: peer.dead, at: Number(m.at) || Date.now() + clockOffset });
      showBanner(`${names.get(pid) || pid} ${peer.dead ? '已阵亡' : '倒地了！靠近按住 F 救援'}`, 'err', 3000);
      refreshUi();
      return;
    }
    if (k === 'revived') {
      const pid = String(m.pid || '');
      const rv = String(m.by || '');
      reviveProgress.delete(pid);
      if (pid === you) {
        reviveSelf(rv, Number(m.hp) || 40);
      } else {
        const peer = peers.get(pid);
        if (peer) { peer.down = false; peer.dead = false; peer.downAt = 0; peer.reviveBy = ''; }
        const hd = hostDowns.get(pid);
        if (hd) { hd.down = false; hd.dead = false; hd.at = 0; }
      }
      // 清理 hold 状态
      for (const [key2, h] of Array.from(hostReviveHold.entries())) if (h.target === pid) hostReviveHold.delete(key2);
      refreshUi();
      return;
    }
    if (k === 'revive_progress') {
      const pid = String(m.pid || '');
      reviveProgress.set(pid, { by: String(m.by || ''), t: clamp(Number(m.t) || 0, 0, 1), until: nowMs() + 900 });
      return;
    }
    if (k === 'revive_hold') {
      if (role !== 'host') return;
      const target = String(m.target || '');
      const by = from;
      const key2 = by + '>' + target;
      if (m.on) {
        const cur = hostReviveHold.get(key2);
        if (cur) { cur.lastAt = nowMs(); } else { hostReviveHold.set(key2, { by: by, target: target, lastAt: nowMs(), prog: 0 }); }
      } else {
        hostReviveHold.delete(key2);
        reviveProgress.delete(target);
      }
      return;
    }
    if (k === 'cut_hold') {
      if (role !== 'host') return;
      const id = String(m.id || '');
      if (m.on) hostRelayHold.set(from, { id: id, lastAt: nowMs() });
      else hostRelayHold.delete(from);
      return;
    }
    if (k === 'team_down') {
      if (role === 'host') return;
      mission.failed = true; mission.outcome = 'fail';
      showBanner('全员倒地 — 任务失败', 'err', 0);
      refreshUi();
      return;
    }
    if (k === 'extraction') {
      if (role === 'host') return;
      mission.teamExtracted = true;
      showBanner('全员到齐，正在撤离…', 'ok', 2600);
      return;
    }
    if (k === 'retry') {
      if (role === 'host') return;
      restartLocalGame(true);
      return;
    }
    if (k === 'radio') {
      const txt = String(m.text || '').slice(0, 140);
      if (txt) {
        try { if (G.hud && G.hud.radio) G.hud.radio(txt, 4); else if (G.hud && G.hud.message) G.hud.message(txt, 4); } catch {}
      }
      return;
    }
    if (k === 'hit') {
      if (role === 'host') return;
      const rec = mirrors.get(m.id);
      if (rec && rec.e) {
        if (typeof m.hp === 'number') rec.e.hp = m.hp;
        if (m.killed || (typeof m.hp === 'number' && m.hp <= 0)) dropMirror(m.id, rec.e);
      }
      return;
    }
    if (k === 'peer_kills') {
      if (role !== 'host') return;
      const kills = Math.max(0, Number(m.kills) | 0);
      peerKills.set(from, kills);
      return;
    }
    if (k === 'hash_mismatch') {
      hashWarn = '主机判定哈希不一致';
      refreshUi();
      return;
    }
  }

  function applyMission(m) {
    if (role === 'host' || !G || !G.game || !G.game.run) return;
    const run = G.game.run;
    mission.syncedAt = nowMs();
    mission.started = true;
    mission.cut = Number(m.cut) || 0;
    mission.total = Number(m.total) || mission.total;
    mission.allCut = !!m.allCut;
    mission.hostTime = Number(m.time) || 0;
    mission.cutProg = { id: String(m.progId || ''), t: Number(m.progT) || 0 };
    mission.remoteExtracted = !!m.extracted;
    if (Number(m.cut) > (run.cut | 0)) {
      // 客户端：按主机进度回放本地继电器切割（HUD/标记/语音一致，敌人仍由快照驱动）
      let guard = 0;
      while ((run.cut | 0) < Number(m.cut) && guard++ < 5) {
        try {
          if (typeof G.game.debugCut === 'function') G.game.debugCut();
          else break;
        } catch { break; }
      }
    }
    if (m.state === 'complete' && m.extracted) mission.teamExtracted = true;
    if (m.failed) {
      mission.failed = true; mission.outcome = 'fail';
      showBanner('全员倒地 — 任务失败', 'err', 0);
    }
    // 远端代理切割时本地提示
    if (mission.cutProg && mission.cutProg.id && mission.cutProg.t > 0) {
      try { if (G.hud && G.hud.setPrompt) G.hud.setPrompt('队友切割中…', mission.cutProg.t); } catch {}
    }
  }

  // 远端开火：主机结算伤害；所有端播弹道/音效（F-M1-6）
  function onRemoteShot(from, m) {
    if (!G || !G.physics || !G.enemies || !G.THREE) return;
    if (!once('shot:' + from + ':' + (m.seq || 0))) return;
    const o = vec3(m.o);
    const dRaw = vec3(m.d);
    if (!o || !dRaw) return;
    const dl = Math.hypot(dRaw[0], dRaw[1], dRaw[2]);
    if (dl < 0.5) return;
    const d = [dRaw[0] / dl, dRaw[1] / dl, dRaw[2] / dl];

    const now = nowMs();
    let peer = peers.get(from);
    if (!peer) {
      peer = { samples: [], avatar: null, labelSprite: null, lastPos: null, lastSeen: now, hp: 100, fl: FLAG.ALIVE, shot: { tokens: 18, at: now }, down: false, dead: false, downAt: 0 };
      peers.set(from, peer);
    }
    // 射速令牌桶：12/s，桶 20
    const elapsed = Math.max(0, (now - peer.shot.at) / 1000);
    peer.shot.tokens = Math.min(20, peer.shot.tokens + elapsed * 12);
    peer.shot.at = now;
    if (peer.down || peer.dead) return;
    if (peer.shot.tokens < 1) return;
    peer.shot.tokens -= 1;

    // 开火点合理性：离该玩家位置不能太远
    if (peer.lastPos && dist3(peer.lastPos, o) > 5.0) return;

    const T = G.THREE;
    const oV = new T.Vector3(o[0], o[1], o[2]);
    const dV = new T.Vector3(d[0], d[1], d[2]);
    let wall = null;
    try { wall = G.physics.raycast(oV, dV, 300); } catch {}
    const maxDist = wall ? wall.dist : 300;

    // 表现：弹道 + 枪声 + 命中特效（各端都播）
    try {
      let end = new T.Vector3().copy(oV).addScaledVector(dV, Math.min(maxDist, 120));
      if (role === 'host') {
        let hit = null;
        try { hit = G.enemies.raycast(oV, dV, maxDist); } catch {}
        if (hit && hit.point) end.copy(hit.point);
      } else {
        const rec = nearestMirrorAlong(oV, dV, maxDist);
        if (rec && rec.hitPoint) end.copy(rec.hitPoint);
      }
      if (G.fx && G.fx.tracer) G.fx.tracer(oV.clone(), end.clone());
      G.events.emit('weapon:fire', { origin: oV.clone(), dir: dV.clone(), remote: from });
    } catch {}

    if (role !== 'host') return;
    let hit = null;
    try { hit = G.enemies.raycast(oV, dV, maxDist); } catch {}
    if (!hit || !hit.enemy || !hit.enemy.alive) return;

    const base = typeof m.dmg === 'number' && isFinite(m.dmg) ? clamp(m.dmg, 1, 40) : 28;
    const mult = hit.part === 'weak' ? 2.2 : 1;
    let killed = false;
    try { killed = hit.enemy.damage(base * mult, hit.point, dV, hit.part) === true; } catch (e) { console.warn('[coop] damage failed', e); }
    hostEvtSeq++;
    const ev = {
      t: 'event', k: 'hit', seq: hostEvtSeq, hostTime: Date.now() + clockOffset,
      id: hit.enemy.id, hp: Math.max(0, Math.round(hit.enemy.hp)), killed: killed ? 1 : 0, part: hit.part || 'body', by: from,
    };
    send(ev);
    if (killed) peerKills.set(from, (peerKills.get(from) || 0) + 1);
  }

  // 客户端近似命中检测：沿射线找镜像敌人（只用于弹道终点表现）
  function nearestMirrorAlong(oV, dV, maxDist) {
    let best = null;
    let bestT = maxDist;
    for (const rec of mirrors.values()) {
      const e = rec.e;
      if (!e || !e.alive) continue;
      const ox = e.pos.x - oV.x, oy = e.pos.y + 0.8 - oV.y, oz = e.pos.z - oV.z;
      const t = ox * dV.x + oy * dV.y + oz * dV.z;
      if (t < 0 || t > bestT) continue;
      const px = oV.x + dV.x * t - e.pos.x, py = oV.y + dV.y * t - (e.pos.y + 0.8), pz = oV.z + dV.z * t - e.pos.z;
      if (px * px + py * py + pz * pz < 1.1 * 1.1) {
        bestT = t;
        best = { hitPoint: new G.THREE.Vector3(oV.x + dV.x * t, oV.y + dV.y * t, oV.z + dV.z * t) };
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- 客户端：快照 + 敌人插值缓冲（150ms）
  function applySnapshot(m) {
    if (!G || !G.enemies || !G.THREE) return;
    const T = G.THREE;
    const now = nowMs();
    const list = Array.isArray(m.e) ? m.e : [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!Array.isArray(a) || a.length < 8) continue;
      const id = a[0], ty = a[1] === 'g' ? 'gull' : 'hound';
      const x = +a[2], y = +a[3], z = +a[4], yw = +a[5] || 0, hp = +a[6] || 0, al = a[7] !== 0;
      if (!isFinite(x) || !isFinite(y) || !isFinite(z)) continue;
      seen.add(id);
      let rec = mirrors.get(id);
      if (!rec) {
        let created = null;
        try {
          const spawnFn = orig.spawn || G.enemies.spawn;
          created = spawnFn.call(G.enemies, ty, new T.Vector3(x, y, z), { passive: true, yaw: yw });
        } catch (err) { created = null; }
        if (!created) continue;
        rec = { e: created, samples: [], lastSeen: now };
        mirrors.set(id, rec);
      }
      rec.lastSeen = now;
      rec.samples.push({ rt: now, p: [x, y, z], yw: yw, hp: hp, al: al });
      if (rec.samples.length > 10) rec.samples.splice(0, rec.samples.length - 10);
    }
    for (const [id, rec] of Array.from(mirrors.entries())) {
      if (!seen.has(id)) dropMirror(id, rec.e);
    }
    // 任务状态（快照内嵌 ms = [cut,total,allCut,time,mask]）
    if (Array.isArray(m.ms) && m.ms.length >= 3) {
      applyMission({ cut: m.ms[0], total: m.ms[1], allCut: m.ms[2] === 1, time: m.ms[3] || 0, mask: null, extracted: 0, state: '' });
    }
    // 结果重发兜底（F-M2-1）
    if (m.rs && typeof m.rs === 'object' && !resultShown) {
      applyResult({
        duration: Number(m.rs.duration) || 0, relays: Number(m.rs.relays) || 0, outcome: String(m.rs.outcome || 'abort'),
        score: Number(m.rs.score) || 0, party: Array.isArray(m.rs.party) ? m.rs.party : [],
        from: m.rs.from || '', at: m.rs.at || 0, recordedAt: m.rs.recordedAt || 0,
      });
    }
  }

  function tickMirrors(now) {
    for (const rec of mirrors.values()) {
      if (now - rec.lastSeen > 3000) continue;
      const e = rec.e;
      if (!e) continue;
      const s = rec.samples;
      if (!s.length) continue;
      const target = now - TICK.enemyDelayMs;
      let p, yw, hp, al;
      if (s.length === 1) { p = s[0].p; yw = s[0].yw; hp = s[0].hp; al = s[0].al; }
      else {
        const first = s[0], last = s[s.length - 1];
        if (target <= first.rt) { p = first.p; yw = first.yw; hp = first.hp; al = first.al; }
        else if (target >= last.rt) {
          const prev = s[s.length - 2];
          const span = Math.max(33, last.rt - prev.rt);
          const ext = clamp((target - last.rt) / span, 0, TICK.extrapMaxMs / span);
          p = [last.p[0] + (last.p[0] - prev.p[0]) * ext, last.p[1] + (last.p[1] - prev.p[1]) * ext, last.p[2] + (last.p[2] - prev.p[2]) * ext];
          yw = last.yw + (last.yw - prev.yw) * ext; hp = last.hp; al = last.al;
        } else {
          let a = first, b = last;
          for (let i = s.length - 1; i > 0; i--) {
            if (s[i - 1].rt <= target && target <= s[i].rt) { a = s[i - 1]; b = s[i]; break; }
          }
          const t = clamp((target - a.rt) / Math.max(1, b.rt - a.rt), 0, 1);
          p = [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t, a.p[2] + (b.p[2] - a.p[2]) * t];
          let dy = b.yw - a.yw;
          while (dy > Math.PI) dy -= Math.PI * 2;
          while (dy < -Math.PI) dy += Math.PI * 2;
          yw = a.yw + dy * t; hp = b.hp; al = b.al;
        }
      }
      e.pos.set(p[0], p[1], p[2]);
      e.yaw = yw;
      e.hp = hp;
      e.alive = al;
      if (e.rig && e.rig.group) {
        e.rig.group.rotation.y = yw;
        // LOD：25m 外只保留可见性，跳过细节动画（F-M2-3）
        const lp = G.player && G.player.pos;
        const dist = lp ? Math.hypot(lp.x - p[0], lp.y - p[1], lp.z - p[2]) : 0;
        e.rig.group.visible = al && dist < 70;
        e.rig.lod = dist > 25 ? 0 : 1;
      }
    }
  }

  function dropMirror(id, e) {
    mirrors.delete(id);
    if (!e) return;
    try { if (e.rig && e.rig.group) e.rig.group.visible = false; } catch {}
    try { if (typeof e._deactivate === 'function') e._deactivate(); } catch {}
    try {
      const list = G.enemies && G.enemies.list;
      if (Array.isArray(list)) {
        const idx = list.indexOf(e);
        if (idx >= 0) list.splice(idx, 1);
      }
    } catch {}
  }

  // ---------------------------------------------------------------- 网络节拍（独立于渲染帧）
  let tickTimer = null;
  let lastTickAt = 0;

  function startTicker() {
    if (tickTimer) return;
    lastTickAt = nowMs();
    tickTimer = setInterval(() => {
      try { mpTick(); } catch (e) {
        lastTickErr = String((e && e.stack) || e);
        if (!errLogged) { errLogged = true; console.error('[coop] mpTick', e); }
      }
    }, 1000 / TICK.stateHz);
  }

  function stopTicker() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  function mpTick() {
    tickCount++;
    const now = nowMs();
    const dt = clamp((now - lastTickAt) / 1000, 0.001, 0.25);
    lastTickAt = now;
    sendLocalState(now, false);
    tickAvatars(now);
    if (role === 'client') tickMirrors(now);

    if (now - lastPingAt >= TICK.pingMs && joined) {
      lastPingAt = now;
      pingC = Math.floor(now);
      send({ t: 'ping', c: pingC });
    }

    if (joined) {
      // 倒地 / 失血 / 移动限制
      if (selfDown && !selfDead) {
        if (now - downAt > DOWN_MS) markSelfDead();
        else if (G && G.player) {
          // 原版脱战回血会把倒地血量从 0 抬起来 → 倒地/阵亡期间每 tick 钉住在 0（F-M1-3）
          G.player.health = 0;
          if (G.player.vel) { G.player.vel.x *= 0.55; G.player.vel.z *= 0.55; }
          G.player.sprinting = false; G.player.ads = 0;
        }
      } else if (selfDead && G && G.player && G.player.vel) {
        G.player.health = 0;
        G.player.vel.x = 0; G.player.vel.z = 0;
      }
      // 玩家交互状态（按住 interact）
      sampleInteract(now);
    }

    if (role === 'host') {
      hostMissionTick(now, dt);
      if (now - lastSnapAt >= 1000 / TICK.snapHz) {
        lastSnapAt = now;
        hostSnapshot();
      }
      if (now - mission.lastMissionAt >= 250) sendMissionNow();
      // 定期把各端击杀数同步（用于结算）
      if (now - (mpTick._kAt || 0) > 1500) {
        mpTick._kAt = now;
        for (const pl of roster) {
          if (!pl || pl.id === you) continue;
          const k = peerKills.get(pl.id) || 0;
          if (k !== mpTick['_k_' + pl.id]) { mpTick['_k_' + pl.id] = k; sendHostEvent({ k: 'peer_kills', pid: pl.id, kills: 0 }); }
        }
      }
    }
    if (role === 'client' && joined && now - (mpTick._kAt || 0) > 1500) {
      mpTick._kAt = now;
      let k = 0;
      try { k = (G && G.combat && G.combat.stats && G.combat.stats.kills) || 0; } catch {}
      sendHostOrPeerEvent({ k: 'peer_kills', kills: k | 0 });
    }
    if (now - (mpTick._uiAt || 0) > 400) {
      mpTick._uiAt = now;
      if (joined) refreshUi();
    }
  }

  // 采样：本端是否按住交互键；决定切继电器 / 救援
  function sampleInteract(now) {
    let held = false;
    try { held = !!(G && G.input && typeof G.input.down === 'function' && G.input.down('interact')); } catch { held = false; }
    interactHeld = held;
    if (held) lastInteractAt = now;
    if (!G || !G.player) return;
    const mePos = [G.player.pos.x, G.player.pos.y, G.player.pos.z];

    // 1) 活着：找附近倒地的队友 → 按住 F 发 revive_hold
    let target = '';
    if (!selfDown && !selfDead && held) {
      let best = REVIVE_RANGE;
      for (const [pid, peer] of peers.entries()) {
        if (!peer.down || peer.dead) continue;
        const pos = peer.lastPos;
        if (!pos) continue;
        const d = distXZ(mePos, pos);
        if (d < best) { best = d; target = pid; }
      }
    }
    if (target) {
      reviveHeldTarget = target;
      if (now - lastReviveSendAt > 200) {
        lastReviveSendAt = now;
        if (role === 'host') {
          const key = you + '>' + target;
          const cur = hostReviveHold.get(key);
          if (cur) cur.lastAt = now; else hostReviveHold.set(key, { by: you, target: target, lastAt: now, prog: 0 });
        } else {
          sendHostOrPeerEvent({ k: 'revive_hold', target: target, on: 1 });
        }
      }
    } else if (reviveHeldTarget) {
      if (role === 'host') hostReviveHold.delete(you + '>' + reviveHeldTarget);
      else sendHostOrPeerEvent({ k: 'revive_hold', target: reviveHeldTarget, on: 0 });
      reviveHeldTarget = '';
    }

    // 2) 客户端：靠近未切继电器并按住 F → 上报 cut_hold（主机校验距离并聚合进度）
    if (role === 'client' && !selfDown && !selfDead && G.game && G.game.run && G.game.state === 'playing') {
      const run = G.game.run;
      let relayId = '';
      if (held) {
        let best = 2.6;
        for (const r of run.relays) {
          if (!r || r.cut || !r.o || !r.o.pos) continue;
          const d = Math.hypot(mePos[0] - r.o.pos.x, mePos[2] - r.o.pos.z);
          if (d < best && Math.abs(mePos[1] - (r.o.pos.y || 0)) < 2.5) { best = d; relayId = r.id || ''; }
        }
      }
      if (relayId) {
        if (now - lastCutSendAt > 200) {
          lastCutSendAt = now;
          sendHostOrPeerEvent({ k: 'cut_hold', id: relayId, on: 1 });
        }
        try { if (G.hud && G.hud.setPrompt) G.hud.setPrompt('切割继电器（全队共享进度）', Math.min(1, mission.cutProg && mission.cutProg.id === relayId ? mission.cutProg.t : 0)); } catch {}
      } else if (now - lastCutSendAt > 400 && mpTick._sentCut !== false) {
        lastCutSendAt = now;
        mpTick._sentCut = false;
        sendHostOrPeerEvent({ k: 'cut_hold', id: '', on: 0 });
      }
      if (relayId) mpTick._sentCut = true;
    }
  }

  // ---------------------------------------------------------------- 包装原版函数
  function installWrappers() {
    if (installed || !G) return;
    installed = true;

    orig.enemiesUpdate = G.enemies.update;
    G.enemies.update = function (dt) {
      if (role === 'host') {
        try { orig.enemiesUpdate.call(G.enemies, dt); } catch (e) { console.error('[coop] enemies.update', e); }
      }
      tickCount++;
    };

    // 游戏主更新：暂停/失败冻结；客户端与主机按规则临时关闭撤离圈判定（全员进圈，F-M1-2）
    orig.gameUpdate = G.game.update;
    G.game.update = function (dt) {
      if (joined && (mission.failed || resultShown)) return false;
      const ext = G.level && G.level.extraction && G.level.extraction.pos;
      let savedY = null;
      try {
        if (ext && joined && G.game.run && G.game.run.allCut && G.player) {
          if (role === 'client' && !mission.teamExtracted) {
            savedY = ext.y; ext.y = G.player.pos.y + 50;
          } else if (role === 'host' && !hostMissionTick.allInZone) {
            savedY = ext.y; ext.y = G.player.pos.y + 50;
          }
        }
      } catch {}
      try {
        return orig.gameUpdate.call(G.game, dt);
      } finally {
        if (savedY !== null) { try { ext.y = savedY; } catch {} }
        // 倒地/阵亡：原版 update 里有脱战回血，每帧强制钉死在 0（F-M1-3）
        if (role && joined && (selfDown || selfDead) && G.player) { try { G.player.health = 0; } catch {} }
      }
    };

    // 玩家受伤：联机下血量归零 → 倒地（不触发原版 player:dead，除全员倒地外）
    if (G.player && typeof G.player.damage === 'function') {
      orig.playerDamage = G.player.damage;
      G.player.damage = function (amount, fromPos) {
        if (role && joined) {
          if (selfDown || selfDead) return;
          const cur = G.player.health || 0;
          if (cur - (Number(amount) || 0) <= 0) {
            enterDown();
            return;
          }
        }
        return orig.playerDamage.call(this, amount, fromPos);
      };
    }

    // 射击：客户端上报；倒地/阵亡不能开枪；主机命中广播
    orig.playerShot = G.combat.playerShot;
    G.combat.playerShot = function (origin, dir, opts) {
      if (role && joined && (selfDown || selfDead)) return null;
      if (role === 'client') {
        try {
          if (origin && dir) {
            send({
              t: 'shot', seq: ++shotSeq,
              o: [r2(origin.x), r2(origin.y), r2(origin.z)],
              d: [r3(dir.x), r3(dir.y), r3(dir.z)],
              dmg: opts && typeof opts.damage === 'number' ? opts.damage : 28,
            });
          }
        } catch {}
        return null;
      }
      const res = orig.playerShot.call(this, origin, dir, opts);
      if (role === 'host' && res && res.enemy) {
        hostEvtSeq++;
        send({
          t: 'event', k: 'hit', seq: hostEvtSeq, hostTime: Date.now() + clockOffset,
          id: res.enemy.id, hp: Math.max(0, Math.round(res.enemy.hp)),
          killed: res.killed ? 1 : 0, part: res.part || 'body', by: you,
        });
      }
      return res;
    };

    if (role === 'client') {
      // 客户端本地不刷怪（必须含 "return null" 字面量：verify_coop_m0 断言）
      orig.spawn = G.enemies.spawn;
      G.enemies.spawn = function () { return null; };
    }
  }

  function teardownWrappers() {
    if (!installed || !G) { installed = false; return; }
    installed = false;
    try {
      if (orig.enemiesUpdate) G.enemies.update = orig.enemiesUpdate;
      if (orig.gameUpdate) G.game.update = orig.gameUpdate;
      if (orig.playerDamage && G.player) G.player.damage = orig.playerDamage;
      if (orig.playerShot) G.combat.playerShot = orig.playerShot;
      if (orig.spawn) G.enemies.spawn = orig.spawn;
    } catch {}
    for (const [id, rec] of Array.from(mirrors.entries())) dropMirror(id, rec.e);
    mirrors.clear();
    orig = { enemiesUpdate: null, playerShot: null, spawn: null, playerDamage: null, gameUpdate: null, playerUpdate: null, inputDown: null, playerReset: null };
  }

  function restartLocalGame(quick) {
    try {
      if (!G || !G.game) return;
      if (G.game.state === 'title' || G.game.state === 'intro' || G.game.state === 'playing' || G.game.state === 'dead' || G.game.state === 'complete') {
        G.game.start({ skipIntro: true, quick: !!quick });
      }
      if (G.player) {
        G.player.enabled = true;
        G.player.invulnerable = false;
        G.player.alive = true;
        if (G.player.health <= 0 || G.player.health > 100) G.player.health = 100;
      }
    } catch (e) { console.warn('[coop] restartLocalGame', e); }
  }

  function ensureGameStarted() {
    if (!G || !G.game) return;
    try {
      if (G.game.state === 'title' && typeof G.game.start === 'function') {
        G.game.start({ skipIntro: true });
      } else if (G.game.state === 'paused' && typeof G.game.resume === 'function') {
        G.game.resume();
      }
    } catch (e) { console.warn('[coop] game.start failed', e); }
  }

  // 失焦自动暂停：联机中不冻结世界
  function hookAutoResume() {
    try {
      if (!G || !G.events || !G.game || typeof G.game.resume !== 'function') return;
      G.events.on('game:state', (ev) => {
        if (!ev) return;
        if (joined && ev.state === 'paused') {
          setTimeout(() => {
            try { if (joined && G.game && G.game.state === 'paused') G.game.resume(); } catch {}
          }, 40);
        }
        if (role === 'host' && joined && ev.state === 'complete' && !resultShown && phase === 'playing') {
          if (!mission.teamExtracted) mission.teamExtracted = true;
          // 广播撤离给客户端（让在圈的客户端也触发原版撤离/结算）
          try { sendHostEvent({ k: 'extraction' }); } catch {}
          setTimeout(() => { if (role === 'host' && !resultShown) hostSendResult('win'); }, 300);
        }
      });
      // 主机：原版任务事件 → 即时广播 + 语音共享
      const onObj = () => { if (role === 'host' && joined) sendMissionNow(); };
      for (const evt of ['objective:progress', 'objective:done', 'objective:all', 'extraction:reached']) {
        try { G.events.on(evt, onObj); } catch {}
      }
      G.events.on('objective:done', (d) => {
        if (role !== 'host' || !joined) return;
        const cut = d && typeof d.index === 'number' ? d.index + 1 : (G.game.run ? G.game.run.cut : 0);
        const total = d && d.total ? d.total : 3;
        let text = cut >= total ? 'All three dark. The boat is holding at the quay ladder, south end. Run.' : (cut === 1 ? 'One relay dark. Machines inbound.' : 'Two dark. It is throwing everything it has left at you.');
        sendHostEvent({ k: 'radio', text: text });
      });
      G.events.on('extraction:reached', () => {
        if (role !== 'host' || !joined) return;
        mission.teamExtracted = true;
        sendHostEvent({ k: 'extraction' });
      });
    } catch (e) { console.warn('[coop] hook game:state', e); }
  }

  // 可见性变化：主机切后台提醒；回到前台补发状态（F-M2-3）
  function hookVisibility() {
    document.addEventListener('visibilitychange', () => {
      try {
        if (!joined) return;
        if (document.hidden) {
          if (role === 'host' && phase === 'playing') {
            showBanner('主机请勿切到后台：页面隐藏会降低 AI 与快照频率', 'err', 5000);
          }
        } else {
          if (role === 'host') { hostSnapshot(); sendMissionNow(); }
          else { send({ t: 'resync', ver: PROTO }); }
          sendLocalState(nowMs(), true);
        }
      } catch {}
    });
  }

  // 右键开镜修复：原版输入层在「未捕获鼠标且 mode=lock」时，任何鼠标按下都只用来请求指针锁定并直接 return，
  // 第一次右键会被吞掉（表现为要按两次右键才开镜）。这里在捕获阶段记下这次右键，等指针锁定成功后
  // 补发一次合成的 mousedown(button=2) 让原版输入层登记 ads，松开时再补发 mouseup 清掉。
  // 右键开镜：改为「点一下开、再点一下关」的切换模式。
  // 原版输入层把右键当成按住（mousedown 登记 ads，任意 mouseup 清除），且在未锁定指针时会吞掉第一次右键去请求锁定。
  // 这里在捕获阶段接管真实右键：按下切换状态、松开被拦截不传到原版；对原版只补发合成的 mousedown/mouseup 来驱动 ads。
  function hookRightClickAds() {
    try {
      const canvas = (G && G.renderer && G.renderer.domElement) || document.getElementById('view') || document.querySelector('canvas');
      if (!canvas || canvas.__coopAdsFix) return;
      canvas.__coopAdsFix = true;
      let pendingToggle = false; // 这次右键用来请求指针锁定，锁定成功后补做一次切换
      const playing = () => { try { return !!(G && G.game && G.game.state === 'playing'); } catch { return false; } };
      const adsActive = () => {
        try { return !!(G && G.input && typeof G.input.down === 'function' && G.input.down('ads')); } catch { return false; }
      };
      const sendSynthetic = (type, buttons) => {
        try { canvas.dispatchEvent(new MouseEvent(type, { button: 2, buttons: buttons, bubbles: true, cancelable: true, view: window })); } catch {}
      };
      const setAds = (on) => { sendSynthetic(on ? 'mousedown' : 'mouseup', on ? 2 : 0); };
      const toggleAds = () => { setAds(!adsActive()); };
      window.addEventListener('mousedown', (ev) => {
        if (ev.button !== 2 || ev.target !== canvas) return;
        if (ev.isTrusted === false) return; // 自己补发的合成事件：放行给原版监听
        try {
          const inp = G && G.input;
          if (!inp || !playing()) return;
          if (inp.mode === 'touch') return;
          if (inp.mode === 'lock' && document.pointerLockElement !== canvas) {
            pendingToggle = true; // 放行给原版：这次按下只负责请求指针锁定，锁定后自动切换
            return;
          }
          ev.preventDefault();
          ev.stopImmediatePropagation();
          toggleAds();
        } catch {}
      }, true);
      window.addEventListener('mouseup', (ev) => {
        if (ev.button !== 2 || ev.isTrusted === false) return;
        try {
          if (ev.target === canvas || document.pointerLockElement === canvas) ev.stopImmediatePropagation();
        } catch {}
      }, true);
      window.addEventListener('blur', () => {
        pendingToggle = false;
        if (adsActive()) setAds(false);
      }, true);
      document.addEventListener('pointerlockchange', () => {
        try {
          if (document.pointerLockElement !== canvas) {
            pendingToggle = false;
            if (adsActive()) setAds(false); // Esc 释放鼠标/暂停时自动关镜，避免状态卡住
            return;
          }
          if (!pendingToggle) return;
          pendingToggle = false;
          if (!playing()) return;
          toggleAds();
        } catch {}
      });
    } catch {}
  }
  // ---------------------------------------------------------------- HUD（F-M1-4）
  const markerEls = new Map();

  function rosterStateOf(pid) {
    if (pid === you) {
      return { hp: selfDead ? 0 : selfDown ? 0 : Math.round((G && G.player && G.player.health) || 0), down: selfDown, dead: selfDead, downAt: downAt };
    }
    const p = peers.get(pid) || {};
    const h = hostDowns.get(pid);
    return {
      hp: p.hp || 0, down: !!(p.down || (h && h.down)), dead: !!(p.dead || (h && h.dead)),
      downAt: p.downAt || (h && h.at) || 0,
    };
  }

  function refreshUi() {
    if (!ui) return;
    // 顶部面板显隐
    const inRoom = joined;
    ui.go.style.display = inRoom ? 'none' : '';
    ui.go.disabled = false;
    ui.leave.style.display = inRoom ? '' : 'none';
    ui.ready.style.display = inRoom && role !== 'host' ? '' : 'none';
    ui.start.style.display = inRoom && role === 'host' && phase === 'waiting' ? '' : 'none';
    if (!inRoom) {
      ui.roster.innerHTML = '';
      ui.chip.style.display = 'none';
      ui.hud.className = '';
      ui.down.className = '';
      for (const el of markerEls.values()) el.el.style.display = 'none';
      renderLobby();
      return;
    }
    ui.lobby.innerHTML = '';
    const me = roster.find((p) => p.id === you);
    if (ui.ready && role !== 'host') {
      ui.ready.textContent = me && me.ready ? '取消准备' : '准备';
    }
    if (ui.start) {
      const others = roster.filter((p) => p.id !== you && p.online !== false);
      const allReady = others.length > 0 && others.every((p) => p.ready === true);
      ui.start.disabled = false;
      ui.start.textContent = allReady ? '开始任务' : '开始任务（有人未准备）';
    }
    // 队伍列表（面板）：名字 / ready / 在线
    const rows = roster.map((pl) => {
      const label = (pl.name || '?') + (pl.id === you ? '（你）' : '') + (pl.host ? ' · 房主' : '');
      let extra;
      if (pl.online === false) extra = '<span class="off">掉线</span>';
      else if (pl.id === hostId) extra = '主机';
      else if (pl.ready) extra = '已准备';
      else extra = '未准备';
      const kick = role === 'host' && pl.id !== you ? ` <button class="small" data-kick="${escapeHtml(pl.id)}">踢</button>` : '';
      return `<div class="cp-pl"><span>${escapeHtml(label)}</span><b>${extra}${kick}</b></div>`;
    });
    ui.roster.innerHTML = rows.join('');
    if (role === 'host') {
      ui.roster.querySelectorAll('[data-kick]').forEach((b) => {
        b.addEventListener('click', () => {
          const pid = b.getAttribute('data-kick');
          if (pid) send({ t: 'kick', pid: pid });
        });
      });
    }

    // chip
    const info = window.__COOP__ ? window.__COOP__.info : null;
    ui.chip.style.display = '';
    const lines = [];
    const phaseZh = phase === 'waiting' ? '等待中' : phase === 'playing' ? '进行中' : phase === 'ended' ? '已结束' : phase;
    lines.push(`房间 ${code} · ${role === 'host' ? '主机（跑 AI）' : '客户端（快照）'} · ${phaseZh}`);
    lines.push(`玩家 ${roster.filter((p) => p.online !== false).length}/${roster.length || 0} · 远端 ${peers.size} · 镜像 ${mirrors.size} · RTT ${rtt || '?'}ms${lastClockAt ? ' · 时钟偏 ' + Math.round(clockOffset) + 'ms' : ''}`);
    lines.push(`任务 继电器 ${mission.cut}/${mission.total}${mission.allCut ? ' · 全员撤离' : ''}${mission.failed ? ' · 失败' : ''}`);
    lines.push(`盒子 ${boxInfo.count} · ${(boxInfo.hash >>> 0).toString(16).padStart(8, '0')}${hashWarn ? ' · ' + hashWarn : ''}`);
    if (info) lines.push(`state=${info.state || '?'} pos=${info.pos ? info.pos.map((v) => v.toFixed(1)).join(',') : '?'} myHp=${info.selfDown ? 0 : Math.round((G.player && G.player.health) || 0)}`);
    ui.chip.textContent = lines.join('\n');

    renderHud();
  }

  function renderHud() {
    if (!ui || !joined) return;
    ui.hud.className = 'on';
    const myHp = selfDead ? 0 : selfDown ? 0 : Math.round((G && G.player && G.player.health) || 0);
    const hpCls = myHp <= 25 ? 'crit' : myHp <= 55 ? 'low' : '';
    const teamRows = roster.map((pl) => {
      const st = rosterStateOf(pl.id);
      const isYou = pl.id === you;
      const online = pl.online !== false;
      let stateTxt = online ? '正常' : '掉线';
      let cls = 'cp-t' + (isYou ? ' you' : '');
      if (st.dead) { stateTxt = '阵亡'; cls += ' dead'; }
      else if (st.down) {
        const left = st.downAt ? Math.max(0, Math.ceil(DOWN_MS / 1000 - (nowMs() - st.downAt) / 1000)) : 30;
        const rp = reviveProgress.get(pl.id);
        stateTxt = rp && rp.t > 0 ? '救援 ' + Math.round(rp.t * 100) + '%' : '倒地 ' + left + 's';
        cls += ' down';
      } else if (online) {
        stateTxt = Math.round(st.hp) + 'HP';
      }
      return `<div class="${cls}">
        <div class="nm">${escapeHtml(pl.name || '?')}${isYou ? ' <i>(你)</i>' : ''}${pl.host ? ' <i>★</i>' : ''}</div>
        <div id="coop-hp" class="${isYou ? hpCls : ''}"><i style="width:${clamp(st.hp, 0, 100)}%"></i></div>
        <div class="st">${escapeHtml(stateTxt)}${isYou ? (rtt ? ' · ' + rtt + 'ms' : '') : (pl.online === false ? '' : ' · 在线')}</div>
      </div>`;
    }).join('');
    ui.hud.innerHTML = `<div class="cp-h">小队 ${escapeHtml(code)} · ${escapeHtml(phase === 'waiting' ? '等待中' : phase === 'playing' ? '进行中' : phase === 'ended' ? '已结束' : phase)}</div>
      <div class="cp-m">继电器 ${mission.cut}/${mission.total}${mission.allCut ? ' · 去撤离点集合' : ''}${mission.failed ? ' · 任务失败' : ''} · 击杀 ${(G && G.combat && G.combat.stats && G.combat.stats.kills) || 0}</div>
      <div class="cp-tm">${teamRows}</div>`;

    // 倒地 / 救援 HUD
    if (selfDown) {
      const left = Math.max(0, Math.ceil(DOWN_MS / 1000 - (nowMs() - downAt) / 1000));
      const rp = reviveProgress.get(you);
      const txt = rp && rp.t > 0
        ? `<div class="cp-ring">救援中 ${Math.round(rp.t * 100)}%</div><div>${escapeHtml(names.get(rp.by) || '队友')} 正在救你</div>`
        : (selfDead ? '<div class="cp-ring">已阵亡</div>' : `<div class="cp-ring">倒地 · ${left}s 后阵亡</div><div>可缓慢爬行；队友靠近按住 F 救援 4 秒</div>`);
      ui.down.innerHTML = txt;
      ui.down.className = 'on';
    } else if (reviveHeldTarget) {
      const rp = reviveProgress.get(reviveHeldTarget);
      const t = rp ? rp.t : 0;
      ui.down.innerHTML = `<div class="cp-ring">救援 ${escapeHtml(names.get(reviveHeldTarget) || reviveHeldTarget)} ${Math.round(t * 100)}%</div><div>按住 F 不要松开（4 秒）</div>`;
      ui.down.className = 'on';
    } else {
      ui.down.className = '';
    }
    updateMarkers();
  }

  function updateMarkers() {
    if (!ui || !G || !G.camera || !G.THREE || !joined) return;
    const cam = G.camera;
    const lp = G.player && G.player.pos ? G.player.pos : { x: 0, y: 0, z: 0 };
    const W = window.innerWidth, H = window.innerHeight;
    const alive = new Set();
    for (const [pid, peer] of peers.entries()) {
      const pos = peerVisualPos(peer);
      if (!pos) continue;
      alive.add(pid);
      let el = markerEls.get(pid);
      if (!el) {
        const d = document.createElement('div');
        d.className = 'cp-mk';
        ui.markers.appendChild(d);
        el = { el: d, html: '' };
        markerEls.set(pid, el);
      }
      const st = rosterStateOf(pid);
      let dist = Math.hypot(pos[0] - lp.x, pos[1] - lp.y, pos[2] - lp.z);
      const down = st.down || st.dead;
      const cls = 'cp-mk' + (st.dead ? ' dead' : down ? ' down' : '');
      let stateTxt = '';
      if (st.dead) stateTxt = ' 阵亡';
      else if (down) {
        const rp = reviveProgress.get(pid);
        const left = st.downAt ? Math.max(0, Math.ceil(DOWN_MS / 1000 - (nowMs() - st.downAt) / 1000)) : 30;
        stateTxt = ' ' + (rp && rp.t > 0 ? '救援' + Math.round(rp.t * 100) + '%' : '倒地' + left + 's');
      }
      const html = `<b>${escapeHtml(names.get(pid) || pid)}</b> ${dist.toFixed(0)}m${stateTxt}<div class="cp-mb"><i style="width:${clamp(st.hp, 0, 100)}%;background:${down ? '#ff8a80' : '#6fe3b0'}"></i></div>`;
      if (el.html !== html) { el.el.innerHTML = html; el.html = html; }
      if (el.el.className !== cls) el.el.className = cls;
      // 投影
      const v = new G.THREE.Vector3(pos[0], pos[1] + 1.95, pos[2]);
      v.project(cam);
      const behind = v.z > 1 || v.z < -1;
      const sx = (v.x * 0.5 + 0.5) * W;
      const sy = (-v.y * 0.5 + 0.5) * H;
      if (behind || sx < -60 || sx > W + 60 || sy < -40 || sy > H + 40) {
        el.el.style.display = 'none';
      } else {
        el.el.style.display = 'block';
        el.el.style.left = sx.toFixed(0) + 'px';
        el.el.style.top = sy.toFixed(0) + 'px';
      }
    }
    for (const [pid, el] of Array.from(markerEls.entries())) {
      if (!alive.has(pid)) { try { el.el.remove(); } catch {} markerEls.delete(pid); }
    }
  }

  function showResultOverlay(res, note) {
    if (!ui) return;
    const title = res.outcome === 'win' ? '撤离成功' : res.outcome === 'fail' ? '任务失败' : '对局中断';
    const partyRows = (res.party || []).map((p) => `<div class="cp-line"><span>${escapeHtml(p.name || '?')}</span><span>击杀 ${Number(p.kills) || 0} · 救援 ${Number(p.revives) || 0}</span></div>`).join('');
    ui.result.innerHTML = `<div class="cp-card">
      <h3>${title} · 结算</h3>
      <div class="cp-line"><span>结果</span><b>${escapeHtml(String(res.outcome || '').toUpperCase())}</b></div>
      <div class="cp-line"><span>用时</span><b>${Math.floor((Number(res.duration) || 0) / 60)}:${String((Number(res.duration) || 0) % 60).padStart(2, '0')}</b></div>
      <div class="cp-line"><span>继电器</span><b>${Number(res.relays) || 0}/3</b></div>
      <div class="cp-line"><span>队伍得分</span><b>${Number(res.score) || 0}</b></div>
      <div class="cp-pt">${partyRows || '<div class="cp-line"><span>无队员数据</span></div>'}</div>
      ${note ? `<div class="cp-note">${escapeHtml(note)}</div>` : ''}
      <button data-act="lobby">返回大厅</button>
    </div>`;
    ui.result.className = 'on';
  }
  function hideResultOverlay() {
    if (!ui) return;
    ui.result.className = '';
    ui.result.innerHTML = '';
  }

  function onHostLost(m) {
    const reason = String(m.reason || 'left');
    const kept = lastResult;
    manualClose = true;
    wantRoom = '';
    reconnectIdx = 0;
    leaveRoomState();
    try { if (ws) ws.close(); } catch {}
    ws = null;
    setStatus(`房主已离开，房间已关闭（${reason}）· 可重新创建/加入`, 'warn');
    if (kept) {
      lastResult = kept; resultShown = true; phase = 'ended';
      showResultOverlay(kept, '房主掉线 / 离开，房间已关闭；本局结算已保留');
    }
    showBanner('房主已离开，房间已关闭', 'err', 0);
    refreshUi();
    startLobbyPoll();
  }

// ---------------------------------------------------------------- 中文界面（原版菜单 / 设置 / HUD / 任务提示本地化）
  // 原版 index.html 要求一字不改，这里在 net.js 里按文本节点做运行时替换（含打字机前缀处理）。
  const ZH_QUALITY = { low: '低', medium: '中', high: '高', ultra: '极致' };
  const ZH_EXACT = {
    // ---- 标题页 ----
    'Port Authority Breach Unit': '港务局破袭小组',
    'Saltline Terminal · 05:42': '盐线码头 · 05:42',
    'SALTLINE': '盐线行动',
    'The port’s security net has gone feral. Cut its three uplinks. Reach the boat.': '港口的安保网络已经失控。切断它的三条上行链路，然后赶到快艇。',
    'Deploy': '开始行动',
    'Settings': '设置',
    'Controls': '操作说明',
    'Every surface, machine and sound is generated in your browser. Nothing is downloaded.': '所有场景、机器与音效都由浏览器实时生成，不下载任何资源。',
    // 标题图例
    'Move': '移动',
    'Look': '视角',
    'Fire': '开火',
    'Aim': '瞄准',
    'Reload': '装填',
    'Cut relay': '切断中继',
    'Jump': '跳跃',
    'Sprint': '疾跑',
    'Crouch': '蹲下',
    'Pause': '暂停',
    'Mouse': '鼠标',
    'LMB': '左键',
    'RMB': '右键',
    'Space': '空格',
    'Shift': 'Shift',
    'Esc': 'Esc',
    'Enter': '回车',
    'Touch': '触屏',
    'Left thumb moves': '左拇指移动',
    'Right thumb looks': '右拇指转视角',
    'Fire · Aim · Reload · Jump on screen': '屏幕上：开火 · 瞄准 · 装填 · 跳跃',
    // ---- 暂停 ----
    'Operation on hold': '行动暂停中',
    'Paused': '已暂停',
    'Click the view to capture the mouse': '点击画面以捕获鼠标',
    'Resume recaptures the mouse.': '继续后将重新捕获鼠标。',
    'Mouse captured — Esc releases it': '鼠标已捕获 — 按 Esc 释放',
    'Mouse capture unavailable — move the mouse to look, rest it at a screen edge to keep turning · click fires · arrows or IJKL also turn': '无法捕获鼠标 — 移动鼠标即可转视角，贴边可继续转向 · 点击开火 · 方向键或 IJKL 也能转向',
    'Touch controls active': '触屏操作已启用',
    'Resume': '继续',
    'Restart mission': '重新开始任务',
    // ---- 阵亡 ----
    'Breacher down': '突入队员倒下',
    'Signal lost': '信号中断',
    'Time survived': '存活时间',
    'Relays cut': '已切断中继',
    'Retry': '重试',
    // ---- 结算 ----
    'Berth 4 · Debrief': '4 号泊位 · 行动总结',
    'Saltline is dark': '盐线已陷入黑暗',
    'Rating': '评级',
    'Clean': '干净利落',
    'Sharp': '犀利',
    'Surgical': '外科手术级',
    'Steady': '稳健',
    'Loud': '动静太大',
    'Messy': '狼狈不堪',
    'Time': '用时',
    'Accuracy': '命中率',
    'Machines destroyed': '击毁机器',
    'Retries': '重试次数',
    'Redeploy': '再次部署',
    // ---- 设置面板 ----
    'Close': '关闭',
    'Graphics quality': '画质',
    'low': '低',
    'medium': '中',
    'high': '高',
    'ultra': '极致',
    'Mouse sensitivity': '鼠标灵敏度',
    'Invert Y': '反转 Y 轴',
    'On': '开',
    'Off': '关',
    'Master volume': '主音量',
    'Field of view': '视野范围',
    'Display': '显示',
    'Enter fullscreen': '进入全屏',
    'Exit fullscreen': '退出全屏',
    'Fullscreen is not available here': '当前环境不支持全屏',
    'Keyboard · Mouse': '键盘 · 鼠标',
    'Left button': '鼠标左键',
    'Right button': '鼠标右键',
    'Hold': '按住',
    'or': '或',
    'Melee': '近战',
    'Left thumb, anywhere': '左拇指，任意位置',
    'Drag the right side': '拖动右侧区域',
    'Hold FIRE, drag to track': '按住开火并拖动跟枪',
    'AIM toggles': '瞄准开关切换',
    'RLD': '装填',
    'JUMP': '跳',
    'Hold USE at a relay': '在中继旁按住 使用',
    'Push the stick fully forward': '摇杆推到最前',
    'Gamepad': '手柄',
    // ---- 地点卡 ----
    'Saltline Terminal · Berth 4 · 05:42': '盐线码头 · 4 号泊位 · 05:42',
    'Port Authority Breach Unit — one breacher, no backup': '港务局破袭小组 — 单兵突入，无后援',
    // ---- HUD ----
    'Objective': '目标',
    'Relays': '中继',
    'Vitals': '生命',
    'Control': '指挥部',
    'Reloading': '装填中',
    'Low ammo': '弹药不足',
    'Empty': '弹药耗尽',
    'R — Reload': 'R — 装填',
    'Cut the three uplink relays': '切断三条上行中继',
    'Cut the last relay': '切断最后一个中继',
    'Get to the boat': '前往快艇',
    'Cut relay A': '切断中继 A',
    'Cut relay B': '切断中继 B',
    'Cut relay C': '切断中继 C',
    // ---- 无线电台词 ----
    'Breacher, this is Control. The Harbormaster holds the berth. Cut its three uplinks — yard, shed, quay.': '突入队员，这里是指挥部。港务长控制着码头。切断它的三条上行链路——堆场、仓库、码头。',
    'It has seen you. Gulls fly, Hounds walk. Put them down.': '它发现你了。海鸥会飞，猎犬会跑。把它们放倒。',
    'One relay dark. It felt that — machines inbound.': '一个中继熄灭了。它感觉到了——机器正在赶来。',
    'Two dark. It is throwing everything it has left at you.': '两个熄灭了。它正把剩下的一切都压过来。',
    'All three dark. The boat is holding at the quay ladder, south end. Run.': '三个全灭了。快艇停在码头南端的爬梯旁。跑！',
    'You are hit hard. Get behind steel and breathe.': '你伤得很重。躲到钢铁后面喘口气。',
    'Breacher is aboard. Saltline is dark. Good work.': '突入队员已登艇。盐线已陷入黑暗。干得好。',
    // ---- 触屏按钮 ----
    'FIRE': '开火',
    'AIM': '瞄准',
    'USE': '使用',
    // ---- 启动进度 ----
    'Waking the renderer': '正在唤醒渲染器',
    'Mixing paint, rust and rain': '正在调配油漆、铁锈与雨',
    'Stacking containers': '正在堆叠集装箱',
    'Raising the cranes': '正在升起起重机',
    'Flooding the apron': '正在铺平码头地坪',
    'Loading tracers and smoke': '正在装填曳光弹与烟雾',
    'Checking the rifle': '正在检查步枪',
    'Waking the Harbormaster': '正在唤醒港务长',
    'Waiting for first light': '等待第一缕天光',
    'Ready': '准备就绪',
    // ---- Coop 面板标题 ----
    'SALTLINE CO-OP': '盐线行动 · 联机合作',
  };
  const ZH_RE = [
    [/^Cut the remaining (\d+) relays?$/, '切断剩余 $1 个中继'],
    [/^Cut relay (\S+)$/, '切断中继 $1'],
    [/^Hold\s+(\S+)\s+\u2014\s+Cut relay\s+(\S+)$/, '按住 $1 — 切断中继 $2'],
    [/^Quality was picked for this device \((\w+)\)\. Lower it if the frame rate struggles\.$/, function (m, q) {
      return '已为该设备自动选择画质（' + (ZH_QUALITY[q] || q) + '）。若帧率吃力可手动调低。';
    }],
    [/^Quality changes apply at once; shadows and reflections may take a moment to rebuild\.$/, '画质调整立即生效；阴影与反射重建可能需要一点时间。'],
    [/^Saltline could not start: (.*)$/, '盐线行动无法启动：$1'],
  ];
  const ZH_SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1, INPUT: 1, CODE: 1 };
  let zhStarted = false;
  let zhTimer = 0;

  function zhLookup(str) {
    if (!str) return null;
    const s = str.replace(/\s+/g, ' ').trim();
    if (!s || s.length < 2 || !/[A-Za-z]/.test(s)) return null;
    if (Object.prototype.hasOwnProperty.call(ZH_EXACT, s)) return ZH_EXACT[s];
    for (let i = 0; i < ZH_RE.length; i++) {
      if (ZH_RE[i][0].test(s)) return s.replace(ZH_RE[i][0], ZH_RE[i][1]);
    }
    // 打字机进行中：当前文本是某个英文原文的前缀 → 按比例输出对应中文前缀
    if (s.length >= 3) {
      for (const k in ZH_EXACT) {
        if (k.length > s.length + 2 && k.indexOf(s) === 0) {
          const zh = ZH_EXACT[k];
          const cut = Math.max(1, Math.round(zh.length * s.length / k.length));
          return zh.slice(0, cut);
        }
      }
    }
    return null;
  }

  function zhTranslateNode(node) {
    const cur = node.data;
    if (node.__zhSrc === cur) { node.data = node.__zhOut; return; }
    const out = zhLookup(cur);
    if (out != null && out !== cur) {
      node.__zhSrc = cur;
      node.__zhOut = out;
      node.data = out;
    }
  }

  const ZH_COMPASS = { N: '北', S: '南', E: '东', W: '西', NE: '东北', NW: '西北', SE: '东南', SW: '西南' };
  function zhFixCompass() {
    const els = document.querySelectorAll('b.card, b.ic');
    for (let i = 0; i < els.length; i++) {
      const el = els[i], k = (el.textContent || '').trim();
      if (Object.prototype.hasOwnProperty.call(ZH_COMPASS, k)) el.textContent = ZH_COMPASS[k];
    }
  }  function zhFixElements() {
    const notes = document.querySelectorAll('.panel-note');
    for (let i = 0; i < notes.length; i++) {
      const el = notes[i];
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t.indexOf('If the browser will not capture the mouse') === 0) {
        if (el.dataset.zhNote !== '1') {
          el.dataset.zhNote = '1';
          el.innerHTML = '如果浏览器无法捕获鼠标：按住鼠标键拖动即可转视角（左键同样开火，右键同样瞄准）。方向键或 <kbd>I</kbd><kbd>J</kbd><kbd>K</kbd><kbd>L</kbd> 转向，<kbd>Enter</kbd> 开火。';
        }
      } else if (t.indexOf('Sticks move and look') === 0) {
        if (el.dataset.zhNote !== '2') {
          el.dataset.zhNote = '2';
          el.textContent = '摇杆移动与转视角 · RT 开火 · LT 瞄准 · A 跳跃 · B 蹲下 · X 装填 · Y 切断中继 · L3 疾跑 · Start 暂停。';
        }
      }
    }
  }

  function zhScan() {
    if (!document.body) return;
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || ZH_SKIP_TAGS[p.tagName]) return NodeFilter.FILTER_REJECT;
        const d = n.data;
        if (!d || d.length < 2 || d.length > 400 || !/[A-Za-z]/.test(d)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let n;
    while ((n = w.nextNode())) zhTranslateNode(n);
  }

  function hookChineseUi() {
    if (zhStarted) return;
    zhStarted = true;
    try { document.documentElement.lang = 'zh-CN'; document.title = '盐线行动'; } catch {}
    const run = () => {
      try { zhFixElements(); zhFixCompass(); zhScan(); } catch {}
      zhTimer = setTimeout(run, 160);
    };
    run();
  }

  // ---------------------------------------------------------------- 启动
  function waitReady() {
    const ready = window.__ready && window.__G && window.__G.physics && window.__G.enemies && window.__G.player && window.__G.game;
    if (!ready) { setTimeout(waitReady, 120); return; }
    G = window.__G;
    hookAutoResume();
    hookVisibility();
    hookRightClickAds();
    const h = computeBoxHash(G.physics);
    boxInfo.count = h.count; boxInfo.hash = h.hash; boxInfo.sum = h.sum;

    buildUi();
    refreshLobby();
    startLobbyPoll();
    window.__COOP__ = {
      get info() {
        return {
          proto: PROTO, role: role, you: you, hostId: hostId, code: code, joined: joined, joinedFlag: joined,
          phase: phase, roster: roster.map((p) => ({ id: p.id, name: p.name, ready: !!p.ready, online: p.online !== false, host: !!p.host })),
          peers: Array.from(peers.keys()), mirrors: mirrors.size, rtt: rtt, clockOffset: Math.round(clockOffset),
          peerPos: Object.fromEntries(Array.from(peers.entries()).map(([k, v]) => [k, v.lastPos])),
          box: boxInfo, peerHashes: Object.fromEntries(peerHashes),
          hashWarn: hashWarn, state: G && G.game ? G.game.state : '', ready: !!window.__ready,
          pos: G && G.player ? [r2(G.player.pos.x), r2(G.player.pos.y), r2(G.player.pos.z)] : null,
          enemiesAlive: G && G.enemies && G.enemies.list ? G.enemies.list.filter((e) => e.alive).length : 0,
          tick: tickCount, sent: sentCount, lastTickErr: lastTickErr,
          uid: cfg.uid, selfDown: selfDown, selfDead: selfDead,
          down: Array.from(hostDowns.entries()).map(([k, v]) => ({ pid: k, down: !!v.down, dead: !!v.dead })),
          mission: { started: mission.started, cut: mission.cut, total: mission.total, allCut: mission.allCut, teamExtracted: mission.teamExtracted, failed: mission.failed, outcome: mission.outcome },
          run: G && G.game && G.game.run ? { cut: G.game.run.cut, allCut: G.game.run.allCut, time: Math.round((G.game.run.time || 0) * 10) / 10, relays: G.game.run.relays.map((r) => ({ id: r.id, cut: !!r.cut, t: Math.round((r.t || 0) * 100) / 100 })) } : null,
          lastResult: lastResult, resultShown: resultShown, hostAway: hostAway,
          lobby: { rooms: lobbyData.rooms.length, mine: lobbyData.mine }, wantRoom: wantRoom,
          flow: G && G.game && G.game.flow ? { maxAlive: G.game.flow.maxAlive, waves: G.game.flow.waves } : null,
        };
      },
      hash: () => ({ count: boxInfo.count, hash: (boxInfo.hash >>> 0).toString(16), sum: boxInfo.sum }),
      send: send,
      debugSpawn: (type, p) => {
        if (!G || role !== 'host') return false;
        try {
          const v = new G.THREE.Vector3(+p[0], +p[1], +p[2]);
          const e = G.enemies.spawn(type === 'hound' ? 'hound' : 'gull', v, { state: 'patrol' });
          return e ? e.id : false;
        } catch { return false; }
      },
      debugEnemies: () => {
        if (!G || !G.enemies) return [];
        return G.enemies.list.filter((e) => e.active).map((e) => ({ id: e.id, ty: e.type, p: [r2(e.pos.x), r2(e.pos.y), r2(e.pos.z)], hp: e.hp, alive: e.alive }));
      },
      debugTeleport: (p, view) => {
        if (!G || !G.player || !p) return false;
        G.player.pos.set(+p[0], +p[1], +p[2]);
        if (view) G.player.yaw = +view;
        sendLocalState(nowMs(), true);
        return true;
      },
      debugHurt: (n) => {
        if (!G || !G.player) return false;
        G.player.damage(Number(n) || 999, null);
        return true;
      },
      debugReviveHold: (target, on) => {
        sendHostOrPeerEvent({ k: 'revive_hold', target: String(target || ''), on: on ? 1 : 0 });
        return true;
      },
      debugStart: () => { send({ t: 'start' }); },
      debugDropSocket: () => { try { if (ws) ws.close(); } catch {} return true; },
      debugReady: (v) => { send({ t: 'ready', ready: !!v }); },
      debugKick: (pid) => { send({ t: 'kick', pid: String(pid || '') }); },
      debugRelayPos: (i) => {
        const r = G && G.game && G.game.run && G.game.run.relays[Number(i) || 0];
        return r && r.o && r.o.pos ? [r2(r.o.pos.x), r2(r.o.pos.y), r2(r.o.pos.z)] : null;
      },
      debugSetExtractionAll: () => true,
    };

    if (cfg.autoRoom) {
      if (ROOM_RE.test(cfg.autoRoom)) {
        setStatus('自动加入 ' + cfg.autoRoom + ' …');
        manualClose = false;
        connect(cfg.autoRoom, false);
      } else {
        setStatus('房间码格式不对：' + cfg.autoRoom, 'err');
      }
    } else {
      setStatus('大厅已就绪 · 创建房间或点列表加入（服务器 ' + cfg.wsUrl + '）');
    }
  }

  hookChineseUi();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', waitReady);
  else waitReady();
})();
