# TypePHP 实时游戏后端实战复盘：FPS 合作联机与斗地主

> 整理日期：2026-12-20  
> 范围：`zhandou-typephp` 中的 Saltline 合作 FPS（`saltline-fable-5.2` + `typephp`）与斗地主（`app/Game` + `/ws`）后端  
> 运行底座：TypePHP（Swoole AOT 编译器）+ Swoole `master/worker`，HTTP、WebSocket 共用 9501 端口  
> 引用文档：`docs/斗地主-联机方案.md`、`docs/联机模式-后端对接方案.md`、`docs/进程模型选型与改造复盘.md`、`docs/多worker业务改造清单.md`、`README-coop.md`

---

## 0. 一页速览

这两个项目最大的价值，不是“用 PHP 写了游戏”，而是把两类完全不同的实时业务跑在了同一套 TypePHP 底座上，并且把边界划得很清楚：

| 维度 | Saltline 合作 FPS | 斗地主 |
|---|---|---|
| 权威方 | 房主浏览器（物理/AI/命中/任务） | **服务端**（规则/手牌/发牌/回合/结算） |
| PHP 后端职责 | 房间 + 薄中继 + 限流 + 战绩 | 规则引擎 + 房间状态机 + 推送 + 超时托管 |
| 消息模型 | 15–20 Hz 快照透传，服务端不解析 `d` | 低频事件（每回合 1 条），每次下发全量状态 |
| 状态存储 | Redis 房间/成员 + 本 worker 连接表 | Redis 房间 JSON + 分座位手牌 + `uid→房间` 定位 |
| 一致性手段 | 房主单发布者 + 全量快照覆盖 + 事件 `seq` | 房间短锁 + `version` CAS + 锁内复查 |
| 关键风险 | 房主单点、主机切后台降频 | 并发覆盖、阶段切换漏算 deadline、手牌泄露 |

**最值得复用的 12 条经验：**

1. **先定权威，再写代码。** 权威在客户端时，后端只做“谁能进、发给谁、结果记什么”；权威在服务端时，后端就必须把规则和状态机做成最终裁判。
2. **PHP 不要硬扛 FPS 模拟。** 合作 FPS 的物理、AI、命中都留在房主浏览器；PHP 负责房间、转发、限流、结算。竞技 FPS 则应上专用游戏服务器，PHP 退到大厅/匹配/战绩层。
3. **状态进 Redis，热路径零 MySQL。** FPS 每帧不碰数据库；斗地主对局过程只读写 Redis，结算才落库（斗地主当前甚至整条 MySQL 链路已摘除）。
4. **Swoole 多 worker 默认按 `fd` 分发连接。** 同一房间的人大概率不在同一个 worker，广播必须“本 worker group 直投 + Redis `WsRelay` 跨 worker 中继”两条路都走。
5. **锁必须带 token，释放用 Lua 比对删除。** 锁过期后被别人拿到时，盲删会拆掉别人的临界区；加锁顺序固定（斗地主：先 uid 锁，再房间锁），锁内必须复查。
6. **定时器只在一个地方跑。** 业务定时器放 `worker 0`，或用分布式锁去重；`max_request` 对长连接必须为 0，否则 worker 到量回收会踢掉所有在线玩家。
7. **协议信封稳定、payload 不透明。** FPS 后端只认 `{t, seq, from, at, d}`，`d` 随便迭代都不需要重编 AOT；控制帧才由服务端处理。
8. **断线重连是主流程，不是异常分支。** 房间回收必须有宽限期（刷新会先断后连），重连靠 `resync` / `ddz.sync` 拉全量状态，而不是让客户端自己猜。
9. **按人推送，永远别把别人的手牌发出去。** 斗地主对房间内每个 uid 逐个投递；发牌/结算等含手牌的事件按座位单独构造，只给本人自己的手牌，公共事件也只带剩余张数。
10. **AOT 是交付手段，不是性能优化。** 源码 + master/worker 才是吞吐最优；AOT 适合单文件交付/离线部署，轻接口有约 26µs/请求的固定跨边界成本。
11. **构建期纪律要前置。** Wire 生成、配置注册、`AOT 兼容`、闭包参数写全、严格类型，这些错了要到编译期才爆，早接门禁早省事。
12. **测试要分层且可重复。** 纯函数单测 → 协议/房间集成模拟 → 无头浏览器双端/三端联调 → 压测；时间可注入、房间/锁/推送可替换成内存实现。

---

## 1. 两套游戏，两种架构

### 1.1 对比表

| 问题 | Saltline（FPS 合作） | 斗地主 |
|---|---|---|
| 结果由谁决定 | 房主浏览器 | 服务端 |
| 后端厚度 | 薄 | 厚（规则 + 状态机） |
| 典型消息 | `frame` / `snapshot` / `event`（15 Hz） | `ddz.play` / `ddz.played` / `ddz.turn` |
| 客户端如何信 | 信房主快照，本地只渲染/输入 | 客户端只发意图，服务端回权威状态 |
| 作弊面 | 低（PvE 合作） | 高（手牌、底牌、出牌合法性必须藏） |
| 状态持久化 | Redis 房间 + MySQL 战绩（可选） | Redis 全量，MySQL 可摘除 |
| 定时逻辑 | stale 巡检、房间回收 | 叫分/出牌倒计时、超时托管、空闲回收 |
| 测试重点 | 多端广播、重连、限流、结算幂等 | 规则一致性、并发锁、回合流转、重连恢复 |

### 1.2 总架构

```
                        ┌──────────────────────────────────────────────┐
                        │        typephp / Swoole master/worker         │
  浏览器（FPS 前端）     │                                              │
  ┌───────────────┐     │  HTTP 9501: / 静态 + /doctor + /api/coop/*   │
  │ three.js 页面  │────▶│  WS   9501: /ws                              │
  │ net.js 联机层  │◀───▶│    └─ WsMux 按顶层字段分流：                  │
  └───────┬───────┘     │       {t:...}  → GameRoomHandler（Coop）      │
          │             │       {cmd:...}→ DdzSocketHandler（斗地主）   │
          │ wss /ws     │       其他       → EchoHandler                │
  ┌───────▼───────┐     │            │                                 │
  │ 房主浏览器     │     │            ├─ ConnectionRegistry（本 worker） │
  │ 物理/AI/命中   │     │            └─ WsRelay ⇄ Redis pub/sub (ws:relay)
  └───────┬───────┘     │                                              │
          │ 快照/事件    │  Redis: 房间/成员/锁/定位/presence/指标       │
  ┌───────▼───────┐     │  MySQL: Coop 战绩（game_match / player_stat） │
  │ 其他玩家浏览器 │────▶│                                              │
  └───────────────┘     └──────────────────────────────────────────────┘
```

斗地主还多一条“规则/状态”链路：

```
WS 帧(cmd) → DdzSocketHandler → CommandMap → DdzHandler → RoomService
  → 取锁 → 读 Redis 房间/手牌 → Rules 校验 → 写房间/手牌(version+1)
  → 对房间内每个 uid 推送事件（公共事件同一 payload；发牌/结算等含手牌事件按座位单独构造）
```

### 1.3 选型原则

- **权威位置决定后端厚度。** 合作 PvE FPS 允许房主权威，后端就能做成“高并发薄中继”；牌类/竞技游戏必须服务端权威，哪怕 PHP 写规则引擎也要搬。
- **后端不碰“每秒都在变的东西”。** 物理、位置、敌人 AI、弹道不适合放进 PHP 请求/协程路径；房间、身份、权限、匹配、结算、战报才是 PHP 的舒适区。
- **低频业务不怕 PHP。** 斗地主一局约 40 次动作、每次 3 人推送，100 间房并发也就每秒几 KB；规则纯函数在 PHP 里跑完全够，重点在正确性和可测试性。

---

## 2. TypePHP 工程底座与踩坑

