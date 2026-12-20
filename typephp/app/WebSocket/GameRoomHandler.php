<?php

declare(strict_types=1);

namespace App\WebSocket;

use App\Service\Coop\CoopRoomRegistry;
use App\Service\Coop\DbMatchSink;
use App\Service\Coop\MatchRecorder;
use App\Service\Coop\RedisCoopRoomStore;
use App\Service\RoomChannel\RoomChannelInterface;
use Config\Coop;
use TypePhpSkeleton\Contracts\ConnectionInterface;
use TypePhpSkeleton\Contracts\LoggerInterface;
use TypePhpSkeleton\Contracts\WebSocketHandlerInterface;
use TypePhpSkeleton\Log\LoggerFactory;
use TypePhpSkeleton\Redis\Redis;
use TypePhpSkeleton\Socket\Auth\Ticket;

/**
 * Saltline 合作联机 handler（P1：Redis 房间表 + 控制帧 + 限频踢人 + stale + 宽限回收）。
 *
 * 权威划分：服务端只做信封校验、房间状态机（join/ready/start/kick/result/leave）、限长限频，
 * 透传帧（state/snapshot/shot/event/hello/frame…）加 from/at 后广播，不解析 `d` 的语义。
 *
 * 状态与性能：
 * - 房间事实源在 Redis（`CoopRoomRegistry`），跨 worker / 多副本一致；
 * - 每个 worker 只缓存「本 worker 连接 → 成员」的轻量映射（热路径校验 host / 限流不碰 Redis）；
 * - 透传帧零 Redis 读取，直接走 `RoomChannelInterface`（本 worker 分组直投 + Redis 中继）。
 *
 * 多 worker 下的成员变更（join/leave/kick/start/result/回收）全部通过房间广播 `roster`/`host_lost`/`kicked`
 * 通知到所有 worker 上的客户端；客户端收到后自行断连/回大厅，对应 worker 的 onClose 再做本地清理。
 */
final class GameRoomHandler implements WebSocketHandlerInterface
{
    /**
     * connId => 本 worker 上的成员状态（含连接引用，便于踢人/超时主动 close）。
     *
     * @var array<string, array{conn:ConnectionInterface, room:string, pid:string, sid:string, uid:string, name:string, host:string, joinedAt:float, lastFrameAt:float, lastTouchAt:float, tokens:float, bucketAt:float, overSince:float, staleFlagged:bool}>
     */
    private array $members = [];

    private CoopRoomRegistry $registry;

    private ?Ticket $ticket = null;

    private ?LoggerInterface $logger = null;

    /** 本轮待写入指标的增量（每秒 flush 一次到 game:metrics:{YmdHi}:*） */
    private int $dirtyFrames = 0;

    private int $dirtyDropped = 0;

    private int $dirtyJoins = 0;

    private int $dirtyKicks = 0;

    /** 进程级累计计数（/doctor 观测用，不随 flush 清零） */
    private int $totalFrames = 0;

    private int $totalDropped = 0;

    private int $totalJoins = 0;

    private int $totalKicks = 0;

    private MatchRecorder $recorder;

    public function __construct(private readonly RoomChannelInterface $channel, ?CoopRoomRegistry $registry = null, ?MatchRecorder $recorder = null)
    {
        $this->registry = $registry ?? new CoopRoomRegistry(new RedisCoopRoomStore());
        $this->recorder = $recorder ?? new MatchRecorder(new DbMatchSink());
    }

    public function registry(): CoopRoomRegistry
    {
        return $this->registry;
    }

    public function onOpen(ConnectionInterface $connection): void
    {
        // 建连不自动入房：客户端先发 join（带 room 加入 / 不带 room 建房）
    }

