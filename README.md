# zhandou-typephp

3D 合作 FPS 全栈项目：**Three.js 前端（`saltline/`）+ TypePHP/Swoole AOT 后端（`typephp/`）**。浏览器里直接开局的 3D 港口射击游戏，支持单机对 AI 与 2–4 人联机合作（`/ws` 同端口同源）；同一套 TypePHP 后端还承载斗地主联机服务（`app/Game`，按顶层 `cmd` 字段分流）。

| 目录 | 说明 |
| --- | --- |
| `saltline/` | 前端：`index.html` 原版单机（一字节未改）、`coop/` 联机构建脚本 `build.js` + 联机网络层 `net.js` + 构建产物 `coop/index.html` |
| `typephp/` | 后端：TypePHP Skeleton（Swoole AOT 二进制），含 Saltline Coop 房间/中继/战绩服务、斗地主房间/对局服务与静态资源托管 |
| `typephp/docs/` | `TypePHP-游戏后端实战复盘.md`：FPS + 斗地主两套实时游戏后端的架构、踩坑与调优记录 |
| `docs/` | Saltline 联机方案与开发任务分解 |
| `screenshots/` | README 界面截图（Saltline 标题/设置/游玩/开镜/合作、斗地主开始/大厅/联机/结算） |
| `.doubao/` | 无头浏览器截图与联调脚本（不进部署） |

## 快速开始

**启动后端（含前端页面，9501）**

```powershell
cd typephp
docker compose up -d --build app
# 浏览器打开 http://localhost:9501/  （HTTP / WebSocket 同端口同源，WS 路径 /ws）
```

容器对 `public/` 是 `:ro` 实时挂载：只改 HTML / JS 时把文件覆盖到 `typephp/public/` 后刷新页面即可，无需重建镜像。

**改前端后重新部署（Saltline 联机版）**

```powershell
cd saltline
node coop/build.js
Copy-Item coop\index.html ..\typephp\public\index.html -Force
Copy-Item coop\net.js       ..\typephp\public\net.js       -Force
# 复制完刷新页面即生效
```

> `coop/build.js` 只依赖 Node 内置模块，无 npm 依赖；`--deploy` 仍指向旧的 `public/game/` 目录，当前根路径 `/` 入口按上面两条 `Copy-Item` 覆盖。

**联机试玩**

- 单机：标题页点「开始行动」。
- 合作：房主在标题页左上「盐线行动 · 联机合作」输入昵称点「创建 / 加入」建房，把 4 位房间码发给队友；队友打开 `http://localhost:9501/?room=房间码&name=队员乙` 自动加入并点「准备」；≥2 人且全部在线、非房主已准备后房主自动开局。
- 同一浏览器多开标签页即可本地多人测试（匿名 `uid` 存在 `sessionStorage`，每个标签页一份）。

**斗地主联机后端**

本仓库后端提供斗地主全部联机逻辑（`typephp/app/Game`，WS `/ws` 顶层 `cmd` 协议）与 Redis 状态；斗地主前端在配套项目 `doudizhu-typephp/web_ui`，将前端产物部署到任意静态目录并把 `?api=` / `?ws=` 指向本服务（或把其静态文件放到 `typephp/public/` 下的子目录）即可联调本后端。当前 `typephp/public/` 根目录默认托管 Saltline 页面。

## 界面预览

**标题页**

![标题页](screenshots/saltline-title.png)

**单机游玩**

![单机游玩](screenshots/saltline-gameplay.png)

**右键开镜（点按切换）**

![右键开镜](screenshots/saltline-ads.png)

**联机合作（队友第三人称模型与骨骼动画）**

![联机合作](screenshots/saltline-coop.png)

**设置面板**

![设置面板](screenshots/saltline-settings.png)

**斗地主（配套前端，接入本仓库同一后端）**

![斗地主开始页](screenshots/ddz-start.png)

![斗地主联机大厅](screenshots/ddz-lobby.png)

![斗地主联机对局](screenshots/ddz-online.png)

![斗地主结算页](screenshots/ddz-result.png)

---

## 前端：`saltline`（Three.js 单页 FPS）

浏览器里直接打开的 3D 港口合作射击。原版单机 `saltline/index.html` 一字节不动，联机版由 `saltline/coop/build.js` 在原版上做 5 处锚点补丁并注入 `net.js` 生成，产物为 `coop/index.html` + `net.js`。