### 2.1 运行形态

当前 `typephp` 只有一种进程模型：**Swoole master/worker**（`Config\Server::MODE = 'master'`）。线程模式、协程多副本方案都已实测否决并移除。

- 一个端口（容器内 9501）分流：`/` 与 API 走 HTTP，`/ws` 升级 WebSocket，`/events` 是 SSE，TCP 另开端口。
- `master` 负责 accept / fork / 回收 worker；业务在 N 个 worker 里并行。
- worker 数：`TYPEPHP_MASTER_WORKER_NUM` 显式值优先；`auto` 时取 `min(cpu_num, TYPEPHP_SERVER_WORKERS_MAX)`；非法值回退 4。
- **长连接场景 `TYPEPHP_SERVER_MAX_REQUEST=0`**；否则 worker 处理到阈值后会优雅重启，踢掉该 worker 上的 WS 连接。
- 当前 Coop/斗地主验收配置是单 worker（`TYPEPHP_MASTER_WORKER_NUM=1`），跨 worker 能力已实现但未完成大规模压测验收。

### 2.2 AOT 编码约束

TypePHP 的代码先要能被 `tpc` 编译成原生 ELF，再谈运行时行为。开发期 `php -S` 能跑不代表 AOT 能过。

| 约束 | 后果 | 规避方式 |
|---|---|---|
| 配置不能写 `return [...]` | 编译不过 | 配置一律 `final class Xxx` + `const`，系统键登记到 `Config\Registry` |
| 运行期不加载代码 | 不能依赖 autoload/反射/`eval` | 依赖走 `App\Wire\Providers`，跑 `php tools/wire/generate.php` 生成显式 `new` |
| 严格类型恒开 | 动态属性、联合类型形参等容易炸 | 全量 `declare(strict_types=1)`；DTO 属性写死类型/`readonly` |
| 闭包参数必须写全 | 少写参数在 AOT 下抛 `ArgumentCountError` | Swoole 回调、命令处理闭包参数补齐 |
| 运行期 `new $class` / 反射 | 编译期解析不到 | 命令表用 `static fn` 显式映射（`CommandMap`） |
| 在 fork 前建 Redis/MySQL 连接 | 多 worker 共享同一连接，随机报错 | 连接池、handler、registry 全部放 `onWorkerStart` 之后 |
| 新增配置键没注册 | `generate.php --check` FAIL 或静默吃默认值 | 加到 `Config\Registry` |
| 在 handler/命令路径做阻塞 IO | 单次内部回调 1s 超时，慢查询卡住整个 worker | 热路径零 IO；结算落库丢短协程 + 重试 |

### 2.3 进程分工与定时器

`MasterHttpServer::bootWorker()` 里 fork 后每个 worker 各自建一份：

- `RouterHandler` / `ConnectionRegistry` / `WsMux` / `MasterWebSocketListener`；
- `WsRelay` 订阅协程（`origin = gethostname():pid`，每 worker 一个，避免被去重）；
- `TimerService`。

定时器分工（`startTimers()`）：

| 定时器 | 频率 | 运行范围 | 说明 |
|---|---|---|---|
| `pool.sweep` | 30s | 每 worker | 各自连接池空闲收缩 |
| `ws.heartbeat` | `max(5, heartbeat/2)` | 每 worker | 只探活本 worker 的连接 |
| `ws.presence` | `presence_ttl/3` | 每 worker | 节点键 + 本 worker 每个 uid 的 presence 续期 |
| `coop.tick` | 1s | 每 worker | stale 检测、活跃房间续期、指标 flush |
| `ddz.sweep` | 1s | **worker 0** | 叫分/出牌超时托管、空闲/离线房间回收（内部自带房间锁） |
| `coop.sweep` | 1s | **worker 0** | 房主离线/全员离线/空闲房间回收（逐房抢锁） |
| `master.status` | 5s | **worker 0** | 写 `runtime/worker-status.json` 供 `/doctor` 读 |

**经验：** 业务定时器放 worker 0 是“省事版分布式去重”；如果未来多实例横向扩，必须像 `sweepExpired()` 一样在定时器内部再抢锁 + 锁内复查，不能假设只有一个 worker 0。

### 2.4 AOT 性能认知

实测环境：Intel Ultra 5 125H（18 逻辑核，P/E 混合），Docker in WSL2（4 vCPU / 8 vCPU，8GB VM）。

| 形态 | random 吞吐（8 vCPU / 8 worker） | 结论 |
|---|---|---|
| 源码 + master/worker | 226.3k req/s | 吞吐最优，改代码即重建（约 10s） |
| master/worker + AOT | 109.0k req/s | 单文件 5.77MB，不依赖宿主 PHP；轻接口约 40%–48% 吞吐 |
| AOT 每请求固定成本 | 约 +26µs | 404/random/doctor 差值恒定，与业务负载无关 |

其他结论：

- `opcache` 在 AOT embed SAPI 下不分配共享内存，是死配置，已删；
- AOT 只能跑 master/worker，不能开线程模式（`zend_mm_heap corrupted` / 139）；
- worker 数超过可用核数没有收益，4 vCPU 上 16 worker 反而掉 6%；连接池类下游（如 MySQL）加 worker 可能更慢；
- **AOT 用于交付/离线部署，不用于性能优化**；日常开发和压测用源码形态。

### 2.5 单端口与静态资源

- `/ws` 与 HTTP 共用 9501，浏览器同源，无 CORS，也不用为 WebSocket 单独开网关端口。
- `public/` 静态目录在容器里 `:ro` 挂载：**改前端只需复制文件，不用重建镜像**；改 `app/`、`config/` 必须重建 AOT 镜像。
- 首页 `/` 由 `IndexController::home()` 返回 `public/index.html`，显式加 `no-store`，避免首页 HTML 被浏览器缓存；静态资源走 `ETag + must-revalidate`，配合 `?v=` 版本号。
- Nginx 反代时，`/ws` 必须带 `proxy_http_version 1.1` + `Upgrade/Connection`，`proxy_read_timeout` 拉长（如 3600s）。

---

## 3. WebSocket 接入层经验

### 3.1 单路径多协议复用：`WsMux`

同一 `/ws` 同时承载三套协议，按 JSON 顶层字段分流，不做语义解析：

| 顶层字段 | 路由 |
|---|---|
| 非空字符串 `t` | Saltline Coop `GameRoomHandler` |
| 非空字符串 `cmd` | 斗地主 `DdzSocketHandler`（含 `auth.login` / `ping` / `ddz.*`） |
| 其他/纯文本 | 旧 Echo 协议（延迟到首帧才回调 `onOpen`，避免给游戏连接多发 welcome） |

为什么这样做：

- 不破坏已有斗地主联机链路，也不破坏旧 `Echo` 验收脚本；
- `MasterWebSocketListener::matchesPath()` 只认一个路径字符串，多加 `/ws/game` 要动监听器；
- `onClose` 必须三路 fan-out：斗地主要摘 presence，Coop 要退房，Echo 只处理真正开过的连接。

**经验：** 能做“一个连接多协议 mux”的前提是每个协议的首帧都有稳定的判别字段，并且各协议的状态完全隔离；如果以后接入第四个协议，继续扩展 mux 的分流表即可，不要复制端口。

### 3.2 鉴权与在线状态

斗地主/游戏 WS 的当前做法：

1. HTTP `POST /api/socket/ticket` 取一次性票据（HS256，60s 有效）；
2. WS 建连后首条发 `auth.login {ticket}`，`Ticket::consume()` 通过 Redis 原子消费，**一张票只换一条连接**；
3. 登录成功 `bindUid(connId, uid)`，同时在本 worker 维护 `connId→uid`、`uid→连接数`；
4. `Presence` 写 Redis：`socket:node:{nodeId}`（带 TTL）与 `socket:presence:{uid}`（SET，带 TTL）；
5. 定时器 `ws.presence` 定期续期节点键和在线 uid；节点清理 5 分钟最多一次，扫掉已过期节点。

