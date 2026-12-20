# Saltline 联机改造 · 开发任务分解

> 扫描范围：
> - `docs/saltline-coop-multiplayer-plan.md`（前端改造 + 权威模型，M0–M3）
> - `typephp/docs/联机模式-后端对接方案.md`（TypePHP 后端对接，P0–P3，含 §16 Gateway 调整）
> - 其他 docs（框架说明 / 压测 / 多 worker 改造等）为已落地基线，不产生新任务；`斗地主-联机方案.md` 已落地，不在本次范围。
>
> 核对日期：2026-12-20。任务编号：`F-*` 前端（saltline-fable-5.2）、`B-*` 后端（`typephp/`，TypePHP 骨架）、`X-*` 联调/工程。
>
> **目录约定（2026-12-20 更新）**：`doudizhu-typephp` 的后端 `ddz-typephp` 已原样复制到本项目 **`D:\github_code\zhandou-typephp\typephp`**（与 `doudizhu-typephp/ddz-typephp` 逐文件一致，含 12/12 的 deadline/回收/去 MySQL/首页 no-store 修复）。旧嵌套目录 `zhandou-typephp/zhandou-typephp` 已不存在，本项目后端改动一律落在 `typephp/`；参考源码仍在 `D:\github_code\doudizhu-typephp`（`web_ui` + `ddz-typephp`），见 §6。

---

## 0. 扫描结论（与文档的偏差，先看这里）

| # | 文档假设 | 仓库现状（已核实） | 对任务的影响 |
|---|---|---|---|
| 1 | 后端 WS handler 是 `EchoHandler`，改 `MasterHttpServer.php:249` 一处即可 | 12/11 起 handler 是 `App\WebSocket\DdzSocketHandler`，协议是 `Frame::decode` 的 `cmd/reqId/data` 帧；`EchoHandler` 已不在主链路 | **不能直接替换 handler**。必须新增顶层分发器（mux）：带 `t` 的信封 → Coop，带 `cmd` 的帧 → Ddz 原样透传，否则斗地主联机直接挂 |
| 2 | §16 待定 Gateway 替代/旁挂 | `gateway` 组件包已存在但未启用；斗地主跑在 Swoole `/ws` 上 | v1 默认走 `SwooleRoomChannel`（现有 `ConnectionRegistry` + `WsRelay`），`GatewayRoomChannel` 只留接口，不阻塞 P0 |
| 3 | 前端 M0 用临时 Node relay | `saltline-fable-5.2/` 只有 `index.html` + `README.md`，无 `coop/`、无 `server/` | 两种都新建；建议 M0 直接连 PHP `/ws`（与后端 P0 并行） |
| 4 | 后端 Coop 代码未开始 | `config/Coop.php`、`app/WebSocket/GameRoomHandler.php`、`RoomRegistry`、`MatchRecorder`、`02_game.sql` 均不存在 | 后端按 P0→P3 全量新建 |
| 5 | 多 worker 下的锁 / presence | 12/11 已落地（`Presence.php`、`RoomStore::lock/unlock`、`RoomService` uid 锁 + 房间锁、4 worker） | 可直接复用同一套 Redis 锁/前缀口径，不再重复造 |

**关键路径**：`F-M0-1`（碰撞盒哈希一致）与 `F-M0-4`（逐敌切换目标可行）是两个 go/no-go 验证点，任一失败则回到方案 B（专用服务器），必须先做。

---

## 1. 任务总表（按优先级）

### P0 · M0 可行性验证（先做，1–2 人日/端，并行）

