# 多 worker 业务改造清单

> 对象：`ddz-typephp`（TypePHP AOT + `Swoole\Http\Server` master/worker + WS 并入 serve）
> 决策日期：2026-12-11
> 当前形态：**单 worker**（`TYPEPHP_MASTER_WORKER_NUM=1`），测试阶段不扩
> 关联文档：`Swoole多核与进程模型.md`（框架与压测视角）、`斗地主-联机方案.md`（协议与状态机）

## 一、当前决策

测试阶段维持 1 个 worker，理由：

1. 项目目标是观测 socket 延迟。1 worker 时 `ping` 在同一进程内回 `pong`，RTT 就是纯网络往返，没有 relay、没有跨进程转发，观测口径最干净。
2. 连接规模只有个位数到几十，单 worker 的 `max_conn` 与协程数远远够用。
3. 斗地主的单房间逻辑被 Redis 短锁串行化，加 worker 提升的是"多房间并行"，**不会让单房间延迟变快**。

恢复方式（随时可切，不改代码）：

```powershell
$env:TYPEPHP_MASTER_WORKER_NUM='4'
docker compose up -d app
```

但**直接切过去会踩下面 P0 的三条**，所以先读第四、五节。

## 二、框架层已经就绪（不用改）

| 能力 | 实现位置 | 说明 |
| --- | --- | --- |
| 每 worker 独立连接表 | `MasterHttpServer::bootWorker()` → `new ConnectionRegistry()` + `RegistryHolder::set()` | fork 后重建，不跨进程共享 |
| 跨 worker 推送 | `Relay\WsRelay`，origin = `gethostname():pid` | 本地直投 + publish `ws:relay`，其它 worker 跳过同 origin 后投本地连接 |
| 中继订阅 | `MasterHttpServer::bootRelays()`，每 worker 一个协程 | `websocket_relay_enabled` 默认 true，别关 |
| 业务定时器去重 | `MasterHttpServer::startTimers()` 的 `if ($workerId === 0)` | `ddz.sweep`、`master.status` 只在 worker0 跑 |
| WS 心跳 | 同上，`ws.heartbeat` 每 worker 一份 | 只管自己的连接 |
| 一次性票据 | `Socket\Auth\Ticket::consume()`（Redis DEL 原子消费） | 取票落在 A worker、建连落在 B worker 也正确 |
| worker 回收 | `TYPEPHP_SKELETON_SERVER_MAX_REQUEST` 默认 0 | **长连接场景必须保持 0**，否则 worker 到量重启会踢掉该 worker 上所有 WS |

## 三、单 worker 下也可能触发的问题

### 3.1 `join()` 的 locate 检查在锁外

`RoomService::join()` 先 `RoomStore::locate($uid)` 判断是否已在房间里，这一步在 `lock()` 之前。`locate()` 是一次 Redis 调用，Swoole 协程会在此让出 CPU，所以**同一 worker 内两个并发 join 也可能都通过检查**（典型场景：同一玩家开两个标签页，或者前端重复提交）。

结果是一个 uid 占据两个座位，且第二次落座会覆盖 `ddz:uid:{uid}` 的 locate。

概率低（前端 `enter()` 是顺序 await 的），测试阶段可接受；修复只需 3 行，见 4.3。

## 四、P0：扩 worker 前必须补

### 4.1 presence 现在没人写，`isOnline()` 跨 worker 恒为 false

**现状**：`DdzSocketHandler::login()` 只做 `$registry->bindUid()`（本 worker），`onClose()` 是空实现。而 `PushClient::online()` 读的是 `socket:presence:{uid}` 这个 SET，并逐个校验 `socket:node:{node}` 是否存在——这套键以前由 gateway 的 `PresenceStore` 维护，gateway 停用后彻底断写。

**影响**：

- `RoomService::isOnline()` 第一步查本 worker registry 命中就返回 true，所以**单 worker 下看不出问题**；
- 多 worker 下，玩家连在 A、命令在 B 处理时，`isOnline()` 恒 false；
- 直接后果是 `lobby()` 里"全场离线就跳过"的过滤会把**所有房间都隐藏**，`publicRoom()` 的 `seats[].online` 也全错。

**改法**（`app/WebSocket/DdzSocketHandler.php`）：