几个容易漏的点：

- `onClose` 时 `MasterWebSocketListener` 先从 registry 摘连接再回调 handler，所以 **handler 必须自己保存 `connId→uid`**，否则关连接时查不到人；
- 同一 uid 多端在线时，关掉一条连接不能把 presence 整个摘掉，要按连接数递减；
- 别把 uid 放 URL 查询串上，统一走 `auth.login`；
- 当前票据接口是 demo 语义（按请求里的 uid 直接签发），**上线必须换成真实登录态/JWT 校验**，否则任何人都能冒充别人。

### 3.3 跨 worker 广播

Swoole 按 `fd` 把连接绑到 worker，同一个房间的 4 个玩家大概率分散在不同 worker；所以“只调本地 `sendToGroup`”在单 worker 下能跑，一扩 worker 就出问题。

Coop 的 `SwooleRoomChannel::sendToRoom()` 两条路缺一不可：

```php
$local = $registry->sendToGroup('room:' . $room, $payload);   // 1. 本 worker
$this->relay()?->publish(RelayTarget::GROUP, 'room:' . $room, $payload); // 2. 其它 worker
```

- 中继频道：`ws:relay`，`origin = hostname:pid`，其他 worker 跳过同 origin 再投本地组；
- Redis 挂掉时中继异常被吞掉，只保留本 worker 投递，不把主流程打挂；但这意味着**多 worker 下同房跨 worker 会失联**，必须在日志/`/doctor` 暴露；
- Redis pub/sub 是“至多一次、按发布者保序”：FPS 快照丢一帧无所谓（下一帧全量），关键事件要带 `seq` 去重，结算这类关键帧由客户端/房主重发兜底。

斗地主的推送类似但反向：它不组播，而是用 `RegistryHolder::sendToUid()` 对房间内每个 uid 逐个推送（`PushClient` / 本地 registry + Redis 中继），天然支持三人落在不同 worker；公共事件 payload 相同，发牌/结算等含手牌事件按座位单独构造，只含本人手牌。

### 3.4 连接生命周期与心跳

- **传输层**：WS 心跳 15s，PING/PONG 由 `MasterWebSocketListener::heartbeat()` 维护；
- **应用层**：Coop 另有一层“无帧判定”：3s 没收到某玩家帧 → 广播 `stale`；15s → 踢人并广播 `roster`；
- 心跳/巡检只扫本 worker 内存里的 `$members`，不查 Redis，避免每秒放大成 Redis 请求；
- `ping` 在斗地主 `DdzSocketHandler` 里解析完立刻回 `pong`，不碰 Redis/业务，作为 RTT 观测口径最干净。

### 3.5 限长、限频与输入清洗

- 业务层先判 `strlen($data) > MAX_FRAME_BYTES` 再 `json_decode`：FPS 单帧上限 2048B，超限直接丢弃并计违规；
- 令牌桶：40 帧/秒、桶容量 80；超限静默丢帧，连续超频 5s 踢出；
- 昵称清洗：去控制字符、trim、按 UTF-8 字符数截断（不落 HTML）；
- 错误统一为 `{t:"error", code, msg}`（Coop）或 `{cmd, req_id, code, msg}`（斗地主）。

**经验：** Swoole 的 `package_max_length` 是连接层上限（8MB），业务层必须自己再收一个更小的帧上限；否则恶意客户端可以发超大 JSON 拖垮解析。

---

## 4. Saltline 合作 FPS 后端

### 4.1 职责划分

| 事项 | 房主浏览器 | 其他玩家 | PHP 后端 |
|---|---|---|---|
| 位移/相机 | 自算 | 自算 | 转发 |
| 敌人 AI、命中、伤害 | 权威 | 只渲染快照 | 转发（不校验语义） |
| 继电器/波次/撤离 | 权威 | 镜像 | 转发 |
| 房间、座位、房间码、host | 发起 | 加入 | 权威 |
| ready/start/kick/超时 | 被指定/触发 | — | 权威 |
| 结算评分、战绩 | 上报结果 | — | 校验 + 幂等落库 |
| 鉴权、限流、审计 | — | — | 权威 |

一句话：**后端管“谁能进这个房间、消息发给谁、这局结果记什么”，不管“这一枪打没打中”。**

### 4.2 房间模型与 Redis 键

配置集中在 `Config\Coop`（全部 AOT 常量，改动需重建镜像）：

| 常量 | 值 | 说明 |
|---|---|---|
| `MAX_PLAYERS` | 4 | 房间人数上限 |
| `FRAME_MAX_BYTES` | 2048 | 单帧上限 |
| `RATE_PER_SEC / RATE_BURST` | 40 / 80 | 上行令牌桶 |
| `STALE_SECONDS / STALE_KICK_SECONDS` | 3.0 / 15.0 | 无帧判定 / 踢人 |
| `OFFLINE_REAP_GRACE` | 60 | 全员离线宽限期 |
| `IDLE_ROOM_SECONDS` | 600 | 空闲回收 |
| `ROOM_TTL` | 7200 | Redis 房间 TTL |
| `ROOM_CODE_CHARSET` | `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` | 4 位房间码，去掉 0/O/1/I |

Redis 键（命名空间 `game:`）：

| Key | 内容 | 用途 |
|---|---|---|
| `game:room:{CODE}` | 房间 JSON（host、phase、players、结果等） | 跨 worker 事实源 |
| `game:uid:{uid}:room` | 当前房号 | 防一人多房 / 大厅“继续” |
| `game:code:{CODE}` | 建房锁 | `SET NX` 防并发撞码 |
| `game:rooms` | 存活房间码集合 | sweep 扫描用 |
| `game:lock:{CODE}` | 房间读-判-写短锁（带 token） | 成员变更串行化 |
| `game:metrics:{YmdHi}` | 分钟指标 hash | frames/rooms/drops/kicks |

每个 worker 只在内存里缓存“本 worker 连接 → 成员”的轻量映射，用于热路径校验 host、限流、stale；房间事实源始终在 Redis。

### 4.3 协议设计

信封（JSON text，UTF-8）：

```json
{"t":"join","room":"7K2Q","name":"breacher","uid":"u_xxx","sid":"tab-1"}
{"t":"frame","seq":128,"d":{ "...":"payload 对服务端不透明" }}
{"t":"ping","c":1734000000123}
```

服务端补字段后原样转出：

```json
{"t":"frame","seq":128,"from":"p3","at":1734000000456,"d":{...}}
```

控制帧：

| `t` | 方向 | 服务端动作 |
|---|---|---|
| `join` | C→S | 建房/加入、分配 pid、绑 group、写 Redis、回 `welcome`、广播 `roster` |
| `leave` | C→S | 摘 group、删 Redis 成员、广播 `roster`；房主离开 → `host_lost` |
| `ready` | C→S | 改座位状态，广播 `roster` |
| `start` | C→S | 仅房主；置 `phase=playing`，广播 |
| `result` | C→S | 仅房主；校验 + 落库 + 广播 `closed` |
| `kick` | C→S | 仅房主；服务端断开目标连接 |
| `ping` | C→S | 回 `pong {c, serverTime}`（顺带做时钟同步） |

透传帧：`frame`、`snapshot`、`event`、`shot`、`state`、`hello` 等一律“限长 → 限频 → 加 `from/at` → 广播”，服务端不解析 `d`。`snapshot` / `result` / `start` / `kick` 仅房主可发（`RoomProtocol::HOST_ONLY`）。

为什么不直接上二进制：

- `ConnectionInterface::send(string)` 走 `push()` 默认 TEXT opcode，发二进制要改契约包 + 两个连接实现 + 重编 AOT；
- 4 人 × 15 Hz × 300–800 B ≈ 每人 12 KB/s，JSON 完全够用；
- 信封和 payload 分离后，未来换二进制只需要替换编码层，业务 handler 不用动。

