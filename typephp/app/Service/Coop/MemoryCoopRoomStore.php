<?php

declare(strict_types=1);

namespace App\Service\Coop;

/**
 * 内存实现：单元测试与本地无 Redis 环境用（生产走 RedisCoopRoomStore）。
 *
 * 锁语义与 Redis 实现一致：同一 code 同时只可能被一个调用方持有。
 */
final class MemoryCoopRoomStore implements CoopRoomStoreInterface
{
    /** @var array<string, array<string, mixed>> */
    private array $rooms = [];

    /** @var array<string, string> code => lock token */
    private array $locks = [];

    /** @var array<string, string> uid => code */
    private array $uidRooms = [];

    public function load(string $code): ?array
    {
        return $this->rooms[$code] ?? null;
    }

    public function save(array $room): void
    {
        $code = (string) ($room['code'] ?? '');
        if ($code === '') {
            return;
        }
        if (!isset($room['touchedAt']) || (float) $room['touchedAt'] <= 0.0) {
            $room['touchedAt'] = microtime(true);
        }
        $this->rooms[$code] = $room;
    }

    public function remove(string $code): void
    {
        unset($this->rooms[$code], $this->locks[$code]);
    }

    public function forget(string $code): void
    {
        // 内存实现里集合与房间同生命周期，没有独立的索引可摘
    }

    public function codes(): array
    {
        return array_map('strval', array_keys($this->rooms));
    }

    public function lock(string $code): ?string
    {
        if (isset($this->locks[$code])) {
            return null;
        }
        $token = bin2hex(random_bytes(8));
        $this->locks[$code] = $token;

        return $token;
    }

    public function unlock(string $code, string $token): void
    {
        if (($this->locks[$code] ?? '') === $token) {
            unset($this->locks[$code]);
        }
    }

    public function setUidRoom(string $uid, string $code): void
    {
        if ($uid !== '') {
            $this->uidRooms[$uid] = $code;
        }
    }

    public function getUidRoom(string $uid): ?string
    {
        return $this->uidRooms[$uid] ?? null;
    }

    public function clearUidRoom(string $uid, string $code): void
    {
        if (($this->uidRooms[$uid] ?? '') === $code) {
            unset($this->uidRooms[$uid]);
        }
    }

    /** 测试辅助：手动占住锁，模拟「锁没抢到」 */
    public function holdLock(string $code, string $token): void
    {
        $this->locks[$code] = $token;
    }
}