| ID | 端 | 任务 | 交付物 / 改动点 | 验收 | 估时 |
|---|---|---|---|---|---|
| F-M0-1 | 前端 | 碰撞盒一致性哈希：对 `t.physics.boxes` 数量 + 每盒 min/max 四舍五入到 1cm 后求和取模，两个浏览器对比 | `coop/net.js` 诊断函数 + 记录 | 两浏览器哈希完全一致 | 0.25d |
| F-M0-2 | 前端 | 外挂壳：`window.__ready` 后接管 `window.__G`；订阅 `t.events`；替换 `t.enemies.update` / `t.game.update` 指针 | `coop/net.js` 骨架 | 不改原 `index.html`，原版单机行为不变 | 0.5d |
| F-M0-3 | 前端 | 位置同步：20 Hz 上报 `{pos,yaw,pitch,flags}`；远端 100 ms 插值；占位化身（胶囊+头盔+名字标签） | `coop/net.js` | 两浏览器同房互见、移动延迟可接受 | 0.5d |
| F-M0-4 | 前端 | 主机跑 AI、客户端快照驱动：客户端用现有对象池 `_activate(pos)` 出生、每帧 `pos.copy()` + `rotation.y=yaw`、`_deactivate()`；主机逐敌临时切 `t.player` 指向当前目标代理 | `coop/net.js` | 敌人分别追不同玩家、切换目标不抽搐、客户端无 AI 漂移 | 0.5d |
| F-M0-5 | 前端 | 开火归属：包装 `t.combat.playerShot`，客户端上报 `shot`，主机做距离/视线/射速校验并结算伤害，广播 `hit/kill` 事件；全端显示同一敌人掉血/死亡 | `coop/net.js` | 一人开火 → 主机结算 → 全端一致 | 0.5d |
| F-M0-6 | 前端 | M0 验收：双浏览器 30 分钟不崩、无明显漂移；输出 M0 记录 | `coop/README` 或 `docs/` 记录 | 文档 §9 M0 三条全过 | 0.25d |
| B-P0-1 | 后端 | `RoomChannelInterface` + `SwooleRoomChannel`（`join/leave/sendToRoom(except)/members`；本 worker `ConnectionRegistry` + `WsRelay::publish(GROUP)` 双写）；`Config\Coop::TRANSPORT='swoole'` | `app/Service/RoomChannel/*`、`config/Coop.php` | 单 worker / 4 worker 下同房互通 | 0.5d |
| B-P0-2 | 后端 | WS 顶层分发器（mux）：首帧判 `t` 字段 → `GameRoomHandler`，`cmd` 帧 → 原 `DdzSocketHandler` 透传（**含 `auth.login` 取票帧**），其余 → `EchoHandler`；`onClose` 双路 fan-out；`MasterHttpServer.php:249` 换 mux，保留 `$wsHandler` 引用给 presence 定时器 | `app/WebSocket/WsMux.php`、`MasterHttpServer.php` | `smoke_ddz.mjs` 23 项仍全过；Coop 加入不破坏斗地主与 `ws-client.php` | 0.5d |
| B-P0-3 | 后端 | `GameRoomHandler` 骨架：`join/leave/frame/ping` + 帧长 2048 B、频率上限 | `app/WebSocket/GameRoomHandler.php`、`RoomProtocol.php` | 两客户端互收 `frame`，`roster` 正确 | 0.75d |
| B-P0-4 | 后端 | 对打脚本：`scripts/ws-room-sim.php --clients=2`（复用 `scripts/ws-client.php` 连线方式） | `scripts/ws-room-sim.php` | 双端互相收到 `frame` | 0.25d |
| X-P0-1 | 联调 | 前端 M0 与后端 P0 协议对齐（`join/welcome/state/frame/snapshot/event/shot` 字段冻结 v1） | 协议备忘（追加到本文档 §4） | 两浏览器经 PHP `/ws` 跑通 M0 五点 | 0.5d |

### P1 · 可玩合作版（M1 / 后端 P1+部分 P2，4–6 人日前端，2–3 人日后端）