    public function onMessage(ConnectionInterface $connection, string $data): void
    {
        if (!Coop::ENABLED) {
            $this->sendError($connection, RoomProtocol::ERR_DISABLED, 'coop disabled');

            return;
        }
        if (strlen($data) > Coop::FRAME_MAX_BYTES) {
            $this->countDropped();
            $this->sendError($connection, RoomProtocol::ERR_FRAME_TOO_LARGE, 'frame exceeds ' . Coop::FRAME_MAX_BYTES . ' bytes');

            return;
        }

        $frame = RoomProtocol::decode($data);
        if ($frame === null) {
            $this->sendError($connection, RoomProtocol::ERR_BAD_REQUEST, 'invalid envelope: t required');

            return;
        }

        $type = RoomProtocol::type($frame);
        if ($type === 'join') {
            $this->handleJoin($connection, $frame);

            return;
        }
        $connId = $connection->id();
        if ($type === 'ping') {
            if (isset($this->members[$connId])) {
                $this->markAlive($connId);
            }
            $this->handlePing($connection, $frame);

            return;
        }

        $member = $this->members[$connId] ?? null;
        if ($member === null) {
            $this->sendError($connection, RoomProtocol::ERR_NOT_JOINED, 'join a room first');

            return;
        }
        if ($type === 'leave') {
            $this->leaveRoom($connId, true, 'leave');

            return;
        }

        // P1 限频：令牌桶 40/s 桶 80；超限静默丢帧，连续超频 RATE_OVER_KICK_SECONDS 秒踢人
        $now = microtime(true);
        if (!$this->consumeToken($connId, $now)) {
            $this->countDropped();
            if ($this->members[$connId]['overSince'] <= 0.0) {
                $this->members[$connId]['overSince'] = $now;
            } elseif ($now - $this->members[$connId]['overSince'] >= Coop::RATE_OVER_KICK_SECONDS) {
                $this->kickLocal($connId, 'rate_limited');
            }

            return;
        }
        $this->members[$connId]['overSince'] = 0.0;
        $this->markAlive($connId);

        if (RoomProtocol::isControl($type)) {
            $this->handleControl($connection, $type, $frame, $this->members[$connId]);

            return;
        }
        if (RoomProtocol::isHostOnly($type) && $member['pid'] !== $member['host']) {
            $this->sendError($connection, RoomProtocol::ERR_FORBIDDEN, 'host only frame: ' . $type);

            return;
        }

        $frame['from'] = $member['pid'];
        $frame['at'] = RoomProtocol::nowMs();
        $this->channel->sendToRoom($member['room'], RoomProtocol::encode($frame));
        $this->countRelayed();
    }

    public function onClose(ConnectionInterface $connection): void
    {
        $this->leaveRoom($connection->id(), false, 'close');
    }

    /**
     * 每秒一次的本地巡检（每个 worker 都跑）：stale 检测 + 活跃房间续期 + 指标落盘。
     *
     * $now 可注入便于单测拨表。
     */
    public function tick(float $now = 0.0): void
    {
        $now = $now > 0.0 ? $now : microtime(true);
        $staleSec = (float) Coop::STALE_SECONDS;
        $kickSec = (float) Coop::STALE_KICK_SECONDS;

        $touchedRooms = [];
        foreach (array_keys($this->members) as $connKey) {
            $connId = (string) $connKey;
            $m = $this->members[$connId] ?? null;
            if ($m === null) {
                continue;
            }
            $idle = $now - $m['lastFrameAt'];
            if ($idle > $kickSec) {
                $this->kickLocal($connId, 'stale');
                continue;
            }
            if ($idle > $staleSec && !$m['staleFlagged']) {
                $this->members[$connId]['staleFlagged'] = true;
                $this->channel->sendToRoom($m['room'], RoomProtocol::encode([
                    't' => 'stale',
                    'pid' => $m['pid'],
                    'idle' => round($idle, 1),
                ]));
            }
            // 房间里有帧在流动 → 低频续期 touchedAt（每房每 60s 至多一次），避免活跃对局被空闲回收
            if ($idle < 2.0 && $now - $m['lastTouchAt'] > 60.0 && !isset($touchedRooms[$m['room']])) {
                $touchedRooms[$m['room']] = true;
                $this->members[$connId]['lastTouchAt'] = $now;
                $this->registry->touch($m['room'], $now);
            }
        }

        $this->flushMetrics();
    }

