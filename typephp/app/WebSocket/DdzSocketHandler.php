<?php

declare(strict_types=1);

namespace App\WebSocket;

use App\Socket\CommandMap;
use App\Socket\Presence;
use TypePhpSkeleton\Contracts\ConnectionInterface;
use TypePhpSkeleton\Contracts\WebSocketHandlerInterface;
use TypePhpSkeleton\Server\Connection\RegistryHolder;
use TypePhpSkeleton\Socket\Auth\Ticket;
use TypePhpSkeleton\Socket\Protocol\Command;
use TypePhpSkeleton\Socket\Protocol\Frame;

/**
 * 斗地主 socket 处理器：跑在 app（`serve`）进程内，与 HTTP 共用 9501 端口。
 *
 * 与网关模式的差别：
 * - 不再有独立 gateway 进程，也没有「gateway → app 内部 HTTP 回调」这一跳，
 *   命令直接在本进程调 `CommandMap` 处理，少一次 HTTP + 一次序列化；
 * - `ping` 在帧解析后立刻回 `pong`，不碰 Redis / 业务，RTT 就是纯 socket 往返，
 *   这正是本项目的延迟观测口径；
 * - 鉴权仍走一次性票据（HTTP 取票 → WS 消费），Redis 里一张票只换一条连接。
 *
 * 连接 → uid 的绑定记在 `ConnectionRegistry`（每 worker 一份），
 * 推送走 `RegistryHolder::sendToUid()`：先投本 worker，再经 Redis 中继覆盖其它 worker。
 */
final class DdzSocketHandler implements WebSocketHandlerInterface
{
    private ?Ticket $ticket = null;

    /**
     * connId → uid。多 worker 下必须自己记：`MasterWebSocketListener::onClose()` 是
     * 先从 registry 摘连接、再回调 handler，那时候 `uidOf()` 已经查不到人了。
     *
     * @var array<string, string>
     */
    private array $uidByConn = [];

    /**
     * uid → 本 worker 上的连接数：同一账号多端在线，关掉一条不能把 presence 整个摘掉。
     *
     * @var array<string, int>
     */
    private array $connsByUid = [];

    public function onOpen(ConnectionInterface $connection): void
    {
        // 建连时不认证：鉴权在 auth.login 里做，避免把 uid 暴露在 URL 上
    }

    public function onMessage(ConnectionInterface $connection, string $data): void
    {
        $frame = Frame::decode($data);
        if ($frame === null) {
            $connection->send(Command::badRequest('', 'invalid frame')->encode());

            return;
        }

        // 延迟探测：进程内直接回 pong（不进业务、不碰 Redis）
        if ($frame->cmd === Command::PING) {
            $connection->send((new Frame(Command::PONG, $frame->reqId))->encode());

            return;
        }

        if ($frame->cmd === Command::AUTH_LOGIN) {
            $this->login($connection, $frame);

            return;
        }

        $registry = RegistryHolder::get();
        $uid = $registry?->uidOf($connection->id()) ?? '';
        if ($uid === '') {
            $connection->send(Command::unauthorized($frame->reqId, 'auth.login required')->encode());

            return;
        }

        $handler = CommandMap::router()->resolve($frame->cmd);
        if ($handler === null) {
            $connection->send(Command::notFound($frame->reqId)->encode());

            return;
        }

        try {
            $result = $handler($uid, $frame->data, [
                'node' => (string) getmypid(),
                'connection' => $connection->id(),
            ]);
        } catch (\Throwable $e) {
            echo 'ws: command failed cmd=' . $frame->cmd . ' uid=' . $uid . ' ' . $e->getMessage() . "\n";
            $connection->send(Command::internal($frame->reqId, $e->getMessage())->encode());

            return;
        }

        $payload = is_array($result['data'] ?? null) ? $result['data'] : [];
        $code = is_int($result['code'] ?? null) ? $result['code'] : Command::CODE_OK;
        $msg = is_string($result['msg'] ?? null) ? $result['msg'] : '';

        $connection->send(Frame::reply($frame->cmd, $frame->reqId, $payload, $code, $msg)->encode());
    }

    public function onClose(ConnectionInterface $connection): void
    {
        $id = $connection->id();
        $uid = $this->uidByConn[$id] ?? null;
        unset($this->uidByConn[$id]);
        if ($uid === null) {
            return;
        }

        $left = ($this->connsByUid[$uid] ?? 1) - 1;
        if ($left > 0) {
            $this->connsByUid[$uid] = $left;

            return;
        }
        unset($this->connsByUid[$uid]);

        // 只摘本 worker 的节点：多端在别的 worker 上还连着，presence 集合里要留着它们
        Presence::offline($uid);

        // 房间侧不在这里清理：玩家重连后用同一 uid 发 ddz.sync 恢复视图
    }

    /**
     * 心跳续期（由 `ws.presence` 定时器每个 worker 自己调）：
     * 节点键有 TTL，不续期就会被别的 worker 当成死节点；presence 集合同理。
     */
    public function renewPresence(): void
    {
        Presence::registerNode();
        Presence::pruneNodes();
        foreach ($this->connsByUid as $uid => $_count) {
            Presence::touch((string) $uid);
        }
    }

    private function login(ConnectionInterface $connection, Frame $frame): void
    {
        $registry = RegistryHolder::get();
        if ($registry === null) {
            $connection->send(Command::internal($frame->reqId, 'registry unavailable')->encode());

            return;
        }

        $already = $registry->uidOf($connection->id());
        if ($already !== null) {
            // registry 里已绑定但本地表没有（例如热重启后旧连接还在）：补一次登记，别让 presence 漏写
            if (!isset($this->uidByConn[$connection->id()])) {
                $this->uidByConn[$connection->id()] = $already;
                $this->connsByUid[$already] = ($this->connsByUid[$already] ?? 0) + 1;
                Presence::online($already);
            }
            $connection->send(Command::ack($frame->reqId)->encode());

            return;
        }

        $token = $frame->data['ticket'] ?? null;
        if (!is_string($token) || $token === '') {
            $connection->send(Command::badRequest($frame->reqId, 'ticket required')->encode());

            return;
        }

        $this->ticket ??= Ticket::fromConfig();
        $session = $this->ticket->consume($token);
        if ($session === null) {
            $connection->send(Command::unauthorized($frame->reqId, 'invalid or used ticket')->encode());

            return;
        }

        $uid = (string) $session['uid'];
        $registry->bindUid($connection->id(), $uid);

        // 自己留一份 connId→uid：onClose 时 registry 里的绑定已经被摘掉了
        $this->uidByConn[$connection->id()] = $uid;
        $this->connsByUid[$uid] = ($this->connsByUid[$uid] ?? 0) + 1;
        // Redis presence：别的 worker 的 PushClient::online() / 大厅在线数都读它
        Presence::online($uid);

        $connection->send(Frame::reply(Command::AUTH_LOGIN, $frame->reqId, [
            'uid' => $uid,
            'id' => $connection->id(),
            'pid' => getmypid(),
            'server_time' => microtime(true),
        ])->encode());
    }
}
