<?php

declare(strict_types=1);

namespace App\Service\RoomChannel;

/**
 * 房间广播通道抽象：业务 handler 只依赖这一层，不直接碰 ConnectionRegistry / Gateway。
 *
 * 为什么现在就要这层：
 * - P0 用 `SwooleRoomChannel`（现有「Swoole /ws 同端口」+ Redis 中继）；
 * - 后续若接入 webman Gateway，只需补一个 `GatewayRoomChannel` 实现并切
 *   `Config\Coop::TRANSPORT`，房间状态机与协议一行不改（见后端对接方案 §16.3）。
 */
interface RoomChannelInterface
{
    /**
     * 连接加入房间（绑定广播分组）。
     *
     * @param array{pid?:string,uid?:string,name?:string,ready?:bool} $meta
     */
    public function join(string $connId, string $room, array $meta = []): void;

    /** 连接离开房间（摘除分组与成员元数据） */
    public function leave(string $connId, string $room): void;

    /**
     * 广播一帧给房间内全部（或除 exceptConnId 外）连接；返回本 worker 实际投递条数。
     */
    public function sendToRoom(string $room, string $payload, ?string $exceptConnId = null): int;

    /**
     * 房间成员（本 worker 视角）。
     *
     * @return list<array{conn:string,pid:string,uid:string,name:string,ready:bool}>
     */
    public function members(string $room): array;

    /** 往单个连接投递（用于 welcome / error 这类点对点回包）；返回是否成功 */
    public function sendToConn(string $connId, string $payload): bool;
}