    /**
     * 回收扫描（worker 0 每秒调一次）：房主离线超宽限 / 全员离线超宽限 / 空闲房间 → 解散并广播。
     */
    public function sweep(float $now = 0.0): void
    {
        $events = $this->registry->sweep($now);
        foreach ($events as $ev) {
            $code = (string) ($ev['code'] ?? '');
            if ($code === '') {
                continue;
            }
            if (($ev['type'] ?? '') === 'host_lost') {
                $this->channel->sendToRoom($code, RoomProtocol::encode([
                    't' => 'host_lost',
                    'code' => $code,
                    'reason' => (string) ($ev['reason'] ?? 'expired'),
                    'at' => RoomProtocol::nowMs(),
                ]));
                $this->dropLocalMembersOfRoom($code);
                $this->log('info', 'room reaped', ['code' => $code, 'reason' => $ev['reason'] ?? 'expired']);
            } elseif (($ev['type'] ?? '') === 'roster' && is_array($ev['room'] ?? null)) {
                $this->broadcastRoster($code, $ev['room']);
            }
        }
    }

    /**
     * 供 /doctor 与测试用：本 worker 视角的观测数据。
     *
     * @return array<string, mixed>
     */
    public function stats(): array
    {
        $rooms = [];
        foreach ($this->members as $m) {
            $rooms[$m['room']] = true;
        }
        $byRole = ['host' => 0, 'client' => 0];
        foreach ($this->members as $m) {
            $byRole[$m['pid'] === $m['host'] ? 'host' : 'client']++;
        }

        return [
            'transport' => Coop::TRANSPORT,
            'workerId' => $this->workerId(),
            'rooms' => count($rooms),
            'members' => count($this->members),
            'hosts' => $byRole['host'],
            'clients' => $byRole['client'],
            'framesRelayed' => $this->totalFrames,
            'framesDropped' => $this->totalDropped,
            'joins' => $this->totalJoins,
            'kicks' => $this->totalKicks,
            'limits' => [
                'maxPlayers' => Coop::MAX_PLAYERS,
                'frameMax' => Coop::FRAME_MAX_BYTES,
                'ratePerSec' => Coop::RATE_PER_SEC,
                'rateBurst' => Coop::RATE_BURST,
                'staleSec' => Coop::STALE_SECONDS,
                'staleKickSec' => Coop::STALE_KICK_SECONDS,
                'offlineGraceSec' => Coop::OFFLINE_REAP_GRACE,
                'idleRoomSec' => Coop::IDLE_ROOM_SECONDS,
            ],
        ];
    }

    // ---------------------------------------------------------------- join / control

