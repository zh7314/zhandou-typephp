# Saltline 合作联机（Coop）启动与运维手册

> 后端：`typephp/`（TypePHP + Swoole，AOT 二进制）
> 前端：`../saltline-fable-5.2/`（原版单机 `index.html` 一字节不动，`coop/` 下是联机构建脚本与 `net.js`）
> 任务分解：`../docs/saltline-联机-开发任务分解.md`

## 1. 一键启动

在 `typephp/` 目录：

```bash
# 首次或改了 PHP 源码后：重建 AOT 镜像并启动 app（连带拉起 mysql80 / redis）
docker compose build app && docker compose up -d app

# 只改了前端静态文件（net.js / coop/index.html）：不需要重建镜像
cd ../saltline-fable-5.2 && node coop/build.js --deploy

# 依赖单独启停
docker compose up -d mysql80 redis
```

启动后：

| 地址 | 说明 |
| --- | --- |
| `http://127.0.0.1:9501/game/index.html` | Saltline 合作联机入口（静态文件由 `public/game/` 只读挂载直出） |
| `ws://127.0.0.1:9501/ws` | 游戏房间 WebSocket（与 HTTP 同端口，`server.websocket_path=/ws`） |
| `GET /api/coop/rooms?uid=` | 房间列表（含 `mine` 进行中房间，供大厅「继续」） |
| `GET /api/coop/leaderboard?limit=20` | 合作模式排行榜（胜场 / 得分） |
| `GET /api/coop/match/{id}` | 单场战绩（party / 队员 uid / 击杀救援） |
| `GET /doctor` | 运行时环境，含 `coop` 段（房间数、连接数、回收统计等） |
| `http://127.0.0.1:9501/` | 斗地主页面（`public/index.html`，Coop 部署**不覆盖**它） |

> 注意：`public/` 是 `:ro` 挂载，改前端只需重新 `--deploy` 拷 `index.html` + `net.js`，F5 即拿到新包（HTML 走 `no-store`，静态资源带 `ETag` + `must-revalidate`，不依赖重建镜像）。

## 2. 前端页面参数

`/game/index.html` 支持：

- `?room=ABCD`：自动加入指定房间（真正断线重连时才会自动回房；正常进入先显示大厅列表）
- `?name=昵称`：玩家名（默认随机）
- `?ws=ws://host:port/ws`：覆盖 WebSocket 地址（跨机/反代调试）
- `?api=http://host:port`：覆盖 HTTP API 地址（大厅列表用）
- `?q=low|medium|high`：画质；未指定时联机默认 `medium`

身份：匿名 `uid` 存 `sessionStorage['saltline:uid']`（每标签页一份，同浏览器多窗口=多玩家），不依赖账号 JWT。

## 3. 房间玩法与规则（v1 默认）

- 房间码 4 位（去掉了 0/O/1/I），人数 2–4 人；`sessionStorage` 里同 uid 刷新/断线可原座位重连。
- 房主负责开局与权威状态（`role=host`，pid=`p1`）；其他人为 `client`。
- 流程：进大厅 → 创建/加入 → 客户端点「准备」→ 房主在「≥2 人且全部在线非房主已准备」时自动发送 `start`。
- 任务：全员共享 3 个继电器进度（主机聚合；客户端靠近继电器按住 F 时上报 `cut_hold`，主机校验距离后累加 `cutSeconds=2.4s` 进度并广播）；全部切完后需**全员进入撤离圈**才算撤离成功。
- 倒地/救援：血量归零 → 倒地 30s（可缓慢爬行、不能开枪）；队友靠近 3.2m 内按住 F 4s 救起并恢复 40 血；30s 未救 → 阵亡；**所有在线成员均倒地/阵亡** → 队伍判负（`outcome=fail`）。
- 结算：`win`（撤离成功）/ `fail`（全队倒地）/ `abort`（中断）。房主广播 `result` 帧后异步落库（失败重试 3 次并写日志，不阻塞对局）。
- 人数平衡（主机应用，2/3/4 人档）：`maxTokens` 3/4/5、`maxAlive` 12/14/16、波次 ×1.4/1.8/2.2；敌池扩到 `poolGulls:16 / poolHounds:14`（`coop/build.js` 锚点补丁，锚点失配直接构建失败）。