### 4.4 房间生命周期、stale 与回收

| 机制 | 触发 | 动作 |
|---|---|---|
| 无帧提示 | 3s 没收到该玩家 `frame` | 广播 `stale`（不踢，等回来） |
| 无帧踢人 | 15s 没收到 | 踢出并广播 `roster` |
| 活跃续期 | 房间有帧在流动，每房每 60s 至多一次 | `registry->touch()` 续 `touchedAt` |
| 全员离线宽限 | 全员离线超过 60s | 回收房间（给刷新留出“先断后连”的时间） |
| 空闲回收 | 等待/结算状态超过 600s 无操作 | 回收房间 |
| 房主离线超宽限 | sweep 发现 host 离线 | 广播 `host_lost`，结束本局 |
| Redis TTL | 2h | 兜底过期 |

`tick()` 每 worker 每秒巡检本 worker 的成员；`sweep()` 只在 worker 0 每秒跑，逐房抢锁并在锁内复查，避免和“刚好开局”打架。

**重连体验的关键：** FPS 的 uid 存 `sessionStorage`，刷新/断线后同 uid 可原座位重连；客户端 1s 起指数退避自动重连（最多 5 次），重连后由房主重发一次全量 `snapshot` + 任务状态（客户端发 `resync` 请求）。所有离线宽限、重连回房、大厅“继续”都是围绕这一点设计的。

### 4.5 结算与落库

- `result` 必须来自房主、房间必须处于 `playing`、该房间只能被接受一次（`CoopRoomRegistry::recordResult()` 校验）；
- 校验通过后立即广播 `closed`，**落库不阻塞对局**：`MatchRecorder` 在短协程里写库，最多重试 3 次（退避 200ms×attempt），失败只写 `coop` 日志；
- 幂等：进程内 `$seen` 去重 + DB `UNIQUE(room_code, started_at)` + `INSERT IGNORE`；
- 战绩表：`game_match`、`game_player_stat`（`docker/mysql80-init/02_game.sql`），统一 `utf8mb4 + utf8mb4_general_ci`；
- MySQL 挂了：对局不受影响，`/api/coop/leaderboard` 与 `/api/coop/match/{id}` 返回 503，`/api/coop/rooms` 仍 200。

### 4.6 观测与压测

- `GET /doctor` 追加 `coop` 段：本 worker 的连接数、房间数、host/client、总帧数、丢弃数、踢人数、transport、workerId；
- 指标定时 flush 到 Redis `game:metrics:{YmdHi}`，记录 frames/drops/joins/kicks；
- 日志事件：`room.create` / `room.join` / `room.leave` / `room.close`、`frame.drop`、`match.record` 等。

实测结果（`README-coop.md` 记录）：

| 项目 | 结果 |
|---|---|
| 后端单测 | 44/44 |
| WS 协议模拟 | P0 22/22、P1 28/28、P2 13/13 |
| 无头双页签联调 | M0 18/18、M1 18/18、WIN 5/5 |
| 压测（4 人 × 15Hz × 120s，单 worker 本机） | 发送 6124 帧，丢帧 0，广播 24496 帧，重复 0；avg 2.079ms / p50 1.914ms / p95 2.779ms / p99 4.246ms / max 50.875ms（阈值 p99<15ms） |

原始日志：`.doubao/load_p3.log`。

### 4.7 FPS 后端的边界与教训

- **房主单点**：v1 不做房主迁移；房主掉线直接 `host_lost` 结束本局。房主切后台会被浏览器降频，导致全队卡顿——前端用 `visibilitychange` 提示，切回前台后主机补发快照。
- **不要用 PHP 重跑物理/AI**：three.js 物理在 PHP 里不现实，AOT 二进制每帧做逻辑也不划算；如果要做竞技 FPS 或反作弊，应引入专用游戏服务器（Go/Rust/C++ 等），PHP 只保留大厅、匹配、会话、战报。
- **单 worker 是 v1 验收口径**：多 worker 能力在代码里（Redis 房间 + `WsRelay`），但未做跨 worker 压测验收；扩 worker 前先看 §3.3 和 §9 的坑。
- **payload 不解析是刻意设计**：游戏协议还在迭代，服务端一旦解析 `d`，每次改字段都要重编 AOT 和回归；稳定信封 + 不透明 payload 省了大量联调成本。

---

## 5. 斗地主后端

### 5.1 服务端权威与信息隐藏

斗地主与 FPS 的权威位置完全相反：

- 物理/AI/命中交给房主；牌类则**手牌、底牌、发牌结果、回合判定必须在服务端**；
- 客户端只发意图：`ddz.bid` / `ddz.play` / `ddz.pass` / `ddz.sync`，服务端用 `Rules` 最终裁判；
- 出站状态按 uid 裁剪：`you.hand` 只序列化自己的手牌，其他人只给 `left`（剩余张数）；底牌在叫地主结束前不下发；
- 每次动作后对房间内每个 uid 逐人推送：公共事件（`ddz.played` / `ddz.passed` / `ddz.turn` / `ddz.bid.*` / `ddz.room.update`）同一 payload 投递；发牌 `ddz.game.start`、结算 `ddz.settle` 按座位单独构造。对局中的公共快照只带 `handCount`，不带任何手牌，底牌在叫地主结束前不下发。

### 5.2 状态模型与 Redis 键

一个房间 = 一个 JSON 快照（公共状态）+ 每个座位一份手牌 JSON，整体读写，方便加锁和排障：

```json
{
  "v": 1, "version": 37, "code": "123456", "phase": "playing",
  "owner": "u_a", "landlord": 1,
  "seats": [
    {"uid": "u_a", "name": "你", "ready": true, "robot": false, "timeouts": 0},
    {"uid": "u_b", "name": "小满", "ready": true, "robot": true, "timeouts": 2},
    {"uid": "u_c", "name": "阿竹", "ready": true, "robot": false, "timeouts": 0}
  ],
  "bottom": [12, 33, 51],
  "turn": 1, "passStreak": 0,
  "last": {"seat": 2, "cards": [21, 22], "pattern": {"type": "pair", "rank": 9, "len": 2}},
  "bombCount": 1, "multiplier": 2,
  "deadline": 1733700320, "touchedAt": 1733700300.123
}
```

实际实现（`App\Game\RoomStore`）：

| Key | 内容 | TTL |
|---|---|---|
| `ddz:room:{code}` | 房间公共状态 JSON（含 `touchedAt`） | `Game::ROOM_TTL = 7200s` |
| `ddz:hand:{code}:{seat}` | 该座位手牌 JSON | 随房间续期 |
| `ddz:uid:{uid}` | `{code, seat}` 定位（防一人多房 / 重连） | 2h |
| `ddz:rooms` | 存活房间码集合（sweep 用） | — |
| `ddz:code_seq` | 6 位数字房间码自增序列 | — |
| `ddz:lock:{code}` | 房间读-判-写短锁（带 token） | 5s |
| `ddz:lock:u:{uid}` | uid 级短锁（建房/进房/退房串行化） | 5s |

房间码实现为 6 位数字（`Game::ROOM_CODE_LEN = 6`，自增取模到 100000–999999，撞存活房间就顺延），与早期方案里的 4 位字母码不同；改动配置需重建 AOT。

### 5.3 并发一致性：锁、顺序与复查

多 worker（或单 worker 多协程）下，同一房间的两次操作可能同时进来；斗地主用“双层短锁 + version”解决：