    /**
     * @param array<string, mixed> $frame
     */
    private function handleJoin(ConnectionInterface $connection, array $frame): void
    {
        $connId = $connection->id();
        if (isset($this->members[$connId])) {
            $this->sendError($connection, RoomProtocol::ERR_ALREADY_JOINED, 'already in a room');

            return;
        }

        $name = RoomProtocol::cleanName(RoomProtocol::str($frame, 'name'));
        if ($name === '') {
            $name = 'guest-' . substr($connId, 0, 4);
        }
        $uid = $this->resolveUid($frame);
        $sid = bin2hex(random_bytes(6));
        $code = strtoupper(trim(RoomProtocol::str($frame, 'room')));
        $now = microtime(true);

        if ($code === '') {
            $res = $this->registry->create($name, $uid, $sid, $now);
        } else {
            $res = $this->registry->join($code, $name, $uid, $sid, $now);
        }
        if (!($res['ok'] ?? false) || !is_string($res['code'] ?? null) || !is_string($res['pid'] ?? null) || !is_array($res['room'] ?? null)) {
            $this->sendError($connection, (string) ($res['error'] ?? RoomProtocol::ERR_INTERNAL), (string) ($res['msg'] ?? 'join failed'));

            return;
        }

        $room = $res['room'];
        $code = $res['code'];
        $pid = $res['pid'];
        $host = (string) ($room['host'] ?? $pid);

        $this->members[$connId] = [
            'conn' => $connection,
            'room' => $code,
            'pid' => $pid,
            'sid' => $sid,
            'uid' => $uid,
            'name' => $name,
            'host' => $host,
            'joinedAt' => $now,
            'lastFrameAt' => $now,
            'lastTouchAt' => $now,
            'tokens' => (float) Coop::RATE_BURST,
            'bucketAt' => $now,
            'overSince' => 0.0,
            'staleFlagged' => false,
        ];
        $this->channel->join($connId, $code, ['pid' => $pid, 'uid' => $uid, 'name' => $name, 'ready' => false]);

        $this->send($connection, [
            't' => 'welcome',
            'you' => $pid,
            'hostId' => $host,
            'code' => $code,
            'rejoined' => (bool) ($res['rejoined'] ?? false),
            'phase' => (string) ($room['phase'] ?? 'waiting'),
            'startedAt' => (int) ($room['startedAt'] ?? 0),
            'result' => $room['result'] ?? null,
            'roster' => CoopRoomRegistry::roster($room),
            'limits' => [
                'maxPlayers' => Coop::MAX_PLAYERS,
                'frameMax' => Coop::FRAME_MAX_BYTES,
                'ratePerSec' => Coop::RATE_PER_SEC,
            ],
        ]);
        $this->broadcastRoster($code, $room);
        if (($res['hostBack'] ?? false) === true) {
            $this->channel->sendToRoom($code, RoomProtocol::encode(['t' => 'host_back', 'code' => $code, 'by' => $pid, 'at' => RoomProtocol::nowMs()]));
        }

        $this->totalJoins++;
        $this->dirtyJoins++;
        $this->log('info', 'join', ['code' => $code, 'pid' => $pid, 'name' => $name, 'host' => $pid === $host, 'rejoined' => (bool) ($res['rejoined'] ?? false), 'players' => count($room['players'] ?? [])]);
    }

    /**
     * 身份：优先一次性票据（`ticket` → Ticket::consume → uid），失败/未带时退回客户端自带的
     * 稳定访客 id（`uid`，sessionStorage 级别），再不行生成 `guest-<8hex>`。
     *
     * @param array<string, mixed> $frame
     */
    private function resolveUid(array $frame): string
    {
        $ticket = RoomProtocol::str($frame, 'ticket');
        if ($ticket !== '') {
            try {
                $this->ticket ??= Ticket::fromConfig();
                $session = $this->ticket->consume($ticket);
                if ($session !== null) {
                    return 'u:' . mb_substr((string) $session['uid'], 0, 64, 'UTF-8');
                }
            } catch (\Throwable) {
                // Redis 不可用 / 票据损坏 → 降级匿名访客，不把加入打挂
            }
        }
        $uid = RoomProtocol::str($frame, 'uid');
        if ($uid !== '' && preg_match('/^[A-Za-z0-9_\-]{4,64}$/', $uid) === 1) {
            return $uid;
        }

        return 'guest-' . bin2hex(random_bytes(4));
    }

