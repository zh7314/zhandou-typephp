<?php

declare(strict_types=1);

namespace App\Service\RoomChannel;

use TypePhpSkeleton\Server\Connection\ConnectionRegistry;
use TypePhpSkeleton\Server\Connection\RegistryHolder;
use TypePhpSkeleton\Server\Relay\RelayTarget;
use TypePhpSkeleton\Server\Relay\WsRelay;

/**
 * Swoole 传输实现：本 worker 用 `ConnectionRegistry` 的 group 索引直投，
 * 跨 worker / 副本用 `WsRelay::publish(GROUP)` 经 Redis pub/sub 中继。
 *
 * 两条路径缺一不可：Swoole 按 fd 把连接绑到 worker，同房 4 人大概率不在同一 worker。
 * 中继失败（Redis 不可用）只保留本 worker 投递，不抛异常。
 *
 * 注册表/中继未显式传入时从 `RegistryHolder` 懒取（协程回退模式由 ServerManager 装配）。
 */
final class SwooleRoomChannel implements RoomChannelInterface
{
    private const GROUP_PREFIX = 'room:';

    /**
     * room => connId => 成员元数据（本 worker 视角）。
     *
     * @var array<string, array<string, array{conn:string,pid:string,uid:string,name:string,ready:bool}>>
     */
    private array $members = [];

    public function __construct(
        private readonly ?ConnectionRegistry $registryOverride = null,
        private readonly ?WsRelay $relayOverride = null,
    ) {
    }

    public function join(string $connId, string $room, array $meta = []): void
    {
        $registry = $this->registry();
        if ($room === '' || $registry === null || !$registry->has($connId)) {
            return;
        }
        $registry->bindGroup(self::GROUP_PREFIX . $room, $connId);
        $this->members[$room][$connId] = [
            'conn' => $connId,
            'pid' => is_string($meta['pid'] ?? null) ? $meta['pid'] : '',
            'uid' => is_string($meta['uid'] ?? null) ? $meta['uid'] : '',
            'name' => is_string($meta['name'] ?? null) ? $meta['name'] : '',
            'ready' => (bool) ($meta['ready'] ?? false),
        ];
    }

    public function leave(string $connId, string $room): void
    {
        if ($room === '') {
            return;
        }
        $this->registry()?->unbindGroup(self::GROUP_PREFIX . $room, $connId);
        unset($this->members[$room][$connId]);
        if (isset($this->members[$room]) && $this->members[$room] === []) {
            unset($this->members[$room]);
        }
    }

    public function sendToRoom(string $room, string $payload, ?string $exceptConnId = null): int
    {
        $registry = $this->registry();
        if ($registry === null) {
            return 0;
        }
        $group = self::GROUP_PREFIX . $room;
        if ($exceptConnId === null) {
            $local = $registry->sendToGroup($group, $payload);
            $this->relay()?->publish(RelayTarget::GROUP, $group, $payload);

            return $local;
        }

        // 不回给 except：本地逐个跳过；中继无法排除单连接，带 except 时暂不发布
        // （当前协议广播都包含发送者，except 仅为接口完整保留）
        $sent = 0;
        foreach ($registry->idsOfGroup($group) as $id) {
            if ($id === $exceptConnId) {
                continue;
            }
            if ($registry->sendToId($id, $payload)) {
                $sent++;
            }
        }

        return $sent;
    }

    public function members(string $room): array
    {
        return array_values($this->members[$room] ?? []);
    }

    public function sendToConn(string $connId, string $payload): bool
    {
        return $this->registry()?->sendToId($connId, $payload) ?? false;
    }

    private function registry(): ?ConnectionRegistry
    {
        return $this->registryOverride ?? RegistryHolder::get();
    }

    private function relay(): ?WsRelay
    {
        return $this->relayOverride ?? RegistryHolder::wsRelay();
    }
}