1. **固定加锁顺序：先 uid 锁，再房间锁**（建房/进房/退房）。所有路径都按这个顺序，避免死锁；
2. 房间读-判-写用 `ddz:lock:{code}`，`SET NX EX 5`，值为随机 token；
3. 解锁用 Lua 比对 token 再删，锁过期被别人抢走时自己的 `DEL` 变空操作；
4. **锁内复查**：拿到房间锁后重新 `locate($uid)` / `loadRoom()`，因为拿锁前可能已被并发请求改过；
5. 出牌/过牌带 `version`（等价于 `seq`），服务端校验 `version === room.version`，不匹配直接回 `40328`（操作冲突，请稍候重试），客户端重试即可；
6. 锁内只做 Redis 读-判-写和纯函数规则计算，推送在锁外（或拿完数据后）做。

锁的核心 Lua：

```php
// 加锁（实际用 EVAL，让 KEYS 走 redis.key_prefix）
"if redis.call('set', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2]) then return 1 else return 0 end"
// 解锁：比对持有凭证
"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"
```

`RoomService::lockedAct()` 统一封装“取定位 → 读房间 → 加锁 → 锁内重读 → 执行回调 → finally 解锁”，避免每个动作各写一遍锁。锁 TTL 5s 覆盖一次读-算-写的 P99，同时保证进程崩溃后房间最多卡 5s。

**经验：** 单 worker 也不能假设没有并发——`locate()` 里有 Redis 调用，Swoole 协程会在此让出 CPU，同一 worker 内两个并发 join 仍可能同时通过锁外检查。锁外检查只能当快速路径，最终裁决必须在锁内。

### 5.4 回合状态机与倒计时

阶段流转：

```
waiting（等待入座：满 3 人且全员准备自动 beginRound；房主也可 start）
  → bidding（叫分 10s，随机首叫 / 叫分流程）
  → playing（出牌 20s；地主先出；逆时针轮转）
  → over（有人出完，算倍数、结算；可重新准备开下一局）
```

关键参数（`Config\Game`）：

| 参数 | 值 | 说明 |
|---|---|---|
| `BID_SECONDS` | 10 | 叫分思考时间 |
| `TURN_SECONDS` | 20 | 出牌思考时间 |
| `TIMEOUTS_TO_ROBOT` | 2 | 连续超时 2 次转托管 |
| `ROBOT_SECONDS` | 1.2 | 托管位/空位思考时间（避免掉线者拖 20s） |
| `MAX_REDEAL` | 5 | 三家都不叫时重发上限，超过按牌力指定地主 |
| `IDLE_ROOM_SECONDS` | 600 | 等待/结算房空闲回收 |
| `OFFLINE_REAP_GRACE` | 60 | 全员离线宽限期 |
| `ROOM_TTL` | 7200 | Redis 房间 TTL |

**最典型的一次事故：阶段切换忘重算 `deadline`。**

- 现象：刚定完地主，地主一张牌没点就被自动打出，随后提示“还没轮到你出牌”，整局节奏乱掉；
- 根因：`assignLandlord()` 改了 `phase/turn/landlord`，但 `deadline` 还是叫分阶段的旧时间戳，`sweepExpired()` 下一秒就把它当作出牌超时并 `autoAct()`；
- 修法：抽出 `RoomService::thinkSeconds($room, $seat)` 统一计算思考时长（真人按阶段 10s/20s，托管位 1.2s）；`assignLandlord()`、`beginRound()`、`saveAndTurn()` 等所有换手/换阶段路径都统一走它重算 `deadline`；
- 教训：**凡是“进入新阶段/换行动者”的状态迁移，都要显式设置 `deadline`；不要依赖上一个阶段残留的值。** 加回归脚本断言 `ddz.turn` 的 `deadline - server_time ≈ 20s`。

### 5.5 超时扫描、托管与房间回收

`ddz.sweep` 只在 worker 0 每秒执行一次 `RoomService::sweepExpired()`：

1. 遍历 `ddz:rooms` 集合；房间键不存在就 `forget` 死码；
2. `bidding/playing`：`deadline <= now` → 抢房间锁 → 锁内重读并复查 deadline/phase → 该座位 `timeouts++`；连续 2 次转 `robot`；叫分阶段自动“不叫”，出牌阶段用 `Rules::autoAct()` 自动出牌或过牌（领出时出最小合法牌）；
3. `waiting/over`：`idle > 600s` 或（`idle > 60s` 且全员离线）→ 锁内复查后回收整间房，清各座位 `ddz:uid:{uid}`，推 `ddz.room.closed`；
4. 每次 `saveRoom()` 自动盖 `touchedAt`，旧房没有该字段时用 `ROOM_TTL - TTL` 反推房龄兜底。

**60s 宽限期是必须的**：普通 F5 刷新会先断 WS、1–3 秒后再连回来；没有宽限期会把玩家自己正在用的房删掉，“继续”按钮也就没了。反过来说，“列表里一堆关掉标签页留下的死房”靠“只显示有人的房 + 空闲回收 + 离线宽限”三级兜底解决。

### 5.6 断线重连与大厅口径

- 客户端 uid 存 `sessionStorage`（每个标签页一个，刷新保留）——同一浏览器多开标签页就是多个玩家；用 `localStorage` 会让三个标签共用一个 uid，服务端只给一个座位，表现为“其他玩家出不来牌”；
- `ddz.sync` 返回 `room + hand + deadline + server_time`，前端据此重建牌桌、恢复倒计时（`skew = server_time - 本地now` 补偿本机时钟差）；
- `ddz.uid:{uid}` 是重连定位关键：已在本房时 `create/join` 直接走 `reenter` 返回当前房间；
- 大厅入口策略：点“联机对战”先给大厅列表，不自动跳回上局；只有真正断线重连（`onReconnected`）才自动 `ddz.sync` 回桌；列表卡片用服务端算的 `mine` 字段标记“继续/回房”；
- 超时倒计时显示统一用服务端 `deadline`，不要用客户端本地开始时间计时。

### 5.7 规则引擎移植

这是斗地主最大的确定性工作量，原则是“纯函数 + 共享用例”：

- 牌 id：0..51 = `(v-3)*4 + suit`，52=小王，53=大王；`Card::rankOf()` / `deck()` / `label()`；
- `Rules::parse(array $ids): ?array` 识别牌型；`Rules::beats($candidate, $last): bool` 判断能否压过；`Rules::autoAct($hand, $last)` 给超时托管/机器人自动出牌；
- 移植自前端 JS 的约定必须对齐：牌型名（`single/pair/trio/trio1/trio2/straight/pairs/plane/plane1/plane2/four2/four22/bomb/rocket`）、`type/main/len`、王炸恒真；
- 双端防漂移：抽一份共享 `fixtures/combos.json`（约 300 条：牌→期望牌型、两组牌→期望胜负），JS 和 PHP 各跑一遍，要求 0 差异；再补模糊测试（随机 1000 手牌，断言 `parse` 幂等、`beats` 反对称、自动出牌都能被 `parse` 认出来）；
- 服务端永远是最终裁判：客户端的 `rules.js` 只用于单机模式和本地提示，提交出牌仍由 `RoomService::play()` 校验“牌是否真在他手里”+“牌型是否合法”+“是否压过”。

### 5.8 命令协议与错误码

沿用组件包帧格式，不另发明协议：

```json
{"cmd":"ddz.play","req_id":"r17","data":{"cards":[21,22],"version":37}}
{"cmd":"ddz.turn","req_id":"","code":0,"data":{"seat":1,"deadline":1733700320,"version":38,"server_time":1733700300.1}}
```

客户端命令（`CommandMap` 显式映射）：

| cmd | 说明 |
|---|---|
| `ddz.room.create` / `ddz.room.join` / `ddz.room.leave` | 建房 / 加入 / 离开 |
| `ddz.room.ready` / `ddz.game.start` | 准备（满 3 人全员准备自动开局）/ 房主手动开局 |
| `ddz.bid` / `ddz.play` / `ddz.pass` | 叫分 / 出牌 / 不出 |
| `ddz.sync` / `ddz.rooms` | 重连全量同步 / 大厅列表 |
| `auth.login` / `ping` | 票据登录 / 延迟探测（handler 内直接处理） |