## 4. 环境变量

`docker-compose.yml` 的 `x-app-env`（可在 `typephp/.env` 覆盖）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `APP_PORT` | `9501` | 宿主映射端口 |
| `TYPEPHP_MASTER_WORKER_NUM` | `1` | worker 数；Coop v1 压测与验收均在单 worker（1）下进行，见 §7 |
| `TYPEPHP_SERVER_MAX_REQUEST` | `0` | 长连接必须为 0（否则 worker 回收会踢在线玩家） |
| `MYSQL_ROOT_PASSWORD` | `root` | MySQL 8.0 root 密码（`config/Database.php` 里 host 固定 `mysql80`） |
| `TZ` | `UTC`（mysql80/redis 为 `Asia/Shanghai`） | 时区 |

Coop 协议参数集中在 `config/Coop.php`（均为 AOT 常量，改后需重建镜像）：`ENABLED`、`MAX_PLAYERS=4`、`FRAME_MAX_BYTES=2048`、`RATE_PER_SEC=40 / RATE_BURST=80`、`STALE_SECONDS=3 / STALE_KICK_SECONDS=15`、`OFFLINE_REAP_GRACE=60`、`IDLE_ROOM_SECONDS=600`、`ROOM_TTL=7200` 等。

Redis 键：`game:room:{CODE}`、`game:uid:{uid}`、`game:code:{CODE}`（撞码锁）、`game:rooms`（存活集合）、`game:lock:*`（短锁）、`game:metrics:{YmdHi}`（分钟指标）。

## 5. MySQL 初始化

初始化脚本在 `docker/mysql80-init/`，由 mysql80 容器**首次建空卷时**按文件名顺序执行：

- `01_admin.sql`：建库 `typephp_test` + `admin` 表 + 种子数据
- `02_im.sql`：IM 相关表
- `02_game.sql`（P2 新增）：`game_match`（`UNIQUE(room_code, started_at)` 幂等键）与 `game_player_stat`

所有新表统一 `utf8mb4` + `utf8mb4_general_ci`（兼容 MySQL 5.7/8.0）。

> 已有数据卷不会自动重跑 init SQL。已有卷需要手工执行一次 `docker exec -i typephp-mysql80-1 mysql -uroot -proot --default-character-set=utf8mb4 typephp_test < docker/mysql80-init/02_game.sql`，或重建卷（会清数据）。

落库失败不影响对局：`MatchRecorder` 在短协程里做 3 次退避重试，仍失败只写 coop 日志；此时 `GET /api/coop/leaderboard`、`/api/coop/match/{id}` 返回 **503**（`rooms` 仍 200）。

## 6. 测试与验收命令

以下命令均在仓库根目录 `D:\github_code\zhandou-typephp` 下执行（脚本/日志统一放 `.doubao/`）：

```powershell
# 后端单测（本机 PHP 没有 swoole，用内置 mini runner 跑 typephp/tests）
php .doubao\mini_phpunit_runner.php typephp\tests\RoomProtocolTest.php typephp\tests\CoopRoomRegistryTest.php typephp\tests\CoopRoomHandlerTest.php typephp\tests\WsMuxTest.php typephp\tests\MatchRecorderTest.php typephp\vendor\typephp-skeleton-core\config\tests\RegistryCoverageTest.php

# 后端协议联调（纯 Node WS 客户端，需容器在跑）
node .doubao\ws_room_sim.mjs          # P0 基础房间 22 项
node .doubao\ws_coop_p1_sim.mjs       # P1 Redis 房间表/控制帧/限频/stale 28 项
node .doubao\ws_coop_p2_sim.mjs       # P2 战绩落库/HTTP 查询 13 项

# 前端无头 Edge 双页签联调
node .doubao\verify_coop_m0.mjs       # M0 基础同步回归 18 项（约 90s）
node .doubao\verify_coop_m1.mjs       # M1/M2 专项 18 项（自动开局/人数平衡/继电器同步/代理切割/断线重连/倒地救援/全倒判负/结算/大厅）
node .doubao\verify_coop_win.mjs      # 胜利链路 5 项（3 继电器/单人进圈拦截/全员进圈撤离 win/落库/排行榜）

# 压测（4 人 × 15Hz × 120s，p99 RTT < 15ms、丢帧=0 为通过）
node .doubao\ws_coop_load.mjs --clients=4 --hz=15 --seconds=120
```