| ID | 端 | 任务 | 交付物 / 改动点 | 验收 | 估时 |
|---|---|---|---|---|---|
| B-P1-1 | 后端 | `RoomRegistry`：Redis `game:room:{CODE}` / `:members` / `game:uid:{uid}:room` / `game:code:{CODE}` 建房锁（`SET NX`）+ TTL 续期；**生命周期三级兜底照抄斗地主**：全员离线 60s 宽限回收 + 空闲 600s 回收（`touchedAt` 落盘）+ 锁内复查；房间码 4 位去 `0O1I` | `app/Service/RoomRegistry.php`（锁逻辑复用 `typephp` 的 `app/Game/RoomStore::lock/unlock`） | 建房/加入/离开/刷新不掉房/超时解散单测与 Redis 实测 | 1d |
| B-P1-2 | 后端 | 身份：复用 `POST /api/socket/ticket` 一次性票（`join` 带 `ticket` → 服务端 `Ticket::consume` 换 uid，失败降级 `guest-<8hex>`）；控制帧 `ready/start/kick/result/leave` + host 校验（pid == hostId）+ 错误码表；`host_lost` 广播 | `GameRoomHandler.php`、`RoomProtocol.php` | 非 host 发 `start/result/kick` 被拒；同票二次使用被拒 | 0.75d |
| B-P1-3 | 后端 | 限流限长：令牌桶 40/s 桶 80，超限丢帧，连续 5s 踢人；`snapshot/result/start` 仅 host | `RoomProtocol.php` / handler | 压帧测试不拖垮转发 | 0.5d |
| B-P1-4 | 后端 | `stale` 检测定时器：连续 3s 无 `frame` 广播 `stale`，15s 踢并广播 `roster` | handler + `TimerService` | 杀客户端后 3s/15s 行为正确 | 0.5d |
| B-P1-5 | 后端 | 可观测：`/doctor` 追加 `coop` 段（连接数/房间数/帧率/丢弃/中继状态）；`Log` channel `coop`；`game:metrics:{YmdHi}` | `doctor`、`MasterHttpServer`、日志 | `/doctor` 可见，日志字段齐全 | 0.5d |
| F-M1-1 | 前端 | 大厅/建房/加入码/ready 流程；断线指数退避重连（1/2/3/4/5s，最多 5 次）+ `resync` 全量快照；入口约定照斗地主：进入先给大厅列表（不自动跳回上一局），仅真正断线重连才自动 `resync` 回桌；uid 存 `sessionStorage`（同浏览器多窗口=多玩家）；`?api=&ws=` 调试参数 | `coop/net.js` + 大厅 DOM | 刷新/重连能续玩，中途加入可出生 | 1d |
| F-M1-2 | 前端 | 多人任务状态机（替换 `t.game.update`）：继电器小队聚合进度、波次、全员进圈撤离、队伍评分；演算 intro 只给首个进房者 | `coop/net.js` | 4 人跑完 3 继电器 → 撤离 | 1.5d |
| F-M1-3 | 前端 | 倒地/救援：血量归零 → down 30s 可爬不能开枪；队友靠近按住交互 4s 救起回 40 血；全员倒地 → 失败重试 | `coop/net.js` + HUD | 单倒可救、全倒判负 | 1d |
| F-M1-4 | 前端 | HUD 扩展：队友标记/距离/血条（复用现有 marker 投影）、小队继电器进度、倒地提示+救援进度环、队伍列表（血量/状态/延迟）；暂停不暂停世界 | `coop/net.js` + HUD DOM | 4 端 HUD 信息一致 | 1d |
| F-M1-5 | 前端 | 按人数平衡（`build.js` 锚点补丁）：`maxTokens` 2/3/4/5、`maxAlive` 9/12/14/16、波次 ×1.4/1.8/2.2、巡逻队、`poolGulls ≥16 / poolHounds ≥14` | `coop/build.js` 补丁表 | 4 人波次能刷满不空池；锚点断言失败即报错 | 0.5d |
| F-M1-6 | 前端 | 远程表现：队友开火音效/弹道/命中事件；无线电共享 + 私密受击提示只发本人 | `coop/net.js` | 事件带 `seq` 去重 | 0.5d |
| X-P1-1 | 联调 | 4 人满编验收：3 继电器 → 撤离不卡死；4 端进度/波次/血量一致（±1 帧） | 验收记录 | 文档 §9 M1 前三条 | 1d |

### P2 · 结算落库 + 打磨（M2 / 后端 P2+P3，3–5 人日前端，2–4 人日后端）

