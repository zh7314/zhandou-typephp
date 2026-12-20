<?php

declare(strict_types=1);

namespace App\Service\Coop;

use Config\Coop;
use TypePhpSkeleton\Redis\Redis;

/**
 * Coop 房间存储的 Redis 实现。
 *
 * 锁算法与 `App\Game\RoomStore::lock/unlock` 完全同口径（EVAL + 持有凭证比对删除），
 * 只是键前缀换到 `game:` 命名空间，与斗地主的 `ddz:` 互不影响。
 */
final class RedisCoopRoomStore implements CoopRoomStoreInterface
{
    /** 锁 TTL（秒）：覆盖一次「读房间 → 判 → 写 Redis」的 P99，进程崩溃最多卡 5s */
    private const LOCK_TTL = 5;

    public function load(string $code): ?array
    {
        $raw = Redis::get(Coop::ROOM_KEY_PREFIX . $code);
        if ($raw === null || $raw === '') {
            return null;
        }
        $room = json_decode($raw, true);

        return is_array($room) ? $room : null;
    }

    public function save(array $room): void
    {
        $code = (string) ($room['code'] ?? '');
        if ($code === '') {
            return;
        }
        if (!isset($room['touchedAt']) || !is_float($room['touchedAt']) && !is_int($room['touchedAt']) || (float) $room['touchedAt'] <= 0.0) {
            $room['touchedAt'] = microtime(true);
        }
        Redis::set(Coop::ROOM_KEY_PREFIX . $code, (string) json_encode($room, JSON_UNESCAPED_UNICODE), Coop::ROOM_TTL);
        Redis::sAdd(Coop::ROOMS_INDEX_KEY, [$code]);
    }

    public function remove(string $code): void
    {
        Redis::del([Coop::ROOM_KEY_PREFIX . $code, Coop::LOCK_PREFIX . $code]);
        Redis::sRem(Coop::ROOMS_INDEX_KEY, [$code]);
    }

    public function forget(string $code): void
    {
        Redis::sRem(Coop::ROOMS_INDEX_KEY, [$code]);
    }

    public function codes(): array
    {
        $codes = [];
        foreach (Redis::sMembers(Coop::ROOMS_INDEX_KEY) as $code) {
            if (is_string($code) && $code !== '') {
                $codes[] = $code;
            }
        }

        return $codes;
    }

    public function lock(string $code): ?string
    {
        return $this->acquire(Coop::LOCK_PREFIX . $code);
    }

    public function unlock(string $code, string $token): void
    {
        $this->release(Coop::LOCK_PREFIX . $code, $token);
    }

    public function setUidRoom(string $uid, string $code): void
    {
        if ($uid === '') {
            return;
        }
        Redis::set(Coop::UID_ROOM_PREFIX . $uid . ':room', $code, Coop::ROOM_TTL);
    }

    public function getUidRoom(string $uid): ?string
    {
        if ($uid === '') {
            return null;
        }
        $code = Redis::get(Coop::UID_ROOM_PREFIX . $uid . ':room');

        return $code === null || $code === '' ? null : $code;
    }

    public function clearUidRoom(string $uid, string $code): void
    {
        if ($uid === '') {
            return;
        }
        $key = Coop::UID_ROOM_PREFIX . $uid . ':room';
        try {
            Redis::evalScript(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                [$key],
                [$code],
            );
        } catch (\Throwable) {
            // 定位键只影响大厅「继续」提示，清不掉最多多活一个 TTL
        }
    }

    private function acquire(string $key): ?string
    {
        $token = bin2hex(random_bytes(8));
        try {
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

    private function release(string $key, string $token): void
    {
        try {
            Redis::evalScript(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                [$key],
                [$token],
            );
        } catch (\Throwable) {
            // 解锁失败最多让锁多活一个 TTL
        }
    }
}