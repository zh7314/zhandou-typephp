<?php

declare(strict_types=1);

namespace App\Service\Coop;

/**
 * Saltline Coop 房间持久化抽象（P1 起房间表放 Redis，多 worker / 多副本共享）。
 *
 * 键约定（默认 Redis 实现，全部走框架 `Redis` 门面加 `redis.key_prefix`）：
 *   game:room:{CODE}     房间 JSON（含 players / phase / 空房宽限 emptySince / touchedAt）
 *   game:rooms           存活房间码集合（sweep 扫描用）
 *   game:uid:{uid}:room  玩家当前房号（防一人多房 / 大厅显示「继续」）
 *   game:lock:{CODE}     房间读-判-写短锁（值为持有凭证，TTL 5s）
 *
 * 实现类必须是 AOT 友好写法（无动态属性、无反射）。
 */
interface CoopRoomStoreInterface
{
    /** @return array<string, mixed>|null */
    public function load(string $code): ?array;

    /**
     * 落盘（同时刷新 TTL、写 touchedAt、登记存活集合）。
     *
     * @param array<string, mixed> $room
     */
    public function save(array $room): void;

    public function remove(string $code): void;

    /** 只把房码从存活集合里摘掉（房间键已自然过期时用） */
    public function forget(string $code): void;

    /** @return list<string> */
    public function codes(): array;

    /**
     * 抢房间短锁，返回持有凭证；null = 没抢到。凭证必须原样传回 unlock()。
     */
    public function lock(string $code): ?string;

    public function unlock(string $code, string $token): void;

    public function setUidRoom(string $uid, string $code): void;

    public function getUidRoom(string $uid): ?string;

    /** 仅当 uid 当前指向 $code 时才清除定位（避免误删新房间的定位） */
    public function clearUidRoom(string $uid, string $code): void;
}