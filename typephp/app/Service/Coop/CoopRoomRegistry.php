<?php

declare(strict_types=1);

namespace App\Service\Coop;

use App\WebSocket\RoomProtocol;
use Config\Coop;

/**
 * Coop 房间注册表（P1）。
 *
 * 负责「房间状态」这一份事实源：建房 / 加入（同 uid 重连复用座位）/ 掉线宽限 / 开始 / 踢人 /
 * 结算记录 / 回收。所有改动都走「抢房间短锁 → 读 → 判 → 写 → 放锁」临界区，
 * 多 worker / 多副本下一致。
 *
 * 生命周期三级兜底（照斗地主 RoomStore/RoomService 的成熟做法）：
 *   1. 全员离线 60s 宽限（refresh 先断后连不会误删房间）；
 *   2. 房主离线 60s → 解散并广播 host_lost（v1 不做主机迁移）；
 *   3. 空闲 600s（touchedAt 落盘）→ 回收。
 *
 * 时间参数 `$now`（unix 秒浮点）全部可注入，单测里直接拨表。
 */
final class CoopRoomRegistry
{
    /** join 时抢锁的最多尝试次数（每次间隔 15ms，约 150ms 上限） */
    private const LOCK_RETRIES = 10;

    public function __construct(private readonly CoopRoomStoreInterface $store)
    {
    }

    public function store(): CoopRoomStoreInterface
    {
        return $this->store;
    }

    /** @return array<string, mixed>|null */
    public function load(string $code): ?array
    {
        try {
            return $this->store->load($code);
        } catch (\Throwable) {
            return null;
        }
    }

