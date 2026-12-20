<?php

declare(strict_types=1);

namespace App\Game;

use Config\Game;
use TypePhpSkeleton\Redis\Redis;

/**
 * 房间状态持久化（Redis）。
 *
 * 键约定：
 *   ddz:room:{code}          房间快照 JSON（含公共状态，不含手牌）
 *   ddz:hand:{code}:{seat}   该座位手牌 JSON
 *   ddz:uid:{uid}            uid → {code, seat}
 *   ddz:rooms                 存活房间码集合（sweep 用）
 *   ddz:code_seq              房间码自增
 *   ddz:lock:{code}           房间短锁（读-判-写临界区，值为持有凭证）
 *   ddz:lock:u:{uid}          uid 级短锁（建房/进房/退房串行化）
 */
final class RoomStore
{
    private const P_ROOM = 'ddz:room:';

    private const P_HAND = 'ddz:hand:';

    private const P_UID = 'ddz:uid:';

    private const P_LOCK = 'ddz:lock:';

    private const K_ROOMS = 'ddz:rooms';

    private const K_CODE_SEQ = 'ddz:code_seq';

    /** @param array<string, mixed> $room */
    public static function saveRoom(array $room): void
    {
        $code = (string) $room['code'];
        // 每次落盘都盖一个「最后一次有人推动这间房」的时间戳，
        // sweepExpired() 据此回收"人还在但半天没人动"的等待房/已结算房。
        $room['touchedAt'] = microtime(true);
        Redis::set(self::P_ROOM . $code, json_encode($room, JSON_UNESCAPED_UNICODE), Game::ROOM_TTL);
        self::refreshHands($code, Game::ROOM_TTL);
        Redis::sAdd(self::K_ROOMS, [$code]);
    }

    /** @return array<string, mixed>|null */
    public static function loadRoom(string $code): ?array
    {
        $raw = Redis::get(self::P_ROOM . $code);
        if ($raw === null || $raw === '') {
            return null;
        }
        $room = json_decode($raw, true);

        return is_array($room) ? $room : null;
    }

    /** @param list<int> $ids */
    public static function saveHand(string $code, int $seat, array $ids): void
    {
        Redis::set(self::P_HAND . $code . ':' . $seat, json_encode(array_values($ids)), Game::ROOM_TTL);
    }

    /** @return list<int> */
    public static function loadHand(string $code, int $seat): array
    {
        $raw = Redis::get(self::P_HAND . $code . ':' . $seat);
        $ids = $raw !== null && $raw !== '' ? json_decode($raw, true) : null;

        return is_array($ids) ? array_values(array_map(intval(...), $ids)) : [];
    }

    private static function refreshHands(string $code, int $ttl): void
    {
        for ($seat = 0; $seat < 3; $seat++) {
            $key = self::P_HAND . $code . ':' . $seat;
            if (Redis::exists($key)) {
                Redis::expire($key, $ttl);
            }
        }
    }

    public static function setLocate(string $uid, string $code, int $seat): void
    {
        Redis::set(self::P_UID . $uid, json_encode(['code' => $code, 'seat' => $seat]), Game::ROOM_TTL);
    }

    /** @return array{code: string, seat: int}|null */
    public static function locate(string $uid): ?array
    {
        $raw = Redis::get(self::P_UID . $uid);
        if ($raw === null || $raw === '') {
            return null;
        }
        $v = json_decode($raw, true);
        if (!is_array($v) || !is_string($v['code'] ?? null)) {
            return null;
        }

        return ['code' => $v['code'], 'seat' => (int) ($v['seat'] ?? -1)];
    }

    public static function clearLocate(string $uid): void
    {
        Redis::del([self::P_UID . $uid]);
    }

    /**
     * 6 位房间码：自增取模映射到 100000-999999，撞上存活房间就顺延。
     */
    public static function newCode(): string
    {
        $len = Game::ROOM_CODE_LEN;
        $span = 10 ** $len - 10 ** ($len - 1);
        $base = 10 ** ($len - 1);
        for ($i = 0; $i < 64; $i++) {
            $seq = Redis::incr(self::K_CODE_SEQ);
            $code = (string) ($base + ($seq - 1) % $span);
            if (!Redis::exists(self::P_ROOM . $code)) {
                return $code;
            }
        }

        return (string) ($base + random_int(0, $span - 1));
    }

    /**
     * 锁 TTL：覆盖一次「读房间 → 算 → 写 Redis」的 P99，同时保证进程崩溃后房间最多卡 5s。
     */
    private const LOCK_TTL = 5;

    /**
     * 读-判-写临界区短锁，返回持有凭证（null = 没抢到）。
     *
     * 凭证必须原样传回 `unlock()`：多 worker 下锁可能已经过期并被别人重新持有，
     * 盲删会把别人的临界区拆掉。
     */
    public static function lock(string $code): ?string
    {
        return self::acquire(self::P_LOCK . $code);
    }

    public static function unlock(string $code, string $token): void
    {
        self::release(self::P_LOCK . $code, $token);
    }

    /**
     * uid 级锁：串行化「同一个人」的建房 / 进房 / 退房。
     * 房间锁只能串行化同一房间，挡不住同一个人并发建出两个房间（后写 locate 的那个变孤儿）。
     */
    public static function lockUser(string $uid): ?string
    {
        return self::acquire(self::P_LOCK . 'u:' . $uid);
    }

    public static function unlockUser(string $uid, string $token): void
    {
        self::release(self::P_LOCK . 'u:' . $uid, $token);
    }

    private static function acquire(string $key): ?string
    {
        $token = bin2hex(random_bytes(8));
        try {
            // 用 EVAL 而不是裸 SET：EVAL 的 KEYS 会走 redis.key_prefix，和 del/expire 口径一致
            $ok = Redis::evalScript(
                "if redis.call('set', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2]) then return 1 else return 0 end",
                [$key],
                [$token, self::LOCK_TTL],
            );
        } catch (\Throwable) {
            return null;
        }

        return (int) $ok === 1 ? $token : null;
    }

    /** 比对后删除：锁过期被别人抢走后，这里的 DEL 必须变成空操作 */
    private static function release(string $key, string $token): void
    {
        try {
            Redis::evalScript(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                [$key],
                [$token],
            );
        } catch (\Throwable) {
            // 解锁失败最多让锁多活一个 TTL，有自动过期兜底，不值得把请求打挂
        }
    }

    /** @return list<string> */
    public static function activeRooms(): array
    {
        return array_values(array_filter(Redis::sMembers(self::K_ROOMS)));
    }

    public static function removeRoom(string $code): void
    {
        Redis::del([self::P_ROOM . $code]);
        for ($seat = 0; $seat < 3; $seat++) {
            Redis::del([self::P_HAND . $code . ':' . $seat]);
        }
        Redis::del([self::P_LOCK . $code]);
        Redis::sRem(self::K_ROOMS, [$code]);
    }

    /** 只把房码从索引集合里摘掉（房间键已自然过期时用） */
    public static function forget(string $code): void
    {
        Redis::sRem(self::K_ROOMS, [$code]);
    }

    /**
     * 房间已经存在多久（秒）。
     *
     * 房间键的 TTL 是 ROOM_TTL，所以 `ROOM_TTL - 剩余TTL` 就是它建好到现在的时间——
     * 对改造前建的、没有 `touchedAt` 字段的老房，用它兜底判断是否该回收。
     */
    public static function ageSeconds(string $code): float
    {
        $ttl = Redis::ttl(self::P_ROOM . $code);
        if ($ttl < 0) {
            return 0.0;
        }

        return (float) max(0, Game::ROOM_TTL - $ttl);
    }
}