最近一次结果：单测 44/44；P0 22/22、P1 28/28、P2 13/13；M0 18/18、M1 18/18、WIN 5/5；压测 p99=4.246ms、丢帧 0/6124（日志 `.doubao/load_p3.log`）。

### 手动双人验收

1. 浏览器 A 打开 `http://127.0.0.1:9501/game/index.html?name=Host`，点「创建 / 加入」得到 4 位房间码。
2. 浏览器 B（或无痕窗口/另一台机器）打开 `http://127.0.0.1:9501/game/index.html?room=<房间码>&name=Peer`，点「准备」。
3. 房主端自动开局；两端应看到：右上小队 HUD（继电器 x/3、击杀、每人血量/状态/RTT）、队友全屏标记（名字/距离/血条）。
4. 靠近继电器按住 F：双端进度同步；全部切完需两人都进撤离圈才胜利。
5. 血量归零：自己看到底部倒地倒计时，队友靠近按住 F 显示救援进度，4s 后回 40 血；两人都倒地 → 失败结算弹层（可点「返回大厅」）。
6. 刷新/断网：1s 起指数退避自动重连（最多 5 次），重连后由房主 `resync` 快照 + 任务状态；大厅列表会出现「继续」入口。

## 7. 已知限制与注意事项

- **主机请勿切后台**：主机是权威端（敌人 AI、命中、任务进度都跑在主机浏览器里），页面隐藏会被浏览器降频导致全队卡顿。`visibilitychange` 已有横幅提醒，切回前台后主机自动补发快照与任务状态。
- **单 worker 验收**：`TYPEPHP_MASTER_WORKER_NUM=1` 是 v1 推荐配置（斗地主/Coop 同进程）。多 worker 下房间表在 Redis 共享、广播走 `WsRelay`，但尚未做跨 worker 压测验收。
- **无账号体系**：v1 用匿名 `uid`（`sessionStorage` 生成），同一浏览器普通双开共享 `sessionStorage` 会撞身份，请用无痕/另一浏览器/不同机器。
- **观战/自由视角**（F-M2-4）按文档默认不在 v1 范围。
- **外网反代**：Nginx 需对 `/ws` 开启 `proxy_http_version 1.1` + `Upgrade/Connection` 头，并对 `/api/coop/` 正常反代；静态 `/game/` 直出即可。
- 反代/跨机时给页面加 `?ws=wss://域名/ws&api=https://域名`，或由同源默认推导。

## 8. 排障

| 现象 | 排查 |
| --- | --- |
| 大厅列表空/接口 200 但无房间 | `curl http://127.0.0.1:9501/api/coop/rooms`；确认 `redis` 容器 healthy |
| 加入提示房间不存在 | 房间已被回收（全员离线 >60s / 空闲 >600s / 房主离开） |
| `leaderboard` / `match` 返回 503 | MySQL 未启动或表缺失：`docker compose up -d mysql80`，或手工执行 §5 的 `02_game.sql` |
| 页面 404 或拿到旧版本 | 重新 `node coop/build.js --deploy`；确认 `typephp/public/game/index.html` 的 `coop build:` 注释时间戳已更新；F5 强刷 |
| 联机连接失败 | `curl http://127.0.0.1:9501/doctor` 看 `coop` 段；确认 `TYPEPHP_SERVER_MAX_REQUEST=0` |
| 前端补丁构建失败（锚点失配） | 原版 `saltline-fable-5.2/index.html` 被改动过；还原原版或更新 `coop/build.js` 的补丁锚点 |