    /**
     * @param array<string, mixed> $frame
     * @param array{conn:ConnectionInterface, room:string, pid:string, sid:string, uid:string, name:string, host:string, joinedAt:float, lastFrameAt:float, lastTouchAt:float, tokens:float, bucketAt:float, overSince:float, staleFlagged:bool} $member
     */
    private function handleControl(ConnectionInterface $connection, string $type, array $frame, array $member): void
    {
        if ($type === 'ready') {
            $ready = array_key_exists('ready', $frame) ? (bool) $frame['ready'] : true;
            $res = $this->registry->setReady($member['room'], $member['pid'], $member['sid'], $ready);
            if (!($res['ok'] ?? false)) {
                $this->sendError($connection, (string) ($res['error'] ?? RoomProtocol::ERR_INTERNAL), (string) ($res['msg'] ?? 'ready failed'));

                return;
            }
            $this->broadcastRoster($member['room'], is_array($res['room'] ?? null) ? $res['room'] : null);

            return;
        }

        if ($member['pid'] !== $member['host']) {
            $this->sendError($connection, RoomProtocol::ERR_FORBIDDEN, 'host only frame: ' . $type);

            return;
        }

        if ($type === 'start') {
            $res = $this->registry->start($member['room'], $member['pid']);
            if (!($res['ok'] ?? false) || !is_array($res['room'] ?? null)) {
                $this->sendError($connection, (string) ($res['error'] ?? RoomProtocol::ERR_INTERNAL), (string) ($res['msg'] ?? 'start failed'));

                return;
            }
            $room = $res['room'];
            $this->channel->sendToRoom($member['room'], RoomProtocol::encode([
                't' => 'start',
                'from' => $member['pid'],
                'at' => RoomProtocol::nowMs(),
                'startedAt' => (int) ($room['startedAt'] ?? 0),
                'players' => CoopRoomRegistry::roster($room),
            ]));
            $this->log('info', 'start', ['code' => $member['room'], 'players' => count($room['players'] ?? [])]);

            return;
        }

        if ($type === 'kick') {
            $target = RoomProtocol::str($frame, 'pid');
            if ($target === '') {
                $target = RoomProtocol::str($frame, 'id');
            }
            $res = $this->registry->kick($member['room'], $member['pid'], $target);
            if (!($res['ok'] ?? false) || !is_array($res['room'] ?? null)) {
                $this->sendError($connection, (string) ($res['error'] ?? RoomProtocol::ERR_INTERNAL), (string) ($res['msg'] ?? 'kick failed'));

                return;
            }
            $this->channel->sendToRoom($member['room'], RoomProtocol::encode([
                't' => 'kicked',
                'pid' => $target,
                'by' => $member['pid'],
                'reason' => 'kicked',
                'at' => RoomProtocol::nowMs(),
            ]));
            $this->broadcastRoster($member['room'], $res['room']);
            // 目标连接在本 worker 上：立刻摘缓存并关连接（远端 worker 上的由客户端收到 kicked 后自行断开）
            $this->kickLocalByPid($member['room'], $target, true);
            $this->totalKicks++;
            $this->dirtyKicks++;
            $this->log('info', 'kick', ['code' => $member['room'], 'by' => $member['pid'], 'target' => $target]);

            return;
        }

        if ($type === 'result') {
            $party = $frame['players'] ?? [];
            $res = $this->registry->recordResult($member['room'], $member['pid'], [
                'duration' => $frame['duration'] ?? null,
                'relays' => $frame['relays'] ?? null,
                'outcome' => $frame['outcome'] ?? null,
                'score' => $frame['score'] ?? 0,
                'players' => is_array($party) ? $party : [],
            ]);
            if (!($res['ok'] ?? false) || !is_array($res['result'] ?? null) || !is_array($res['room'] ?? null)) {
                $this->sendError($connection, (string) ($res['error'] ?? RoomProtocol::ERR_INTERNAL), (string) ($res['msg'] ?? 'result failed'));

                return;
            }
            $out = ['t' => 'result', 'from' => $member['pid'], 'at' => RoomProtocol::nowMs()];
            foreach ($res['result'] as $key => $value) {
                $out[$key] = $value;
            }
            $this->channel->sendToRoom($member['room'], RoomProtocol::encode($out));
            // 落库走短协程（转发路径零 IO）；失败只记 coop 日志，不影响已广播的 result
            try {
                $this->recorder->submit($res['room'], $res['result']);
            } catch (\Throwable $e) {
                $this->log('warning', 'match recorder error', ['code' => $member['room'], 'error' => $e->getMessage()]);
            }
            $this->log('info', 'result', ['code' => $member['room'], 'outcome' => $res['result']['outcome'] ?? '?', 'duration' => $res['result']['duration'] ?? 0]);

            return;
        }
    }

    // ---------------------------------------------------------------- leave / kick / stale

