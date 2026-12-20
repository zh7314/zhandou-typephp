<?php

declare(strict_types=1);

namespace App\Socket;

use TypePhpSkeleton\Config\Repository;
use TypePhpSkeleton\Redis\Redis;
use TypePhpSkeleton\Socket\Protocol\SocketKeys;

/**
 * serve 进程（WS 与 HTTP 共用 9501）的在线状态登记。
 *
 * 独立 gateway 部署时这两类键由 `TypePhpSkeleton\Gateway\PresenceStore` 写；
 * 现在 WS 直接跑在 app 进程里，没人写 presence，`PushClient::online()` 就恒为 false，
 * 大厅的在线过滤会把所有房间藏掉。这里补上同一套语义：
 *
 *   socket:node:{nodeId}     本 worker 存活标记（带 TTL，定时续期）
 *   socket:presence:{uid}    uid → 承载它的节点集合（SET，集合级 TTL）
 *
 * 节点 id 必须与 `MasterHttpServer::bootRelays()` 里 WsRelay 的 origin 同口径
 * （`gethostname():getmypid()`），否则中继与在线判定会指向不同的节点。
 */
final class Presence
{
    /** 上次清理 `socket:nodes` 的时间戳，按进程算，5 分钟一次就够 */
    private static int $lastPruneAt = 0;

    public static function nodeId(): string
    {
        return gethostname() . ':' . getmypid();
    }

    public static function ttl(): int
    {
        return max(10, (int) Repository::get('socket.presence_ttl', 90));
    }

    /** worker 启动时调一次：标记本节点存活（其余 worker 的 PushClient 靠它确认节点活着） */
    public static function registerNode(): void
    {
        $node = self::nodeId();
        Redis::set(SocketKeys::node($node), (string) getmypid(), self::ttl());
        Redis::sAdd(SocketKeys::nodes(), [$node]);
    }

    /**
     * 清掉上一代进程留在 `socket:nodes` 里的成员。
     *
     * 发布时新容器总是先起来、旧节点键还没过期，所以启动时那一次清不干净；
     * 放到续期定时器里做，5 分钟最多扫一次（阈值按 TTL 量级取，不影响判定）。
     */
    public static function pruneNodes(): void
    {
        $now = time();
        if ($now - self::$lastPruneAt < 300) {
            return;
        }
        self::$lastPruneAt = $now;

        $self = self::nodeId();
        foreach (Redis::sMembers(SocketKeys::nodes()) as $old) {
            if ($old !== $self && !Redis::exists(SocketKeys::node($old))) {
                Redis::sRem(SocketKeys::nodes(), [$old]);
            }
        }
    }

    /** 登录成功后登记：本 uid 在「本节点」有一份连接 */
    public static function online(string $uid): void
    {
        if ($uid === '') {
            return;
        }
        $key = SocketKeys::presence($uid);
        Redis::sAdd($key, [self::nodeId()]);
        Redis::expire($key, self::ttl());
    }

    /** 心跳续期：连接不断就一直留在集合里，避免 TTL 到期被误判离线 */
    public static function touch(string $uid): void
    {
        if ($uid === '') {
            return;
        }
        Redis::expire(SocketKeys::presence($uid), self::ttl());
    }

    /** 本 worker 上该 uid 的最后一条连接断开时调：只摘本节点，别的节点（多端）不受影响 */
    public static function offline(string $uid): void
    {
        if ($uid === '') {
            return;
        }
        $key = SocketKeys::presence($uid);
        Redis::sRem($key, [self::nodeId()]);
        if (Redis::sMembers($key) === []) {
            Redis::del([$key]);
        }
    }
}