```php
use TypePhpSkeleton\Redis\Redis;
use TypePhpSkeleton\Socket\Protocol\SocketKeys;

private static function nodeId(): string
{
    return gethostname() . ':' . getmypid();
}

/** login 成功后调用 */
private static function markOnline(string $uid): void
{
    $node = self::nodeId();
    $ttl = 60; // 心跳周期的一半以内都要续得到
    Redis::sAdd(SocketKeys::presence($uid), [$node]);
    Redis::expire(SocketKeys::presence($uid), $ttl);
    Redis::set(SocketKeys::node($node), '1', $ttl);
}

public function onClose(ConnectionInterface $connection): void
{
    $registry = RegistryHolder::get();
    $uid = $registry?->uidOf($connection->id()) ?? '';
    if ($uid === '') {
        return;
    }
    // 本地还有同一 uid 的其它连接（多标签）就不摘
    if ($registry->idsOfUid($uid) !== []) {
        return;
    }
    Redis::sRem(SocketKeys::presence($uid), [self::nodeId()]);
}
```

配套两件事：

1. 在 `ws.heartbeat` 定时器里续期 `socket:node:{node}` 的 TTL（每 worker 各自续自己的）；
2. 实施时确认 `onClose` 触发时 `ConnectionRegistry` 是否已经摘除该连接——若已摘除，`idsOfUid()` 为空即代表"没有别的连接"，逻辑成立；若尚未摘除，会把自己误判成"还有连接"导致 presence 残留，此时改成先摘再判，或依赖 TTL 兜底。

### 4.2 短锁没有 owner token，跨 worker 会误删别人的锁

**现状**：`RoomStore::lock()` 是 `SET key 1 NX EX 3`，`unlock()` 直接 `DEL key`。

**故障链**：A 抢到锁，临界区因 Redis 抖动或 `beginRound()`（三次写手牌 + 多次 publish）超过 3 秒 → 锁过期 → B 抢到 → A 收尾 `DEL` 把 B 的锁删了 → C 也能进。同一房间两个协程并发读改写，`version` 自增和发牌结果可能错乱。

**改法**（`app/Game/RoomStore.php`，调用点零改动）：

```php
/** @var array<string,string> 本进程持有的锁 token */
private static array $tokens = [];

public static function lock(string $code): bool
{
    $token = getmypid() . ':' . bin2hex(random_bytes(4));
    try {
        $ok = Redis::command('set', [self::P_LOCK . $code, $token, 'NX', 'EX', '5']);
    } catch (\Throwable) {
        return false;
    }
    if ($ok === true || $ok === 'OK' || $ok === 1) {
        self::$tokens[$code] = $token;

        return true;
    }

    return false;
}

public static function unlock(string $code): void
{
    $token = self::$tokens[$code] ?? null;
    unset(self::$tokens[$code]);
    if ($token === null) {
        return; // 没拿到锁就别删
    }
    try {
        Redis::command('eval', [
            'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
            '1', self::P_LOCK . $code, $token,
        ]);
    } catch (\Throwable) {
        // 最坏情况：锁等 5s 自然过期，不影响正确性
    }
}
```

要点：

- TTL 从 3s 提到 5s，覆盖"Redis 抖动 + 临界区"的常见上限；
- `unlock()` 不再盲删，锁已过期或被别人拿到时不会误伤；
- `Redis::command()` 是裸 RESP，`eval` 的参数必须拍平（`numkeys`、`KEYS`、`ARGV` 依次平铺），实施前先用 `redis-cli eval` 验证脚本本身。

### 4.3 `join()` 锁内复查 locate

在 `RoomService::join()` 的 `try` 块里，`loadRoom` 之后、`freeSeat` 之前补一次：

```php
// 锁内复查：并发 join 时另一个协程可能已经把这个 uid 落座了
$dup = RoomStore::locate($uid);
if ($dup !== null) {
    return self::reenter($uid, $dup); // finally 会先解锁
}
```

`reenter()` 只读 `loadRoom` + `publicRoom()`，不自己加锁，所以在锁内调用不会死锁。这条同时修掉第三节的单 worker 竞态。

## 五、P1：扩了要知道的代价