| ID | 端 | 任务 | 交付物 / 改动点 | 验收 | 估时 |
|---|---|---|---|---|---|
| B-P2-1 | 后端 | 建表 `game_match` / `game_player_stat`（utf8mb4 + utf8mb4_general_ci，遵循 `02_game.sql`；`UNIQUE(room_code, started_at)`） | `docker/mysql80-init/02_game.sql` | 双库（5.7/8.0）建表通过 | 0.25d |
| B-P2-2 | 后端 | `MatchRecorder`：仅 host、仅 playing、未落库过；校验 duration 0–3h、relay 0–3；幂等写库；落库走 `go()` 短协程 + 失败重试，转发路径零 IO | `app/Service/MatchRecorder.php` | 同一 `result` 发两次只写 1 行 | 0.75d |
| B-P2-3 | 后端 | `CoopController`：`GET /api/coop/rooms`、`/api/coop/match/{id}`、`/api/coop/leaderboard`；`config/Route.php` 追加；`app/Wire/Providers.php` + `php tools/wire/generate.php` | 控制器 + 路由 + Wire | `wire --check` 通过；3 接口 200 | 0.75d |
| B-P2-4 | 后端 | 测试：`tests/RoomProtocolTest.php`（编解码往返/非法帧/房间码字符集）；跨 worker 4 客户端；Redis 断开降级不 500 | 测试文件 + `.doubao` 脚本 | `scripts/gate.ps1` 全绿 | 0.75d |
| F-M2-1 | 前端 | 平滑：远端 100ms / 敌人 150ms 插值缓冲 + 外推；抖动处理；事件 `seq` 去重；关键事件（`result`/`host_lost`）重发兜底；时钟 5s 校偏 | `coop/net.js` | 主机 80ms / 客户端 120ms 下无跳变 | 1d |
| F-M2-2 | 前端 | 主机掉线 `host_lost` 提示 + 保留结算；中途加入完整流程回归 | `coop/net.js` | 文档 §9 M1 第 5 条 | 0.5d |
| F-M2-3 | 前端 | 后台节流：`visibilitychange` 检测提醒「主机请勿切后台」；联机默认 quality=medium；远端敌人简化 LOD | `coop/net.js` | 切后台恢复后不卡死 | 0.5d |
| F-M2-4 | 前端 | 观战/自由视角（可选，范围外默认不做） | — | — | 可选 |
| B-P3-1 | 后端/运维 | 部署：`public/game/` 放 `coop/index.html` + `net.js`（静态 gzip 已支持，**不要覆盖斗地主 `public/index.html`**）；首页/HTML 加 `no-store`，静态资源靠 `?v=` 时间戳 + ETag，改前端只需拷 public、不必重编（照 `前端构建与部署.md`）；Nginx `/ws` 配置核对；`README-coop.md` 一键启动说明 | Nginx / README | 局域网 + 公网反代可连；F5 即拿到新包 | 0.5d |
| B-P3-2 | 后端 | 压测：`ws-room-sim --clients=4 --hz=15 --seconds=120`，帧转发 P99 < 15ms（本机），无丢弃；指标写入 `game:metrics` | 压测记录 | 文档 §12 通过标准 | 0.5d |
| X-P2-1 | 联调 | M1 完整验收：4 人满编整局连跑、主机/客户端延迟、中途加入 | 验收记录 | 文档 §9 M1 全部 | 0.5d |

### P3 · 明确不在 v1（只记录，不排期）

- 专用服务器（无头跑物理+AI+任务，M3，8–15 人日，风险高）
- PvP、语音、主机迁移、观战存档、WebRTC 替代、二进制协议（信封不变，后续可换）

---

## 2. 文件变更清单（动手前对照）

**前端 `saltline-fable-5.2/`（原版 `index.html` 一字节不动）**
- 新增 `coop/build.js`（锚点断言 + 数值补丁 + 注入 `net.js`，生成 `coop/index.html` 不进版本管理）
- 新增 `coop/net.js`（网络层，约 900–1200 行：mux 接管、位置/快照插值、远程化身、射击上报、MP 任务状态机、倒地/救援、HUD 扩展）
- 新增 `README-coop.md`（若 M0 先用 Node relay，再加 `server/relay.js` + `package.json`，后端 P0 完成后删除）

**后端 `typephp/`**（= `doudizhu-typephp/ddz-typephp` 的最新副本）
- 新增：`config/Coop.php`、`app/Service/RoomChannel/RoomChannelInterface.php`、`SwooleRoomChannel.php`、`app/Service/RoomRegistry.php`、`app/Service/MatchRecorder.php`、`app/WebSocket/WsMux.php`、`app/WebSocket/RoomProtocol.php`、`app/WebSocket/GameRoomHandler.php`、`app/Controller/CoopController.php`、`docker/mysql80-init/02_game.sql`、`scripts/ws-room-sim.php`、`tests/RoomProtocolTest.php`
- 修改：`app/Server/MasterHttpServer.php:249`（DdzSocketHandler → WsMux，保留 ddz 引用）、`config/Route.php`、`app/Wire/Providers.php`（+ 跑 `php tools/wire/generate.php`）
- 回归基线：`scripts/gate.ps1`、`scripts/accept.ps1`、`.doubao/smoke_ddz.mjs`（23 通过）、`scripts/ws-client.php`

---

## 3. 依赖与执行顺序