    private function leaveRoom(string $connId, bool $explicit, string $reason): void
    {
        $member = $this->members[$connId] ?? null;
        if ($member === null) {
            return;
        }
        unset($this->members[$connId]);
        $code = $member['room'];
        $this->channel->leave($connId, $code);

        $res = $this->registry->disconnect($code, $member['pid'], $member['sid'], $explicit, microtime(true));
        if (!($res['ok'] ?? false)) {
            return;
        }
        if (($res['closed'] ?? false) === true && ($res['hostLeft'] ?? false) === true) {
            $this->channel->sendToRoom($code, RoomProtocol::encode([
                't' => 'host_lost',
                'code' => $code,
                'reason' => $reason,
                'by' => $member['pid'],
                'at' => RoomProtocol::nowMs(),
            ]));
            // 本 worker 上仍挂在这间房的其它成员：本地缓存在房间已解散，直接摘掉
            $this->dropLocalMembersOfRoom($code);
            $this->log('info', 'host_lost', ['code' => $code, 'pid' => $member['pid'], 'reason' => $reason]);

            return;
        }
        if (($res['changed'] ?? false) !== true) {
            return;
        }
        $room = is_array($res['room'] ?? null) ? $res['room'] : null;
        if (($res['hostAway'] ?? false) === true) {
            $this->channel->sendToRoom($code, RoomProtocol::encode([
                't' => 'host_away',
                'code' => $code,
                'pid' => $member['pid'],
                'grace' => Coop::OFFLINE_REAP_GRACE,
                'at' => RoomProtocol::nowMs(),
            ]));
            $this->log('info', 'host_away', ['code' => $code, 'pid' => $member['pid'], 'reason' => $reason]);
        }
        if ($room !== null) {
            $this->broadcastRoster($code, $room);
        }
    }

    /**
     * 踢掉本 worker 上的一条连接（stale / 超频）。座位按「断线」进入宽限，客户端重连可续。
     */
    private function kickLocal(string $connId, string $reason): void
    {
        $member = $this->members[$connId] ?? null;
        if ($member === null) {
            return;
        }
        $conn = $member['conn'];
        $payload = RoomProtocol::encode([
            't' => 'kicked',
            'pid' => $member['pid'],
            'reason' => $reason,
            'at' => RoomProtocol::nowMs(),
        ]);
        $conn->send($payload);
        $this->leaveRoom($connId, false, $reason);
        $this->totalKicks++;
        $this->dirtyKicks++;
        $conn->close();
        $this->log('info', 'kick_local', ['code' => $member['room'], 'pid' => $member['pid'], 'reason' => $reason]);
    }

    /** 按 pid 找本 worker 上的连接：发 kicked 帧并关闭（$alreadyNotified 时不再重复发） */
    private function kickLocalByPid(string $code, string $pid, bool $alreadyNotified): void
    {
        foreach ($this->members as $connKey => $member) {
            $connId = (string) $connKey;
            if ($member['room'] !== $code || $member['pid'] !== $pid) {
                continue;
            }
            $conn = $member['conn'];
            unset($this->members[$connId]);
            $this->channel->leave($connId, $code);
            if (!$alreadyNotified) {
                $conn->send(RoomProtocol::encode(['t' => 'kicked', 'pid' => $pid, 'reason' => 'kicked', 'at' => RoomProtocol::nowMs()]));
            }
            $conn->close();

            return;
        }
    }

    private function dropLocalMembersOfRoom(string $code): void
    {
        foreach (array_keys($this->members) as $connKey) {
            $connId = (string) $connKey;
            $member = $this->members[$connId] ?? null;
            if ($member !== null && $member['room'] === $code) {
                unset($this->members[$connId]);
                $this->channel->leave($connId, $code);
            }
        }
    }

    // ---------------------------------------------------------------- helpers