- **玩法**：单人/合作空降盐线港，切断 3 个中继器（靠近按住 `E`）后全员进入撤离圈撤离；敌人 `gull` / `hound` 分波刷新，血量归零倒地，队友靠近按住 `F` 4 秒救起（恢复 40 血），30 秒未救阵亡；全员倒地/阵亡判负。
- **操作**：`WASD` 移动 · 鼠标视角 · 左键开火 · 右键开镜（**点按切换**，再点关闭）· `R` 换弹 · `E` 互动/切继电器 · `F` 救援 · 空格跳跃 · `C` 蹲伏 · `Shift` 冲刺 · `Esc` 暂停。
- **特性**：
  - Three.js 3D 港口场景与 PAC-9 第一人称武器/开镜；场景、武器、音效均由浏览器实时生成，无外部资源文件。
  - 全中文界面：标题、设置、操作说明、暂停、阵亡、结算、HUD、无线电提示、联机大厅与房间面板。
  - 合作模式（2–4 人）：大厅房间列表 / 4 位房码建房加入 / 准备 / 房主开局 / 踢人 / 离开；主机权威（15Hz 状态快照、100ms 插值 + 外推），客户端只上报输入；共享继电器进度、全队撤离、倒地救援、结算按人数缩放波次与敌人上限。
  - 队友第三人称精细模型：复用原版第一人称 viewmodel 的枪 + 手套 + 袖管克隆，带骨骼动画（行走、蹲伏、开镜、腾空收腿、落地缓冲、倒地）。
  - 网络体验：断线指数退避重连（1/2/3/4/5s，最多 5 次）+ `resync` 恢复；时钟 5s 校偏与 RTT 显示；事件 `seq` 去重；`visibilitychange` 切后台提醒；长时间无操作（stale）提前告警与移出。
  - 原版单机完整保留，联机逻辑独立在 `net.js`，补丁锚点失配时构建直接失败。
- **开发命令**：

| 命令 | 作用 |
| --- | --- |
| `node coop/build.js` | 原版 `index.html` + 锚点补丁 → `coop/index.html`（注入 `./net.js`） |
| `node coop/build.js --deploy` | 构建后复制到旧目录 `typephp/public/game/`（历史路径，根路径部署请用上面的 `Copy-Item`） |

- **目录**：`index.html`（原版单机，勿改）、`coop/build.js`（构建脚本，含 5 条补丁及用途）、`coop/net.js`（联机网络层 + 中文运行时 + 队友化身/骨骼动画 + 开镜修复）、`coop/index.html`（构建产物）。
- **调试参数**：`?room=ABCD` 自动加入房间、`?name=昵称`、`?ws=ws://host:port/ws` 覆盖 WS 地址、`?api=http://host:port` 覆盖 HTTP 地址、`?q=low|medium|high` 画质（联机默认 `medium`）、`?coop=0` 关闭联机层。`window.__G` / `window.__COOP__` 暴露游戏与联机调试入口；`saltline/coop/net.js` 头注释有协议时序说明。
- **说明**：无 npm 依赖、无打包框架；匿名身份，无账号系统；联机模式依赖后端 Redis 与 `/ws`，单机模式离线可玩。

## 后端：`typephp`（TypePHP + Swoole AOT）

骨架 = **TypePHP（Swoole 官方 PHP AOT 编译器）+ Swoole**，调用习惯对齐 webman：`app/` 写业务、`config/` 写配置、路由表登记 handler；本项目在其上承载 Saltline 合作联机服务（`app/WebSocket/GameRoomHandler`、`app/Controller/CoopController`）与斗地主联机服务（`app/Game`、`app/WebSocket/DdzSocketHandler`），并托管 `public/` 下的游戏页面。

### 框架设计