```
P0  ┌ F-M0-1 哈希校验（go/no-go）── F-M0-2 ── F-M0-3 ── F-M0-4（go/no-go）── F-M0-5 ── F-M0-6
    └ B-P0-1 ── B-P0-2（先跑 smoke_ddz 回归）── B-P0-3 ── B-P0-4
                  └────────── X-P0-1（协议对齐 + 双浏览器跑通 M0 五点）──────────┘
P1  ┌ B-P1-1 ── B-P1-2 ── B-P1-3 / B-P1-4 / B-P1-5
    └ F-M1-1 ── F-M1-2 ── F-M1-3 ── F-M1-4 ── F-M1-5 ── F-M1-6 ── X-P1-1（4 人满编）
P2  ┌ B-P2-1 ── B-P2-2 ── B-P2-3 ── B-P2-4          （P2 后端不依赖 WS 接入，可提前）
    └ F-M2-1 ── F-M2-2 ── F-M2-3 ── X-P2-1 ── B-P3-1 ── B-P3-2
```

- M0 的 5 个验证点（见前端文档 §8）任一不过 → 停，回方案 B，不进入 P1。
- 后端 P0 与前端 M0 并行：先冻结信封字段，`frame` 的 `d` 不透传解析。
- 总工期（单人串行约 13–22 人日；前后端并行约 10–15 人日）。

---

## 4. 待拍板（开工前必须定，否则会返工）

1. **Gateway 接入形态（后端文档 §16.6）**：`替代 Swoole /ws` 还是 `旁挂`？建议 v1 = 旁挂，`Config\Coop::TRANSPORT` 默认 `swoole`。
2. **M0 联机通道**：临时 Node `relay.js` 还是直接连 PHP `/ws`？建议直接 PHP `/ws`（后端 P0 同步做），少维护一套 server。
3. **身份**：v1 匿名 `guest-<8hex>`（24h）是否可接受，还是接现有账号/JWT？
4. **死亡模型**：确认采用「倒地 30s + 队友 4s 救援 + 全员倒地判负」，不做自动重生。
5. **前端宿主路径**：`public/game/`（文档建议）还是 `public/coop/`，需与现有斗地主 `public/index.html` 区分。

---

## 5. 风险（对应任务）

| 风险 | 任务的兜底 |
|---|---|
| 压缩单文件补丁锚点失效 | `F-M1-5` 所有补丁集中在 `build.js`，每条带锚点断言，生成物不进版本管理 |
| 关卡盒子两端不一致 | `F-M0-1` 哈希校验；不一致则主机下发碰撞盒 JSON（约 5 KB） |
| 敌人只认单玩家 | `F-M0-4` 逐敌切 `t.player` 验证；不行改 `think/provoke` 目标来源（约 30 行） |
| 改 WS handler 把斗地主弄挂 | `B-P0-2` 必须走 mux + 双路 `onClose`，先跑 `smoke_ddz.mjs` 再合入 |
| 忘跑 Wire 生成 / AOT 编译失败 | `B-P2-3` 后跑 `php tools/wire/generate.php --check`，接入 `scripts/gate.ps1` |
| 转发路径做同步 IO | `B-P2-2` 落库走 `go()` + 重试，转发零 IO |
| 主机切后台 AI 卡顿 | `F-M2-3` `visibilitychange` 提示；文档写进 `README-coop.md` |

---

## 6. 参考 `doudizhu-typephp`：可直接抄的部分与要避开的坑

扫描对象：`D:\github_code\doudizhu-typephp`（`web_ui/` 前端源码 + `ddz-typephp/` 后端，`docs/前端构建与部署.md`、`docs/斗地主-联机方案.md` §9）。后端已复制为本项目 `typephp/`，下文 `app/...`、`config/...` 等后端路径均指 `D:\github_code\zhandou-typephp\typephp\...`。

### 6.1 前端网络层（`web_ui/src/net.js`，7.5 KB）

| 做法 | Saltline 对应任务 |
|---|---|
| 取票 `POST /api/socket/ticket` → WS → `auth.login` → 请求/响应按 `req_id` 配对 | `B-P1-2` 身份复用同一张票；Saltline 的 `join` 带 `ticket` 字段（或先发 `cmd:auth.login` 再发 `t:join`） |
| 2s 一帧 `ping`，服务端帧解析后立刻回 `pong`，前端记 RTT EMA + 延迟角标 | `F-M1-1` 直接搬；同时可当 Saltline 的时钟校偏来源 |
| 断线重连 1s→5s 递增，重连成功回调里发 `sync` 恢复视图 | `F-M1-1` / `F-M2-2` 的 `resync` |
| uid 放 `sessionStorage`（每标签页一份） | `F-M0` 双开测试、`F-M1-1`；否则同浏览器多窗口会撞 uid |
| `?api=` / `?ws=` 覆盖后端地址 | 调试用，照搬 |
| 大厅入口约定：点「联机对战」先给列表，只有真正断线重连才自动回桌；进行中的房返回 `mine` 字段可点「继续」 | `F-M1-1` 大厅状态机，避免「点进去一头扎进上一局」 |
| 大厅列表 2.5s 轮询 | Saltline 可换成 `/api/coop/rooms` 轮询（`B-P2-3`） |