    /**
     * @param array<string, mixed>|null $room
     */
    private function broadcastRoster(string $code, ?array $room = null): void
    {
        if ($room === null) {
            $room = $this->registry->load($code);
        }
        if ($room === null) {
            return;
        }
        $this->channel->sendToRoom($code, RoomProtocol::encode([
            't' => 'roster',
            'code' => $code,
            'players' => CoopRoomRegistry::roster($room),
            'phase' => (string) ($room['phase'] ?? 'waiting'),
        ]));
    }

    /**
     * @param array<string, mixed> $frame
     */
    private function handlePing(ConnectionInterface $connection, array $frame): void
    {
        $this->send($connection, [
            't' => 'pong',
            'c' => RoomProtocol::intVal($frame, 'c', 0),
            'serverTime' => RoomProtocol::nowMs(),
        ]);
    }

    private function markAlive(string $connId): void
    {
        if (!isset($this->members[$connId])) {
            return;
        }
        $this->members[$connId]['lastFrameAt'] = microtime(true);
        $this->members[$connId]['staleFlagged'] = false;
    }

    /** 令牌桶：先按经过时间补令牌，再扣 1；不足返回 false（静默丢帧） */
    private function consumeToken(string $connId, float $now): bool
    {
        $member = $this->members[$connId] ?? null;
        if ($member === null) {
            return false;
        }
        $elapsed = max(0.0, $now - $member['bucketAt']);
        $tokens = min((float) Coop::RATE_BURST, $member['tokens'] + $elapsed * (float) Coop::RATE_PER_SEC);
        $this->members[$connId]['bucketAt'] = $now;
        if ($tokens < 1.0) {
            $this->members[$connId]['tokens'] = $tokens;

            return false;
        }
        $this->members[$connId]['tokens'] = $tokens - 1.0;

        return true;
    }

    private function countRelayed(): void
    {
        $this->totalFrames++;
        $this->dirtyFrames++;
    }

    private function countDropped(): void
    {
        $this->totalDropped++;
        $this->dirtyDropped++;
    }

    /** 指标：把本秒增量累进 `game:metrics:{YmdHi}:{frames|dropped|joins|kicks}`（Redis 不可用静默跳过） */
    private function flushMetrics(): void
    {
        if ($this->dirtyFrames === 0 && $this->dirtyDropped === 0 && $this->dirtyJoins === 0 && $this->dirtyKicks === 0) {
            return;
        }
        $frames = $this->dirtyFrames;
        $dropped = $this->dirtyDropped;
        $joins = $this->dirtyJoins;
        $kicks = $this->dirtyKicks;
        $this->dirtyFrames = 0;
        $this->dirtyDropped = 0;
        $this->dirtyJoins = 0;
        $this->dirtyKicks = 0;
        try {
            $base = Coop::METRICS_PREFIX . date('YmdHi') . ':';
            foreach (['frames' => $frames, 'dropped' => $dropped, 'joins' => $joins, 'kicks' => $kicks] as $field => $n) {
                if ($n > 0) {
                    Redis::incr($base . $field, $n);
                    Redis::expire($base . $field, Coop::METRICS_TTL);
                }
            }
        } catch (\Throwable) {
            // Redis 断开：指标丢一秒增量不影响转发
        }
    }

    private function workerId(): int
    {
        if (class_exists('\Swoole\Server', false)) {
            // master 模式下 worker id 只在回调参数里给到，这里退而求其次用 pid 区分
            return (int) getmypid();
        }

        return (int) getmypid();
    }

    /**
     * @param array<string, mixed> $context
     */
    private function log(string $level, string $message, array $context = []): void
    {
        try {
            $this->logger ??= LoggerFactory::make('coop');
            $this->logger->log($level, $message, $context);
        } catch (\Throwable) {
            // 日志通道不可用不影响业务
        }
    }

    /**
     * @param array<string, mixed> $frame
     */
    private function send(ConnectionInterface $connection, array $frame): void
    {
        $connection->send(RoomProtocol::encode($frame));
    }

    private function sendError(ConnectionInterface $connection, string $code, string $msg): void
    {
        $connection->send(RoomProtocol::error($code, $msg));
    }
}