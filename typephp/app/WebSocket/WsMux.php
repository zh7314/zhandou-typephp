<?php

declare(strict_types=1);

namespace App\WebSocket;

use TypePhpSkeleton\Contracts\ConnectionInterface;
use TypePhpSkeleton\Contracts\WebSocketHandlerInterface;

/**
 * WS 顶层分发器：同一个 `/ws` 按帧格式分流三套协议，互不干扰。
 *
 * 分流规则（只看 JSON 顶层字段，不做语义解析）：
 *   - 有非空字符串 `t`   → Saltline Coop（`GameRoomHandler`）
 *   - 有非空字符串 `cmd` → 斗地主（`DdzSocketHandler`，含 `auth.login` / `ping` / `ddz.*`）
 *   - 其它（含纯文本）    → 旧 Echo 协议（延迟到首帧才回调 `onOpen`，避免给游戏连接多发 welcome）
 *
 * 为什么不能直接替换 handler：2026-12-11 起 `/ws` 主链路是斗地主
 * `DdzSocketHandler`，直接换掉会把斗地主联机弄挂；mux 是唯一同时保留两套业务的做法。
 *
 * `onClose` 必须三路 fan-out：斗地主靠它摘 presence，Coop 靠它退房。
 * `renewPresence()` 透传给斗地主（`MasterHttpServer` 的 `ws.presence` 定时器仍在调）。
 */
final class WsMux implements WebSocketHandlerInterface
{
    /** @var array<string, true> 已回调过 Echo::onOpen 的连接（只服务 Echo 连接） */
    private array $echoOpened = [];

    public function __construct(
        private readonly DdzSocketHandler $ddz,
        private readonly GameRoomHandler $coop,
        private readonly EchoHandler $echo,
    ) {
    }

    public function onOpen(ConnectionInterface $connection): void
    {
        $this->ddz->onOpen($connection);
        $this->coop->onOpen($connection);
    }

    public function onMessage(ConnectionInterface $connection, string $data): void
    {
        $decoded = json_decode($data, true);
        if (is_array($decoded)) {
            $t = $decoded['t'] ?? null;
            if (is_string($t) && $t !== '') {
                $this->coop->onMessage($connection, $data);

                return;
            }
            $cmd = $decoded['cmd'] ?? null;
            if (is_string($cmd) && $cmd !== '') {
                $this->ddz->onMessage($connection, $data);

                return;
            }
        }

        $id = $connection->id();
        if (!isset($this->echoOpened[$id])) {
            $this->echoOpened[$id] = true;
            $this->echo->onOpen($connection);
        }
        $this->echo->onMessage($connection, $data);
    }

    public function onClose(ConnectionInterface $connection): void
    {
        $id = $connection->id();
        $wasEcho = isset($this->echoOpened[$id]);
        unset($this->echoOpened[$id]);

        $this->ddz->onClose($connection);
        $this->coop->onClose($connection);
        if ($wasEcho) {
            $this->echo->onClose($connection);
        }
    }

    /** 供 `ws.presence` 定时器调用（转发给斗地主 handler） */
    public function renewPresence(): void
    {
        $this->ddz->renewPresence();
    }

    public function coop(): GameRoomHandler
    {
        return $this->coop;
    }
}