服务端推送（每次动作后按 uid 推）：

- 公共事件：`ddz.room.update`、`ddz.bid.played`、`ddz.bid.turn`、`ddz.bid.result`、`ddz.redeal`、`ddz.played`、`ddz.passed`、`ddz.turn`、`ddz.room.closed`；
- 含手牌事件：`ddz.game.start`（按座位下发自己的 17 张）、`ddz.settle`（结算时下发三家手牌与得分）；
- 倒计时相关帧带 `deadline` 和 `server_time`；
- 动作 ack 只带 `{version}`；客户端靠推送事件驱动 UI（diff 驱动：手牌变 → 重排；`event.t=play` → 播动画；`phase=over` → 结算页）。

错误码集中在 `RoomService`（40320–40330），例如：

| code | 含义 |
|---|---|
| 40321 | 房间已满 |
| 40323 | 已开局 |
| 40324 | 还没轮到你 |
| 40325 | 牌型不合法 |
| 40326 | 压不过上家 |
| 40327 | 你没有这些牌 |
| 40328 | 操作冲突/版本过期（重试） |
| 40329 | 状态不允许（阶段不对） |
| 40330 | 叫分不合法 |

**AOT 坑：** 可空函数流进 `: array` 闭包。`afterBidActed()` 返回 `?array`，在 `bid()` 的 `static fn(...): array` 里直接 `return self::afterBidActed($room);` 会抛 `Return value must be of type array, null given`，客户端**收不到 ack**，表现就是叫分/出牌小概率卡死；必须写 `?? ['data' => ['version' => ...]]`。

### 5.9 安全与防作弊清单

| 面 | 当前/建议做法 |
|---|---|
| 身份 | 登录成功后 uid 由票据会话决定，不信请求体里的 uid；**当前票据接口是 demo 实现，上线必须替换成真实登录态** |
| 发牌 | `random_int` 服务端洗牌；底牌/别人的手牌不出站 |
| 手牌脱敏 | 出站统一走 `Notifier`/`pushRoom`，只给 `you.hand`，其他只给 `left` |
| 伪造出牌 | `ddz.play` 校验每个牌 id 是否真在手里（`array_search`），否则 40327 |
| 重放/乱序 | 房间 `version` 单调递增，客户端丢弃旧帧；服务端不接受客户端指定 version 覆盖 |
| 并发 | 房间锁 + uid 锁 + 锁内复查 + 固定锁顺序 |
| 刷接口 | 当前 handler 未见按 uid 限流，**生产需补** `RateLimiter`（例如 10 条/秒） |
| 房间码爆破 | 6 位数字空间已足够；若担心枚举可加按 IP 失败计数冷却 |
| 昵称 | 去控制字符、限长（`Game::NAME_MAX = 16`），不落 HTML |

### 5.10 摘除 MySQL 的决策

斗地主对局全程只读写 Redis，MySQL 对它是零贡献，却占着约 354 MiB 内存和一半起栈时间。2026-12-12 把 compose 里 `mysql80` 服务、`app.depends_on.mysql80` 以及 `admin`/IM 相关落库代码按“注释保留”方式摘除：

- 结果：app 13.7 MiB + redis 6.5 MiB；`/`、`/doctor`、`/api/test/random`、`/api/test/static` 全 200；WS `echo` / `ddz.rooms` 正常；`smoke_ddz.mjs` 23/23；
- 数据卷 `ddz-mysql80` 保留，想恢复取消注释后 `docker compose up -d mysql80` + 重建 app 即可；
- 同样的思路适用于任何“其实只在结算写一次”的游戏：**对局过程 Redis，结算按需落库**；本仓库的 Coop 需要排行榜/战绩，所以保留 MySQL，但写入同样异步且幂等。

---

## 6. 通用可复用套路

### 6.1 新游戏接入 TypePHP 的 10 步清单

1. **画权威图**：决定客户端/服务端谁最终裁决；列出哪些数据绝不能发给非本人。
2. **定协议信封**：统一 `{t, seq, ...}`（透传型）或 `{cmd, req_id, data}`（命令型）；先定义错误码和版本字段。
3. **选传输**：优先复用 `/ws`（`WsMux` 加一路分流）；只有协议判别冲突时才考虑新路径。
4. **定 Redis 键模型**：每房一个 JSON + 必要的索引/定位键；所有键带 TTL；写清哪些字段在锁内读写。
5. **写状态机纯函数**：规则/回合/计分尽量做成无 IO 的纯函数（`Engine`/`Rules`/`RoomProtocol`），Redis 和推送放外层。
6. **套房间锁与并发纪律**：固定锁顺序、token + Lua 解锁、锁内复查、版本号 CAS。
7. **补超时与回收**：所有“等待玩家”的状态都要有 `deadline`；阶段切换统一重算；worker 0 定时扫描 + 锁去重；给出离线宽限和空闲回收阈值。
8. **打通断线重连**：登录/会话恢复 → `sync` 拉全量 → 客户端 diff 重建视图；不要一掉线就删房。
9. **加护栏与观测**：帧长、限频、昵称清洗、错误码、日志、`/doctor` 指标段；关键路径零阻塞 IO。
10. **写测试**：纯函数单测 → 内存 store/fake 连接集成 → WS 模拟脚本 → 无头浏览器联调 → 压测（p99/丢帧/幂等）。

### 6.2 选型速查

| 问题 | 推荐 | 备注 |
|---|---|---|
| 权威放哪 | 牌类/竞技→服务端；合作 PvE→客户端房主 | 不同选择决定后端复杂度差一个量级 |
| 传输格式 | 小规模先 JSON；超过带宽/延迟阈值再考虑二进制 | 信封与 payload 分离，换编码不改 handler |
| 房间事实源 | Redis（带 TTL + 锁）；单机小规模可内存降级 | 内存实现只用于单测/降级，不能当多实例方案 |
| 战绩存储 | MySQL，utf8mb4 + utf8mb4_general_ci；只在结算写 | 唯一键幂等；失败异步重试，不影响对局 |
| 定时任务 | 业务放 worker 0 + 锁；连接级任务每 worker 各跑 | 多实例时所有业务任务都要能抢锁去重 |
| WS 扩缩容 | 先单 worker 跑通；需要时扩 master worker + `WsRelay` | `max_request` 必须 0；压测跨 worker 再上线 |
| 推送方式 | 广播型→房间 group；私密型→按 uid 逐人推 | 不要为了省一次推送而组播未裁剪数据 |

### 6.3 代码组织（当前仓库可参考）

```
app/
  WebSocket/
    WsMux.php               # /ws 多协议分流
    GameRoomHandler.php     # Coop 房间/中继/限流/stale
    RoomProtocol.php        # Coop 信封纯函数
    DdzSocketHandler.php    # 斗地主 WS：ping/auth.login/命令分发
  Game/
    Card.php / Rules.php    # 斗地主牌与规则（纯函数）
    RoomStore.php           # Redis 键、Lua 短锁
    RoomService.php         # 斗地主状态机/回合/超时/回收
    DdzHandler.php          # ddz.* 命令适配
  Service/Coop/
    CoopRoomRegistry.php    # 房间状态机（可注入 store）
    RedisCoopRoomStore.php  # Redis 实现
    MemoryCoopRoomStore.php # 单测/内存实现
    MatchRecorder.php       # 异步重试 + 幂等落库
  Service/RoomChannel/
    SwooleRoomChannel.php   # 本地 group + WsRelay
  Socket/
    CommandMap.php          # cmd → 静态闭包 映射
    Presence.php            # socket:node / socket:presence
  Server/
    MasterHttpServer.php    # worker 启动、WS 装配、定时器
  Controller/CoopController.php # /api/coop/*
  Timer/                    # worker0 业务定时任务
```