- **三条硬约束**：bin 模式全局作用域只允许声明（配置全是 `final class` + 常量/静态方法，入口只有 `main.php` 的 `main()`）；恒开严格类型、原生类型直映 C++；运行期不加载代码，类在编译期静态链接。
- **分层**：`app/`（Controller / Service / Middleware / Server / Tcp / WebSocket / Timer / Event / Listener / Wire）→ `vendor/typephp-skeleton-core/`（kernel、http、route、server、database、orm、schema、redis、cache、session、validation、event、rate-limiter、captcha、cors、log、config、contracts 共 18 个组件包）→ contracts + PHP 原生 + ext。依赖单向向下，只有 `kernel` 组合根可依赖全部。
- **请求管道**（`Kernel\App::handle()`，开发期与二进制同一条）：① 静态文件直出 → ② 路由前中间件（CORS 预检在此短路）→ ③ 路由匹配（404 fallback / 405 + Allow）→ ④ 中间件洋葱（全局 → 控制器 → 路由 → 方法）→ ⑤ 参数注入（`{id:\d+}` 按类型转换）→ ⑥ 返回值归一化为 `{"code":0,"data":...}`，异常由 ExceptionHandler 统一错误体。
- **装配**：无运行期容器与反射。`php tools/wire/generate.php` 读 `app/Wire/Providers.php` 与 `config/Route.php` 生成 `app/Generated/Wire.php`（显式 `new`，提交进仓库），`--check` 只校验不写盘。
- **进程模型**：1 master + N worker（`Swoole\Http\Server`，`TYPEPHP_MASTER_WORKER_NUM` 默认 1；长连接场景 `TYPEPHP_SERVER_MAX_REQUEST` 保持 0）；同一端口 9501 按路径分流 `/` HTTP（Saltline 页面）、`/ws` WebSocket、`/events` SSE；TCP 另开 9502；SIGTERM 优雅停机；Redis 负责跨副本中继（`sse:relay` / `ws:relay`）与缓存/session，连不上自动降级为只投本副本。
- **单路径多协议复用**：`app/WebSocket/WsMux` 按首帧顶层字段分流：带 `t` → Saltline Coop `GameRoomHandler`；带 `cmd` → 斗地主 `DdzSocketHandler`；其它 → `EchoHandler`。两套游戏共用一条 `/ws` 连接入口与鉴权/限流设施。
- **配置**：`Config\Xxx::CONST` 为默认值，`TYPEPHP_SKELETON_` + 键路径可覆盖，统一经 `Config\Repository::get()` 读取，未登记键会打 warning。联机参数集中在 `config/Coop.php`。
- **扩展点**：新增接口改 `Config\Route::routes()`；新增中间件实现 `Contracts\MiddlewareInterface` 并注册进 `Config\Middleware` 的 preRouting / global / controllers / methods 四层；控制器新依赖写进 `App\Wire\Providers` 后重跑 Wire 生成器；通用能力下沉为组件包。
- **刻意不做**：运行期容器/反射、配置文件 `return [...]`、多副本 `SO_REUSEPORT`、依赖 `eval`/动态 include 的第三方库。

### 两个游戏模块

**Saltline 合作联机（`GameRoomHandler` / `CoopController`）**

- 房间码 4 位（去除 `0/O/1/I`），2–4 人；房主为权威方，客户端上报输入与事件（`cut_hold` 等），主机校验距离并聚合继电器/波次/撤离/评分，15Hz 广播快照与事件。
- 玩法流程：进大厅 → 创建/加入 → 客户端准备 → 房主开局 → 共享 3 个继电器（`cutSeconds=2.4s`）→ 全员进撤离圈 → 结算 `win / fail / abort`；血量归零倒地 30s，3.2m 内按住救援 4s 恢复 40 血，全员倒地判负。
- 人数平衡（主机应用 2/3/4 人档）：`maxTokens` 3/4/5、`maxAlive` 12/14/16、波次 ×1.4/1.8/2.2；敌池 `poolGulls:16 / poolHounds:14`（由 `coop/build.js` 补丁提供）。
- 稳定性：`config/Coop.php` 统一限流（`RATE_PER_SEC=40 / RATE_BURST=80`）、帧长 `FRAME_MAX_BYTES=2048`、stale 3s 告警 / 15s 移出、离线宽限 60s、闲置房间 600s 回收、房间 TTL 7200s；断线重连 `resync`；定时器扫描回收。
- 结算落库：主机广播 `result` 后由 `MatchRecorder` 在短协程异步落 MySQL（3 次退避重试，失败只记日志，不阻塞对局）。

**斗地主联机（`app/Game` / `DdzSocketHandler`）**

- `Rules` 纯规则引擎（单/对/三带、顺子、连对、飞机、四带二、炸弹、王炸等牌型与合法走法枚举），`RoomService` 状态机与回合/倒计时，`RoomStore` 房间态与锁，`DdzHandler` 命令分发。
- 服务端权威 + 信息隐藏：手牌只下发本人，其他玩家只看到剩余张数与出牌；全部对局状态存 Redis（无 MySQL 依赖），`RoomStore` 锁 + 顺序校验保证并发一致。
- 建房/房码加入/准备/叫地主/出牌/过牌/提示/结算；超时托管、断线重连 `ddz.sync` 恢复牌局、房间回收；协议走 `/ws` 的 `cmd` 顶层字段，不走 Coop 的 `t` 字段。
- 配套前端及更完整的协议说明见另一仓库 `doudizhu-typephp`（`web_ui/` + `ddz-typephp/README.md`）。

### 编译与运行

两条编译管线互不共用产物：