### 6.2 服务端（`typephp/app`，即 `ddz-typephp/app` 的副本）

| 做法 | Saltline 对应任务 |
|---|---|
| `RoomStore::lock/unlock`：带持有凭证（Lua 比对删除）、TTL 5s；uid 锁 → 房间锁固定顺序 | `B-P1-1` 直接复用，不要再写一套 |
| 房间三级回收：只列有人的房；全员离线 60s 宽限（刷新会先断后连，没宽限会误删自己的房）；空闲 600s 回收；`saveRoom()` 统一盖 `touchedAt`；锁内复查 `phase` | `B-P1-1`：文档原方案只有 TTL 2h + 5 分钟无帧解散，补上 60s 宽限与空闲回收 |
| 阶段切换必须重算 `deadline`（斗地主定地主后没重算 → 1 秒内自动出牌） | `F-M1-2` 多人任务状态机：进入新波次/新阶段/倒地救援计时都走同一个 `setDeadline()` |
| 心跳 15s PING + `onClose` 兜底，半开连接最迟 15s 才发现 | Saltline 计划的 `stale` 3s / 踢人 15s 正好补这一层（`B-P1-4`） |
| 一次性票据（`Ticket::consume`，Redis 一票一用），发券可配 `x-ticket-token` fail-closed | `B-P1-2`；比文档里的匿名 `guest-<8hex>` 更稳，匿名只作降级 |
| AOT 陷阱：忘跑 Wire 生成；配置只能 `final class` 常量；运行期禁止 `new $class`/反射；fork 前不连 Redis/DB；闭包参数写全；禁止动态属性；落库走协程；**可空返回别直接流进 `: array` 闭包**（斗地主因此出现过小概率卡死） | 写 `B-*` 代码前对照 `斗地主-联机方案.md` §9 |
| compose 参数：`TYPEPHP_MASTER_WORKER_NUM`（斗地主=1；Saltline 要跨 worker 就开 4 并确认 Redis 中继）、`TYPEPHP_SERVER_MAX_REQUEST=0`（长连接禁止 worker 回收，否则踢在线玩家）、`dispatch_mode=2` 保序、不要 `reuse_port`、不要 `dispatch_mode=3` | `B-P3-1` 部署配置 |

### 6.3 构建与部署（照 `前端构建与部署.md`）

- 斗地主：`web_ui/src/*.js` →esbuild→ `dist/game.js` + `index.html`/`styles.css`（自动刷 `?v=` 时间戳）→ 整包拷到 `ddz-typephp/public/`（容器 `:ro` 挂载，**不重编、不重启**，F5 即新版本）。Saltline 的对应目标是 `typephp/public/`。
- Saltline 是单文件 `index.html` + 外挂 `net.js`：`coop/build.js` 产出 `coop/index.html` 后拷到 `public/game/`（或 `public/coop/`），同样享受 `:ro` 挂载；HTML 响应加 `no-store`（参考 `IndexController::home()`），静态文件靠 ETag + `must-revalidate`。
- 改 PHP 必须 `docker compose up -d --build app`（AOT 重编 1–3 分钟）；只改前端只拷 public。
- 斗地主 12/12 已摘掉 MySQL（compose 仅余 `app` + `redis`，内存 13.7+6.5 MiB）。Saltline 的 `game_match` 落库（`B-P2-1/B-P2-2`）如果要做，需要把 mysql80 服务块取消注释重新启用，并接受多 350 MiB 内存；v1 若不做结算落库可先跳过 P2 的后端部分。

### 6.4 测试约定

- 协议/联调脚本统一放 `.doubao/`，Node ≥ 22 内置 `WebSocket` 即可（参考 `.doubao/smoke_ddz.mjs`、`resume_check.mjs`、`reap_check.mjs`），无需 npm 依赖；Saltline 的 `ws-room-sim` 建议直接写成 `.mjs`（4 个 Bot 并发 + 断言输出 `N/N 通过`），比 PHP CLI 客户端顺手。
- 浏览器侧验证脚本（多标签页）同样放 `.doubao/`，命名 `*_check.mjs`，作为每个里程碑的回归门禁。