    /**
     * 建房：随机 4 位码（去 0O1I）撞码顺延，建房者即房主（p1）。
     *
     * @return array{ok:bool, code?:string, pid?:string, room?:array<string, mixed>, error?:string, msg?:string}
     */
    public function create(string $name, string $uid, string $sid, float $now = 0.0): array
    {
        $now = $now > 0.0 ? $now : microtime(true);
        for ($i = 0; $i < 32; $i++) {
            $code = RoomProtocol::newRoomCode();
            try {
                $token = $this->store->lock($code);
            } catch (\Throwable $e) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => $e->getMessage()];
            }
            if ($token === null) {
                continue;
            }
            try {
                if ($this->store->load($code) !== null) {
                    continue;
                }
                $room = [
                    'code' => $code,
                    'host' => 'p1',
                    'phase' => 'waiting',
                    'createdAt' => $now,
                    'touchedAt' => $now,
                    'startedAt' => 0,
                    'endedAt' => 0,
                    'emptySince' => 0.0,
                    'hostOfflineSince' => 0.0,
                    'result' => null,
                    'resultAt' => 0,
                    'players' => [
                        'p1' => $this->newPlayer('p1', $uid, $name, $sid, $now),
                    ],
                ];
                $this->store->save($room);
                $this->store->setUidRoom($uid, $code);

                return ['ok' => true, 'code' => $code, 'pid' => 'p1', 'room' => $room, 'rejoined' => false, 'hostBack' => false];
            } catch (\Throwable $e) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => $e->getMessage()];
            } finally {
                $this->store->unlock($code, $token);
            }
        }

        return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => 'room code exhausted'];
    }

    /**
     * 加入 / 重连：同 uid 已在本房 → 复用原 pid（刷新不掉位），否则占新座位。
     *
     * @return array{ok:bool, code?:string, pid?:string, room?:array<string, mixed>, rejoined?:bool, hostBack?:bool, error?:string, msg?:string}
     */
    public function join(string $code, string $name, string $uid, string $sid, float $now = 0.0): array
    {
        $now = $now > 0.0 ? $now : microtime(true);
        $code = strtoupper(trim($code));
        if (!$this->isValidCode($code)) {
            return ['ok' => false, 'error' => RoomProtocol::ERR_ROOM_NOT_FOUND, 'msg' => 'room not found: ' . $code];
        }
        $token = $this->lockWithRetry($code);
        if ($token === null) {
            return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => 'room busy, retry'];
        }
        try {
            $room = $this->store->load($code);
            if ($room === null) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_ROOM_NOT_FOUND, 'msg' => 'room not found: ' . $code];
            }
            $players = is_array($room['players'] ?? null) ? $room['players'] : [];

            $existing = $this->findPidByUid($players, $uid);
            if ($existing !== null) {
                $player = $players[$existing];
                if ($name !== '') {
                    $player['name'] = $name;
                }
                $player['online'] = true;
                $player['offlineSince'] = 0.0;
                $player['sid'] = $sid;
                $room['players'][$existing] = $player;
                $wasHostAway = $existing === ($room['host'] ?? '') && (float) ($room['hostOfflineSince'] ?? 0.0) > 0.0;
                if ($existing === ($room['host'] ?? '')) {
                    $room['hostOfflineSince'] = 0.0;
                }
                $room['emptySince'] = 0.0;
                $room['touchedAt'] = $now;
                $this->store->save($room);
                $this->store->setUidRoom($uid, $code);

                return ['ok' => true, 'code' => $code, 'pid' => $existing, 'room' => $room, 'rejoined' => true, 'hostBack' => $wasHostAway];
            }

            if (count($players) >= Coop::MAX_PLAYERS) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_ROOM_FULL, 'msg' => 'room is full'];
            }

            $pid = $this->nextPid($players);
            $room['players'][$pid] = $this->newPlayer($pid, $uid, $name, $sid, $now);
            $room['emptySince'] = 0.0;
            $room['touchedAt'] = $now;
            $this->store->save($room);
            $this->store->setUidRoom($uid, $code);

            return ['ok' => true, 'code' => $code, 'pid' => $pid, 'room' => $room, 'rejoined' => false, 'hostBack' => false];
        } catch (\Throwable $e) {
            return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => $e->getMessage()];
        } finally {
            $this->store->unlock($code, $token);
        }
    }

    /**
     * 成员离开 / 断线。
     *
     * - `$explicit = true`（收到 leave 帧）：非房主直接摘掉；房主 → 解散整房（host_left）。
     * - `$explicit = false`（socket 关闭 / 被踢后断开）：保留座位进入宽限（online=false），
     *   房主掉线广播 hostAway 并在 60s 内等待重连；宽限到期的回收在 sweep()。
     *
     * @return array{ok:bool, changed:bool, closed:bool, hostLeft:bool, hostAway:bool, room:?array<string, mixed>, remaining:list<string>, pid?:string, uid?:string, error?:string, msg?:string}
     */
    public function disconnect(string $code, string $pid, string $sid, bool $explicit, float $now = 0.0): array
    {
        $now = $now > 0.0 ? $now : microtime(true);
        $base = ['ok' => false, 'changed' => false, 'closed' => false, 'hostLeft' => false, 'hostAway' => false, 'room' => null, 'remaining' => []];
        $token = $this->lockWithRetry($code);
        if ($token === null) {
            return $base + ['error' => RoomProtocol::ERR_INTERNAL, 'msg' => 'room busy'];
        }
        try {
            $room = $this->store->load($code);
            if ($room === null) {
                return array_merge($base, ['ok' => true, 'closed' => true]);
            }
            $players = is_array($room['players'] ?? null) ? $room['players'] : [];
            if (!isset($players[$pid])) {
                return array_merge($base, ['ok' => true]);
            }
            $player = $players[$pid];
            if ((string) ($player['sid'] ?? '') !== $sid) {
                // 旧连接的迟到回调：座位已被新连接接管，不能动
                return array_merge($base, ['ok' => true]);
            }
            $isHost = $pid === ($room['host'] ?? '');

            if ($explicit) {
                if ($isHost) {
                    $remaining = [];
                    foreach ($players as $otherPid => $other) {
                        if ($otherPid !== $pid) {
                            $remaining[] = (string) $otherPid;
                            $this->store->clearUidRoom((string) ($other['uid'] ?? ''), $code);
                        }
                    }
                    $this->store->clearUidRoom((string) ($player['uid'] ?? ''), $code);
                    $this->store->remove($code);

                    return array_merge($base, ['ok' => true, 'changed' => true, 'closed' => true, 'hostLeft' => true, 'remaining' => $remaining, 'pid' => $pid, 'uid' => (string) ($player['uid'] ?? '')]);
                }
                unset($room['players'][$pid]);
                $this->store->clearUidRoom((string) ($player['uid'] ?? ''), $code);
                if ($room['players'] === []) {
                    $this->store->remove($code);

                    return array_merge($base, ['ok' => true, 'changed' => true, 'closed' => true, 'pid' => $pid, 'uid' => (string) ($player['uid'] ?? '')]);
                }
                $online = $this->countOnline($room['players']);
                $room['emptySince'] = $online === 0 ? $now : 0.0;
                $room['touchedAt'] = $now;
                $this->store->save($room);

                return array_merge($base, ['ok' => true, 'changed' => true, 'room' => $room, 'pid' => $pid, 'uid' => (string) ($player['uid'] ?? '')]);
            }

            // 断线：保留座位进入宽限
            $room['players'][$pid]['online'] = false;
            $room['players'][$pid]['offlineSince'] = $now;
            $room['players'][$pid]['sid'] = '';
            if ($isHost) {
                $room['hostOfflineSince'] = $now;
            }
            if ($this->countOnline($room['players']) === 0) {
                $room['emptySince'] = $now;
            }
            $room['touchedAt'] = $now;
            $this->store->save($room);

            return array_merge($base, ['ok' => true, 'changed' => true, 'hostAway' => $isHost, 'room' => $room, 'pid' => $pid, 'uid' => (string) ($player['uid'] ?? '')]);
        } catch (\Throwable $e) {
            return array_merge($base, ['error' => RoomProtocol::ERR_INTERNAL, 'msg' => $e->getMessage()]);
        } finally {
            $this->store->unlock($code, $token);
        }
    }

    /**
     * @return array{ok:bool, room?:array<string, mixed>, error?:string, msg?:string}
     */
    public function setReady(string $code, string $pid, string $sid, bool $ready, float $now = 0.0): array
    {
        $now = $now > 0.0 ? $now : microtime(true);
        $token = $this->lockWithRetry($code);
        if ($token === null) {
            return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => 'room busy'];
        }
        try {
            $room = $this->store->load($code);
            if ($room === null) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_ROOM_NOT_FOUND, 'msg' => 'room not found'];
            }
            if (!isset($room['players'][$pid])) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_NOT_JOINED, 'msg' => 'player not in room'];
            }
            $room['players'][$pid]['ready'] = $ready;
            $room['touchedAt'] = $now;
            $this->store->save($room);

            return ['ok' => true, 'room' => $room];
        } finally {
            $this->store->unlock($code, $token);
        }
    }

    /**
     * 房主开始本局（waiting → playing，只允许一次；重连后由 welcome 里的 phase 恢复）。
     *
     * @return array{ok:bool, room?:array<string, mixed>, error?:string, msg?:string}
     */
    public function start(string $code, string $pid, float $now = 0.0): array
    {
        $nowMs = RoomProtocol::nowMs();
        $now = $now > 0.0 ? $now : microtime(true);
        $token = $this->lockWithRetry($code);
        if ($token === null) {
            return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => 'room busy'];
        }
        try {
            $room = $this->store->load($code);
            if ($room === null) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_ROOM_NOT_FOUND, 'msg' => 'room not found'];
            }
            if (($room['host'] ?? '') !== $pid) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_FORBIDDEN, 'msg' => 'host only'];
            }
            if (($room['phase'] ?? 'waiting') !== 'waiting') {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_STATE, 'msg' => 'already started'];
            }
            $room['phase'] = 'playing';
            $room['startedAt'] = $nowMs;
            $room['touchedAt'] = $now;
            $this->store->save($room);

            return ['ok' => true, 'room' => $room];
        } finally {
            $this->store->unlock($code, $token);
        }
    }

    /**
     * 房主踢人。
     *
     * @return array{ok:bool, room?:array<string, mixed>, kicked?:string, uid?:string, error?:string, msg?:string}
     */
    public function kick(string $code, string $hostPid, string $targetPid, float $now = 0.0): array
    {
        $now = $now > 0.0 ? $now : microtime(true);
        $token = $this->lockWithRetry($code);
        if ($token === null) {
            return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => 'room busy'];
        }
        try {
            $room = $this->store->load($code);
            if ($room === null) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_ROOM_NOT_FOUND, 'msg' => 'room not found'];
            }
            if (($room['host'] ?? '') !== $hostPid) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_FORBIDDEN, 'msg' => 'host only'];
            }
            if ($targetPid === '' || $targetPid === $hostPid) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_REQUEST, 'msg' => 'cannot kick host/self'];
            }
            if (!isset($room['players'][$targetPid])) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_REQUEST, 'msg' => 'player not in room'];
            }
            $uid = (string) ($room['players'][$targetPid]['uid'] ?? '');
            unset($room['players'][$targetPid]);
            $this->store->clearUidRoom($uid, $code);
            $room['touchedAt'] = $now;
            $this->store->save($room);

            return ['ok' => true, 'room' => $room, 'kicked' => $targetPid, 'uid' => $uid];
        } finally {
            $this->store->unlock($code, $token);
        }
    }

    /**
     * 结算：仅房主、仅 playing、只接受一次。
     *
     * @param array{duration:int, relays:int, outcome:string, score:int, players?:list<array<string, mixed>>} $result
     * @return array{ok:bool, room?:array<string, mixed>, result?:array<string, mixed>, error?:string, msg?:string}
     */
    public function recordResult(string $code, string $pid, array $result, float $now = 0.0): array
    {
        $now = $now > 0.0 ? $now : microtime(true);
        $token = $this->lockWithRetry($code);
        if ($token === null) {
            return ['ok' => false, 'error' => RoomProtocol::ERR_INTERNAL, 'msg' => 'room busy'];
        }
        try {
            $room = $this->store->load($code);
            if ($room === null) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_ROOM_NOT_FOUND, 'msg' => 'room not found'];
            }
            if (($room['host'] ?? '') !== $pid) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_FORBIDDEN, 'msg' => 'host only'];
            }
            if (($room['phase'] ?? 'waiting') !== 'playing') {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_STATE, 'msg' => 'not playing'];
            }
            if (($room['result'] ?? null) !== null) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_STATE, 'msg' => 'result already recorded'];
            }
            $clean = [];
            $duration = isset($result['duration']) && is_int($result['duration']) ? $result['duration'] : -1;
            $relays = isset($result['relays']) && is_int($result['relays']) ? $result['relays'] : -1;
            $outcome = is_string($result['outcome'] ?? null) ? $result['outcome'] : '';
            $score = isset($result['score']) && is_int($result['score']) ? $result['score'] : 0;
            if ($duration < 0 || $duration > 10800) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_REQUEST, 'msg' => 'duration out of range (0..10800s)'];
            }
            if ($relays < 0 || $relays > 3) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_REQUEST, 'msg' => 'relays out of range (0..3)'];
            }
            if (!in_array($outcome, ['win', 'fail', 'abort'], true)) {
                return ['ok' => false, 'error' => RoomProtocol::ERR_BAD_REQUEST, 'msg' => 'outcome must be win|fail|abort'];
            }
            $clean = [
                'duration' => $duration,
                'relays' => $relays,
                'outcome' => $outcome,
                'score' => max(0, min(1000000, $score)),
                'party' => [],
                'recordedAt' => $nowMs = RoomProtocol::nowMs(),
            ];
            $players = is_array($room['players'] ?? null) ? $room['players'] : [];
            $rawParty = is_array($result['players'] ?? null) ? $result['players'] : [];
            foreach ($rawParty as $row) {
                if (!is_array($row)) {
                    continue;
                }
                $rpid = is_string($row['id'] ?? null) ? $row['id'] : '';
                $name = isset($players[$rpid]['name']) ? (string) $players[$rpid]['name'] : RoomProtocol::cleanName(is_string($row['name'] ?? null) ? $row['name'] : '', 32);
                if ($name === '') {
                    $name = 'guest';
                }
                $clean['party'][] = [
                    'pid' => $rpid,
                    'name' => $name,
                    'kills' => max(0, min(99999, is_int($row['kills'] ?? null) ? $row['kills'] : 0)),
                    'revives' => max(0, min(99999, is_int($row['revives'] ?? null) ? $row['revives'] : 0)),
                ];
            }
            $room['phase'] = 'ended';
            $room['endedAt'] = $clean['recordedAt'];
            $room['result'] = $clean;
            $room['resultAt'] = $clean['recordedAt'];
            $room['touchedAt'] = $now;
            $this->store->save($room);

            return ['ok' => true, 'room' => $room, 'result' => $clean];
        } finally {
            $this->store->unlock($code, $token);
        }
    }

    /** 活跃房间续期（handler 本地看到有帧在流动时调用，低频，避免活跃对局被空闲回收） */
    public function touch(string $code, float $now = 0.0): void
    {
        $now = $now > 0.0 ? $now : microtime(true);
        try {
            $token = $this->store->lock($code);
            if ($token === null) {
                return;
            }
            try {
                $room = $this->store->load($code);
                if ($room === null) {
                    return;
                }
                $room['touchedAt'] = $now;
                $this->store->save($room);
            } finally {
                $this->store->unlock($code, $token);
            }
        } catch (\Throwable) {
            // 续期失败不影响业务
        }
    }

    /**
     * 定时回收（worker 0 每秒调一次；多实例安全：逐房抢锁，抢不到说明别人正在改这间房）。
     *
     * 返回事件列表供 handler 通过房间广播通道通知在线客户端：
     *   - host_lost：房主离线超宽限 / 空闲回收 / 全员离线超宽限  → 解散
     *   - roster：宽限到期的离线队员被移除，名单变化
     *
     * @return list<array{type:string, code:string, reason?:string, room?:array<string, mixed>}>
     */
    public function sweep(float $now = 0.0): array
    {
        $now = $now > 0.0 ? $now : microtime(true);
        $events = [];
        try {
            $codes = $this->store->codes();
        } catch (\Throwable) {
            return $events;
        }
        foreach ($codes as $code) {
            try {
                $token = $this->store->lock($code);
                if ($token === null) {
                    continue;
                }
                try {
                    $room = $this->store->load($code);
                    if ($room === null) {
                        $this->store->forget($code);
                        continue;
                    }
                    $event = $this->sweepRoom($room, $code, $now);
                    if ($event !== null) {
                        $events[] = $event;
                    }
                } finally {
                    $this->store->unlock($code, $token);
                }
            } catch (\Throwable) {
                continue;
            }
        }

        return $events;
    }

    /**
     * @param array<string, mixed> $room
     * @return array{type:string, code:string, reason?:string, room?:array<string, mixed>}|null
     */
    private function sweepRoom(array $room, string $code, float $now): ?array
    {
        $grace = (float) Coop::OFFLINE_REAP_GRACE;
        $idle = (float) Coop::IDLE_ROOM_SECONDS;
        $host = (string) ($room['host'] ?? '');

        // 1) 房主离线超宽限 → 解散
        $hostOfflineSince = (float) ($room['hostOfflineSince'] ?? 0.0);
        if ($hostOfflineSince > 0.0 && $now - $hostOfflineSince > $grace) {
            $this->purgeRoom($room, $code);

            return ['type' => 'host_lost', 'code' => $code, 'reason' => 'host_timeout', 'room' => $room];
        }

        // 2) 非房主离线超宽限 → 摘座位
        $changed = false;
        $players = is_array($room['players'] ?? null) ? $room['players'] : [];
        foreach ($players as $pid => $player) {
            if ($pid === $host || ($player['online'] ?? false) === true) {
                continue;
            }
            $offlineSince = (float) ($player['offlineSince'] ?? 0.0);
            if ($offlineSince > 0.0 && $now - $offlineSince > $grace) {
                unset($room['players'][$pid]);
                $this->store->clearUidRoom((string) ($player['uid'] ?? ''), $code);
                $changed = true;
            }
        }

        // 3) 全员离线超宽限 → 解散（在房主宽限之后兜底，例如只有房主且已离线）
        $online = $this->countOnline($room['players']);
        $emptySince = (float) ($room['emptySince'] ?? 0.0);
        if ($online === 0) {
            if ($emptySince <= 0.0) {
                $room['emptySince'] = $now;
                $changed = true;
            } elseif ($now - $emptySince > $grace) {
                $this->purgeRoom($room, $code);

                return ['type' => 'host_lost', 'code' => $code, 'reason' => 'room_empty', 'room' => $room];
            }
        } elseif ($emptySince > 0.0) {
            $room['emptySince'] = 0.0;
            $changed = true;
        }

        // 4) 空闲回收（touchedAt 只在控制操作 / 活跃续期时刷新）
        $touchedAt = (float) ($room['touchedAt'] ?? 0.0);
        if ($touchedAt > 0.0 && $now - $touchedAt > $idle) {
            $this->purgeRoom($room, $code);

            return ['type' => 'host_lost', 'code' => $code, 'reason' => 'idle', 'room' => $room];
        }

        if ($changed) {
            $room['touchedAt'] = $now;
            $this->store->save($room);

            return ['type' => 'roster', 'code' => $code, 'room' => $room];
        }

        return null;
    }

    /** @param array<string, mixed> $room */
    private function purgeRoom(array $room, string $code): void
    {
        $players = is_array($room['players'] ?? null) ? $room['players'] : [];
        foreach ($players as $player) {
            $this->store->clearUidRoom((string) ($player['uid'] ?? ''), $code);
        }
        $this->store->remove($code);
    }

    public function findCodeByUid(string $uid): ?string
    {
        if ($uid === '') {
            return null;
        }
        try {
            $code = $this->store->getUidRoom($uid);
        } catch (\Throwable) {
            return null;
        }
        if ($code === null || $code === '') {
            return null;
        }
        $room = $this->load($code);
        if ($room === null) {
            $this->store->clearUidRoom($uid, $code);

            return null;
        }
        foreach ($room['players'] ?? [] as $player) {
            if ((string) ($player['uid'] ?? '') === $uid) {
                return $code;
            }
        }
        $this->store->clearUidRoom($uid, $code);

        return null;
    }

    /**
     * 房间名单（对客户端公开的字段）。
     *
     * @param array<string, mixed> $room
     * @return list<array{id:string, name:string, ready:bool, host:bool, online:bool}>
     */
    public static function roster(array $room): array
    {
        $list = [];
        $host = (string) ($room['host'] ?? '');
        $players = is_array($room['players'] ?? null) ? $room['players'] : [];
        foreach ($players as $pid => $player) {
            $list[] = [
                'id' => (string) $pid,
                'name' => (string) ($player['name'] ?? ''),
                'ready' => (bool) ($player['ready'] ?? false) || (string) $pid === $host,
                'host' => (string) $pid === $host,
                'online' => (bool) ($player['online'] ?? true),
            ];
        }

        return $list;
    }

    public static function isValidCode(string $code): bool
    {
        return strlen($code) === Coop::ROOM_CODE_LEN && strspn($code, Coop::ROOM_CODE_CHARSET) === strlen($code);
    }

    /** @param array<string, mixed> $players */
    private function findPidByUid(array $players, string $uid): ?string
    {
        if ($uid === '') {
            return null;
        }
        foreach ($players as $pid => $player) {
            if ((string) ($player['uid'] ?? '') === $uid) {
                return (string) $pid;
            }
        }

        return null;
    }

    /** @param array<string, mixed> $players */
    private function nextPid(array $players): string
    {
        $max = 0;
        foreach ($players as $pid => $_) {
            if (preg_match('/^p(\d+)$/', (string) $pid, $m) === 1) {
                $n = (int) $m[1];
                if ($n > $max) {
                    $max = $n;
                }
            }
        }

        return 'p' . ($max + 1);
    }

    /** @param array<string, mixed> $players */
    private function countOnline(array $players): int
    {
        $n = 0;
        foreach ($players as $player) {
            if (($player['online'] ?? false) === true) {
                $n++;
            }
        }

        return $n;
    }

    /** @return array<string, mixed> */
    private function newPlayer(string $pid, string $uid, string $name, string $sid, float $now): array
    {
        return [
            'pid' => $pid,
            'uid' => $uid,
            'name' => $name,
            'ready' => false,
            'online' => true,
            'sid' => $sid,
            'joinedAt' => $now,
            'offlineSince' => 0.0,
        ];
    }

    private function lockWithRetry(string $code): ?string
    {
        for ($i = 0; $i < self::LOCK_RETRIES; $i++) {
            try {
                $token = $this->store->lock($code);
            } catch (\Throwable) {
                return null;
            }
            if ($token !== null) {
                return $token;
            }
            usleep(15000);
        }

        return null;
    }
}