| 命令 | 编译位置 | 产物去向 |
| --- | --- | --- |
| `docker compose up -d --build app` | 镜像 builder 阶段 | 只进镜像 `/app/typephp-app`，宿主看不到 |
| `docker compose --profile aot run --rm dist` | 一次性容器 `compile.sh` | 宿主 `dist/typephp-app-<YYYYmmdd-HHMMSS>` |

```powershell
cd typephp
docker compose --profile aot run --rm dist     # 1. 编译源码 → dist/typephp-app-<时间戳>（可选）
docker compose up -d --build app               # 2. 构建镜像 + 起容器（默认 9501）
curl.exe -s http://localhost:9501/doctor       # 3. 验证
```

改了 PHP 源码 / `config/` 必须 `docker compose up -d --build app` 重建 AOT 镜像；只改 `public/` 静态文件只需复制后刷新。

### 接口一览

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/` | `IndexController::home()` 返回 `public/index.html`（Saltline 联机版页面） |
| GET | `/doctor` | 运行时自检：PHP 版本 / SAPI / 扩展 / worker 状态 / Coop 段（房间数、连接数、回收统计） |
| GET | `/api/test/random` | 纯计算链路（路由 → 控制器 → JSON） |
| GET | `/api/test/static` | 静态文件链路：`public/test/demo.html` |
| POST | `/api/socket/ticket` | 签发一次性 WS 连接票据（demo 鉴权，按 uid） |
| GET | `/api/coop/rooms?uid=` | 合作房间列表（含 `mine` 进行中房间，供大厅「继续」） |
| GET | `/api/coop/match/{id:\d+}` | 单场合作战绩（party / 队员 uid / 击杀救援，需 MySQL） |
| GET | `/api/coop/leaderboard?limit=20` | 合作模式排行榜（胜场 / 得分，需 MySQL；无库时返回 503，`rooms` 仍 200） |
| WS | `/ws` | Saltline Coop（`t` 字段）/ 斗地主（`cmd` 字段）/ Echo 共用入口，与 HTTP 共用 9501 |
| GET | `/events` | SSE 长连接（15s 心跳） |
| TCP | `9502` | `line` 分帧 Echo：`ping`→`pong`、`quit` 关闭、其它回 `echo:<帧>`，单帧上限 64KB（compose 未映射） |

统一响应：成功 `{"code":0,"data":{...}}`，失败 `{"code":<http状态码>,"message":"..."}`；404/405、OPTIONS 204 + CORS 头（路由前中间件）。

### 依赖服务

`app` 通过 `depends_on` 只等待 `redis` 健康，`docker compose up -d --build app` 默认只拉起 `app` + `redis`：

| 服务 | 镜像 | 宿主端口 | 容器内地址 | 用途 |
| --- | --- | --- | --- | --- |
| `redis` | `redis:7-alpine` | 6379 | `redis:6379` | Coop 房间/中继、斗地主对局状态、SSE/WS 跨副本中继、缓存、session |

服务名不能改（`config/Redis.php` 默认 host 写死 `redis`）。Redis 不可用时框架层自动降级为「只投本副本」，但 Coop 房间与斗地主对局状态依赖 Redis，联机必须启用。

`mysql80`（MySQL 8.0）在 `docker-compose.yml` 中已有服务定义，但默认不随 `app` 启动；只有需要合作模式战绩/排行榜（`/api/coop/match/*`、`/api/coop/leaderboard`）时才单独启用：

```powershell
docker compose up -d mysql80 redis app
```

首次建空卷时会自动执行 `docker/mysql80-init/` 下 `01_admin.sql`、`02_game.sql`、`02_im.sql`（MySQL 初始化 SQL 只在数据目录为空时执行一次；已有旧卷需手工补执行迁移，或 `docker compose down` 后删卷 `typephp-mysql80` 重建，会丢库内数据）。数据库统一 `utf8mb4` + `utf8mb4_general_ci`（兼容 MySQL 5.7/8.0）。

## 相关文档

- `typephp/docs/TypePHP-游戏后端实战复盘.md`：从 0 到 1 用 TypePHP 同时承接 FPS 合作联机与斗地主后端的完整复盘（架构、WS 多协议复用、Redis 键、锁与状态机、压测与踩坑）。
- `typephp/README.md`：TypePHP Skeleton 框架说明（路由、中间件、Wire、配置、进程模型、编译）。
- `docs/saltline-coop-multiplayer-plan.md`：Saltline 合作联机方案与 M1/M2 任务分解。
- `doudizhu-typephp`：斗地主前端 `web_ui/` 与 `ddz-typephp/README.md`。