**经验：** 把“可测试的核心”与“依赖 Swoole/Redis 的壳”分开：`RoomProtocol`、`Rules`、`CoopRoomRegistry`（注入 `CoopRoomStoreInterface`）都能在普通 PHP 里跑单测；`GameRoomHandler` 用 fake connection + in-memory store 就能验证限频/踢人/stale。

---

## 7. 测试与压测

### 7.1 测试金字塔

| 层级 | 对象 | 当前做法/脚本 | 验收标准 |
|---|---|---|---|
| 纯函数单测 | `RoomProtocol`、`CoopRoomRegistry`、`Rules`、`MatchRecorder`、`WsMux` | `typephp/tests/*.php`，本机无 Swoole 时用 `.doubao/mini_phpunit_runner.php` | 编解码往返、非法帧、撞码、幂等、规则用例 0 差异 |
| WS 协议模拟 | 真实容器 + Node WS 客户端 | `.doubao/ws_room_sim.mjs`（P0 22 项）、`ws_coop_p1_sim.mjs`（P1 28 项）、`ws_coop_p2_sim.mjs`（P2 13 项） | 房间表、控制帧、限频、stale、落库、查询全过 |
| 浏览器联调 | 无头 Edge 双页签/三页签 | `.doubao/verify_coop_m0.mjs`、`verify_coop_m1.mjs`、`verify_coop_win.mjs`；斗地主 `smoke_ddz.mjs` 23 项、`resume_check.mjs`、`reap_check.mjs`、`landlord_turn_check.mjs`、`preselect_check.mjs` | 画面同步、自动开局、继电器、断线重连、倒地救援、结算、刷新恢复、房间回收 |
| 压测 | 4 客户端 × 15Hz × 120s | `.doubao/ws_coop_load.mjs` | 丢帧 0、p99 RTT < 15ms（本机） |
| AOT 门禁 | 编译 + 兼容性 | `tests/AotCompatTest.php`、`php tools/wire/generate.php --check` | 无运行期反射/动态代码，Wire 一致 |

当前 `README-coop.md` 记录的最近一次回归：单测 44/44；P0 22/22、P1 28/28、P2 13/13；M0 18/18、M1 18/18、WIN 5/5；压测 p99=4.246ms、丢帧 0/6124。

### 7.2 测试设计经验

- **时间可注入**：`CoopRoomRegistry` / `GameRoomHandler::tick($now)` / `sweep($now)` 接受 `$now`，单测可以直接“拨表”验证 3s stale、15s kick、60s 宽限、600s 回收，不用真等；
- **依赖可替换**：`CoopRoomStoreInterface` 有 Redis 与 Memory 两套实现；`MatchSinkInterface` 有 DB 与 Memory 两套；`FakeWsConnection` 模拟发送/关闭；
- **压测口径要单一**：斗地主 `ping` 在 handler 入口直接回 `pong`，不碰 Redis/业务，测出来是纯 socket 往返；Coop 压测统计“发送→收到广播”的端到端 RTT，包含上下行和广播扇出；
- **浏览器测试要容忍低帧率**：无头 SwiftShader 渲染很慢，动画过渡/弹簧状态会爬得慢；断言用轮询等待（`waitFor`）而不是固定 sleep 一小段；需要交互时用 CDP `Input.dispatchMouseEvent` 而不是只派发 DOM 事件（指针锁、`isTrusted` 相关逻辑只认真实输入）；
- **前端缓存会骗人**：改完前端看到旧界面时，先看 `public/` 挂载路径、`?v=` 和首页 `Cache-Control`；必要 Ctrl+F5 一次。

### 7.3 常用验证命令（仓库根目录）

```powershell
# 后端单测（本机 PHP 无 Swoole）
php .doubao\mini_phpunit_runner.php typephp\tests\RoomProtocolTest.php typephp\tests\CoopRoomRegistryTest.php typephp\tests\CoopRoomHandlerTest.php typephp\tests\WsMuxTest.php typephp\tests\MatchRecorderTest.php

# WS 协议联调（需容器在跑）
node .doubao\ws_room_sim.mjs
node .doubao\ws_coop_p1_sim.mjs
node .doubao\ws_coop_p2_sim.mjs

# 压测：4 人 × 15Hz × 120s
node .doubao\ws_coop_load.mjs --clients=4 --hz=15 --seconds=120
```

---

## 8. 部署、运维与排障

### 8.1 构建与更新

| 改动内容 | 需要做什么 | 生效方式 |
|---|---|---|
| 只改前端静态文件（`public/*.js` / `index.html`） | 复制到 `typephp/public/`（容器 `:ro` 挂载） | 刷新页面（普通 F5；必要时 Ctrl+F5） |
| 改 PHP 业务代码 / `config/` 常量 / 路由 / Wire | `docker compose up -d --build app` | 重建 AOT 镜像并重启容器 |
| 只改 `docker-compose.yml` 环境变量 | `docker compose up -d app` | 容器重建，无需重编 |
| MySQL 初始化 SQL | 空卷首次启动自动执行；已有卷需手工执行 SQL | 重启 mysql80 |

### 8.2 环境与配置

- `APP_PORT`（默认 9501）、`TYPEPHP_MASTER_WORKER_NUM`（Coop/斗地主验收默认 1）、`TYPEPHP_SERVER_MAX_REQUEST`（默认 0，长连接必须 0）。
- 安全相关环境变量（生产必改）：`TYPEPHP_SKELETON_SOCKET_TICKET_SECRET`、`TYPEPHP_SKELETON_SOCKET_TICKET_ISSUE_TOKEN`、`TYPEPHP_SKELETON_SOCKET_INTERNAL_TOKEN`。
- 新表统一 `utf8mb4` + `utf8mb4_general_ci`（兼容 MySQL 5.7/8.0，不用 `0900_ai_ci` / `unicode_ci`）。
- 当前仓库 `public/` 是静态文件镜像目录：FPS 前端构建产物放 `public/` 根（`index.html` + `net.js`），斗地主页面同样走静态/路由，二者互不覆盖。

### 8.3 排障顺序（从外到内）

1. `curl http://127.0.0.1:9501/doctor`：看 worker 状态、WS/Coop 段、房间数、丢弃/踢人计数；
2. 看容器日志（`docker logs typephp-app-1` / 对应 compose 项目）：`room.create`、`frame.drop`、`match.record`、`ws: command failed`；
3. 看 Redis：`game:rooms`、`ddz:rooms` 是否有残留死房；手动清理测试残房只删 `ddz:room:* / ddz:hand:* / ddz:uid:*` 和索引集合，不影响在线连接（玩家下一次操作会收到“房间不存在”再回大厅）；
4. 看 `public/` 挂载是不是当前项目的目录：`docker inspect <app容器> --format '{{range .Mounts}}{{.Source}} => {{.Destination}}{{"\n"}}{{end}}'`；
5. 看 Nginx `/ws` 是否带 Upgrade 头、`proxy_read_timeout` 是否足够；
6. 看 MySQL：Coop 的 `leaderboard` / `match` 返回 503 多数是 MySQL 未起或表缺失（手工执行 `02_game.sql`）。

### 8.4 监控建议

- `/doctor` 暴露的 `coop` 指标（连接、房间、hosts/clients、frames、drops、kicks）接监控；
- Redis `game:metrics:*` 做分钟级看板；DDZ 建议补同口径指标（房间数、tick 延迟、锁失败次数、推送失败数、托管房间数）；
- 关注 Redis 单点：房间事实源全在 Redis，挂掉后斗地主全站不可玩、Coop 跨 worker 失联；compose 加 `restart: always` + 监控告警；
- 日志分级：对局路径只打关键状态变化，避免 demo/调试定时器刷屏（`demo.boom` 已注释）。

---