1. **relay 是广播式**：一条 `RegistryHolder::sendToUid()` 会 publish 给所有 worker，N 个 worker 就有 N 份订阅各自查本地 registry。不会重复投递（origin 去重 + 只命中本地连接），但 Redis 消息量随 worker 数线性涨。3 人房每次动作 3 次 publish，4–8 worker 撑得住；房间上百再考虑按 presence 记录的节点定向 publish。
2. **连接池总量放大**：每 worker 一份 Redis/MySQL 池，总连接 = `worker_num × pool_size`。4 worker、每池 8 条约 32 连接，对着 Redis `maxclients`、MySQL `max_connections` 核一下即可。
3. **`max_request` 必须保持 0**：`TYPEPHP_SKELETON_SERVER_MAX_REQUEST` 一旦设成正数，worker 到量重启会把该 worker 上的 WS 全踢掉，玩家表现为随机掉线。
4. **本地视角的计数不能当业务判断**：`sendToUid()` 返回的 `local` 只是本 worker 命中数，别用它判断"玩家在不在线"。

## 六、实施步骤

1. 补 4.1（presence 写入 + 心跳续期），先把 `isOnline()` 打通；用单 worker 跑一次冒烟，确认 `seats[].online` 正常为 true。
2. 补 4.2（锁 token + TTL 5s），跑冒烟，确认没有新的 `40328 E_STALE`。
3. 补 4.3（锁内复查 locate），跑冒烟；顺手做一次同 uid 双连接并发 join 的负向验证。
4. 切 4 worker：`TYPEPHP_MASTER_WORKER_NUM=4 docker compose up -d app`，重建镜像不需要（只改 env 时秒级生效）。
5. 按第七节验证。

## 七、验证方案

**进程与中继**

```powershell
docker compose logs app | Select-String 'worker started'
# 期望 4 条，id=0..3，pid 各不相同
docker compose logs app | Select-String 'ws relay on'
# 期望 4 条，origin=<host>:<4 个不同 pid>
```

**跨 worker 覆盖**

冒烟脚本里把 `auth.login` 回包的 `pid` 打出来，确认三个 bot 落在不同 worker；`ddz.game.start` 三家都收到，就说明 relay 通。

```powershell
node .doubao\smoke_ddz.mjs
```

**并发压测**

同时开 3–5 局（15 个 bot），跑完检查：

- 没有 `40328` 刷屏（有零星是短锁争用，属正常，但要确认重试后成功）；
- 每局发牌都是 17/17/17，地主 20 张；
- 每局结算零和，`rows.delta` 合计为 0。

**Redis 观测**

```powershell
docker exec ddz-typephp-redis-1 redis-cli --stat
# pubsub 消息量应随 worker 数线性增长，而不是爆炸式增长
docker exec ddz-typephp-redis-1 redis-cli smembers socket:presence:<uid>
# 应只包含当前持有该玩家连接的 worker pid
```

## 八、什么时候值得扩

满足任意一条再动手：

- 同时在线房间数把单 worker 的 CPU 打满（`docker stats` 长时间贴近 1 核）；
- 需要滚动发布而不断开在线玩家；
- 要模拟真实多副本部署形态做压测；
- 连接数接近单进程 `max_conn`。

只是"想让延迟更低"不是理由：单房间已被 Redis 锁串行化，多 worker 对单局 RTT 没有帮助，反而多了 relay 的一次 publish。

## 九、速查表

| 项 | 值 |
| --- | --- |
| worker 数 | `TYPEPHP_MASTER_WORKER_NUM`，默认 1；`auto` = min(核数, `TYPEPHP_SERVER_WORKERS_MAX`) |
| worker 上限 | `TYPEPHP_SERVER_WORKERS_MAX`，compose 默认 8 |
| worker 回收 | `TYPEPHP_SKELETON_SERVER_MAX_REQUEST`，默认 0（关），长连接必须保持 0 |
| 中继频道 | `server.websocket_relay_channel`，默认 `ws:relay` |
| 中继开关 | `server.websocket_relay_enabled`，默认 true |
| presence 键 | `socket:presence:{uid}`（SET，成员为节点 id） |
| 节点存活键 | `socket:node:{node}`（TTL 续期） |
| 节点 id 口径 | `gethostname() . ':' . getmypid()` |
| 房间锁 | `ddz:lock:{code}`，`SET NX EX`，当前 3s 无 token |
| 业务定时器 | 仅 worker0：`ddz.sweep`（1s）、`master.status`（5s） |

---

维护说明：改造完成并验证通过后，把本文档第四节的结论合并进 `斗地主-联机方案.md` 的部署章节，本文档标记为"已实施"。