## 9. 踩坑速查表

| # | 现象 | 根因 | 处理 |
|---|---|---|---|
| 1 | 改了 PHP/config 但线上没变 | AOT 二进制不重编不生效 | `docker compose up -d --build app`；只改前端才只需拷 `public` |
| 2 | 本地 `php -S` 好，AOT 编译报依赖缺失 | 忘了跑 Wire 生成器 | 跑 `php tools/wire/generate.php`，`--check` 进门禁 |
| 3 | 配置 `return [...]` 编译不过 | bin 模式全局作用域只允许声明 | 改为 `final class` + 常量；新键登记 Registry |
| 4 | 多 worker 随机报连接错误 | fork 前建了 Redis/MySQL 连接，被多进程共享 | 连接池/handler 全部放 `onWorkerStart` 之后 |
| 5 | 多 worker 下同房玩家收不到彼此广播 | Swoole 按 fd 分发连接，本地 `sendToGroup` 只覆盖本 worker | 本地 group + `WsRelay` 经 Redis 中继，两条都要 |
| 6 | 调大 `max_request` 后长连接偶发掉线 | worker 到量重启踢掉 WS 连接 | 长连接场景 `TYPEPHP_SERVER_MAX_REQUEST=0` |
| 7 | 定时任务执行 N 次 | 定时器留在每个 worker | 业务定时器放 worker 0；多实例时锁内复查 |
| 8 | Redis 重启后房间/在线状态异常 | pub/sub 至多一次、presence/节点键有 TTL | 快照全量覆盖、事件带 `seq`、关键帧重发；TTL 续期与降级日志 |
| 9 | 刷新页面后房间没了 | 断线立刻被当离线回收 | `OFFLINE_REAP_GRACE=60s` 宽限期；活跃房 `touch` 续期 |
| 10 | 大厅列表堆满“在线牌局”死房 | 关标签页后半开连接/uid 残留 | 只显示有人的房；`IDLE_ROOM_SECONDS` 回收；`touchedAt` 兜底房龄 |
| 11 | 定完地主牌自己飞出去 | 阶段切换没重算 `deadline`，旧叫分时间戳触发托管 | 抽出 `thinkSeconds()`，所有换阶段/换手路径统一重算 |
| 12 | 叫分/出牌小概率卡死无 ack | 可空返回流进 `: array` 闭包抛异常 | 补 `?? ['data'=>...]`；AOT 下返回类型必须严格满足 |
| 13 | 同一人并发建两个房/重复入座 | 锁外检查被协程让出 CPU 穿透 | uid 锁 + 房间锁固定顺序 + 锁内复查 |
| 14 | 同浏览器三个标签页不能三人开局 | uid 存在 `localStorage`，三标签共用一人 | uid 改 `sessionStorage`（每标签页一个，刷新保留） |
| 15 | 解锁把别人的锁删了 | 锁过期后被重新获取，旧持有者盲删 | token 存值 + Lua 比对后 DEL；锁 TTL 覆盖临界区 P99 |
| 16 | 改前端后页面还是旧版 | 首页 HTML 被缓存，`?v=` 永远不更新 | `/` 加 `no-store`，静态加 ETag+must-revalidate；先查挂载路径 |
| 17 | WebSocket 连上马上断/404 | Nginx 没转发 Upgrade 或路径不对 | `/ws` 配 `proxy_http_version 1.1` + Upgrade/Connection + 长 read timeout |
| 18 | 大帧把 worker 拖垮/内存涨 | 只依赖 Swoole `package_max_length`（8MB） | 业务层先判长度再 decode（Coop 2048B），限频令牌桶 |
| 19 | 结算写库拖慢对局 | 在广播路径同步写 MySQL | 短协程 `go()` + 重试 + 幂等唯一键；失败只记日志 |
| 20 | 日志被 `demo.boom` 刷屏 | 示例定时器故意抛异常 | 注释掉示例任务，只保留业务定时器 |
| 21 | 本地双开浏览器身份撞车 | 匿名 uid 存 `sessionStorage`，普通双开可能共享 | 用无痕窗口/另一浏览器/不同机器验收 |
| 22 | 房主切后台全队卡顿 | 浏览器给后台页降频，房主是权威端 | 前端 `visibilitychange` 提示；操作时别切后台；后续可考虑专用服务器/房主迁移 |

---

## 10. 后续演进建议

按优先级排列，均为当前代码未完成项：

1. **多 worker 压测验收**：`TYPEPHP_MASTER_WORKER_NUM=4` 下跑满房压测，确认 `WsRelay` 广播、presence、房间锁在跨 worker 场景全链路通过；在此之前生产保持 worker=1。
2. **补业务限流**：斗地主 `DdzSocketHandler` 目前没有按 uid 命令限流，补 `RateLimiter`（如 10 条/秒 + 超限 40310）；Coop 已有令牌桶，但建/加房的 IP 维度限流（建房 3 次/分钟、加入失败 10 次/分钟冷却）可按需补上。
3. **真实账号体系**：替换当前 demo 票据签发（`POST /api/socket/ticket` 不能按请求体 uid 直接发）；接入 JWT/登录态，uid 从票据会话取。
4. **FPS 房主单点**：要么接受 v1 的“房主掉线即结束”，要么引入房主迁移/专用游戏服务器；竞技化则把模拟搬出浏览器。
5. **协议升级阈值**：当单帧超过 2KB 且房间数/频率上来后，评估把 Coop 透传帧换成二进制编码（信封保留，只换 `encode/decode` 层）。
6. **统一观测**：把 `/doctor` 的 coop/DDZ 指标接入监控看板，按分钟统计帧量、p99、丢帧、踢人、锁失败、房间回收；压测脚本纳入定时回归。
7. **回放与战报**：斗地主 `log` 只留最近 20 条，完整回放需另存事件流；Coop 已有 `game_match`/`game_player_stat`，可补单局详情页与导出。
8. **优雅停机**：常驻协程（定时器、Redis 中继）会等到 `MASTER_MAX_WAIT_TIME` 才退；有长连接/慢请求场景可配合 `runtime/drain.flag` 做更细的排水。

---

## 11. 参考文档与代码索引

**文档**

- `docs/斗地主-联机方案.md`：斗地主协议、状态模型、并发、超时托管、AOT 陷阱与大量线上事故复盘（§9）
- `docs/联机模式-后端对接方案.md`：Saltline Coop 的职责划分、协议、跨 worker、安全、里程碑
- `docs/进程模型选型与改造复盘.md`：master/worker、AOT 成本、实测数据、容器瘦身与踩坑清单
- `docs/多worker业务改造清单.md`：多 worker 前必须补的 presence / 锁 / 复查
- `README-coop.md`：Coop 启动、参数、测试命令、已知限制与排障
- `docs/前端构建与部署.md`：静态部署、缓存策略、挂载确认

**关键代码**

- `typephp/app/WebSocket/WsMux.php`、`RoomProtocol.php`、`GameRoomHandler.php`、`DdzSocketHandler.php`
- `typephp/app/Game/Card.php`、`Rules.php`、`RoomStore.php`、`RoomService.php`、`DdzHandler.php`
- `typephp/app/Service/Coop/CoopRoomRegistry.php`、`RedisCoopRoomStore.php`、`MemoryCoopRoomStore.php`、`MatchRecorder.php`
- `typephp/app/Service/RoomChannel/SwooleRoomChannel.php`
- `typephp/app/Socket/CommandMap.php`、`Presence.php`
- `typephp/app/Server/MasterHttpServer.php`、`MasterWebSocketListener.php`
- `typephp/config/Coop.php`、`Game.php`、`Server.php`、`Route.php`
- 测试：`typephp/tests/*.php`、根目录 `.doubao/ws_*_sim.mjs`、`verify_coop_*.mjs`、`ws_coop_load.mjs`、`ads_toggle_probe.mjs`