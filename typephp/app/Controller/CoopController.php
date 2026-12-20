<?php

declare(strict_types=1);

namespace App\Controller;

use App\Service\Coop\CoopRoomRegistry;
use App\Service\Coop\MatchLedger;
use TypePhpSkeleton\Contracts\Request;
use TypePhpSkeleton\Contracts\Response;

/**
 * Saltline Coop HTTP 只读接口（B-P2-3）。
 *
 * - `GET /api/coop/rooms?uid=`         在线房间列表 + 我的房间（Redis 房间表；Redis 不可用降级空表）
 * - `GET /api/coop/match/{id}`         单局结算详情（MySQL；不可用 503）
 * - `GET /api/coop/leaderboard?limit=` 得分榜 + 最近结算（MySQL；不可用 503）
 */
final class CoopController
{
    public function __construct(
        private readonly CoopRoomRegistry $registry,
        private readonly MatchLedger $ledger,
    ) {
    }

    public function rooms(Request $request): Response
    {
        $code = null;
        $rooms = [];
        $degraded = false;
        try {
            $store = $this->registry->store();
            $codes = $store->codes();
            foreach ($codes as $roomCode) {
                $room = $this->registry->load((string) $roomCode);
                if ($room === null) {
                    continue;
                }
                $players = is_array($room['players'] ?? null) ? $room['players'] : [];
                $hostPid = is_string($room['host'] ?? null) ? $room['host'] : '';
                $hostName = '';
                $online = 0;
                foreach ($players as $p) {
                    if (!is_array($p)) {
                        continue;
                    }
                    if ((string) ($p['pid'] ?? '') === $hostPid) {
                        $hostName = (string) ($p['name'] ?? '');
                    }
                    if (($p['online'] ?? true) === true) {
                        $online++;
                    }
                }
                $rooms[] = [
                    'code' => (string) ($room['code'] ?? $roomCode),
                    'phase' => (string) ($room['phase'] ?? 'waiting'),
                    'host' => $hostName,
                    'players' => count($players),
                    'online' => $online,
                    'maxPlayers' => 4,
                    'createdAt' => (int) ($room['createdAt'] ?? 0),
                    'startedAt' => (int) ($room['startedAt'] ?? 0),
                    'touchedAt' => (int) ($room['touchedAt'] ?? 0),
                ];
            }
            $uid = trim($request->queryParam('uid', ''));
            if ($uid !== '' && preg_match('/^[A-Za-z0-9_\-:]{4,80}$/', $uid) === 1) {
                $code = $store->getUidRoom($uid);
                if ($code !== null && $this->registry->load($code) === null) {
                    $code = null;
                }
            }
        } catch (\Throwable) {
            $degraded = true;
            $rooms = [];
            $code = null;
        }
        usort($rooms, static fn (array $a, array $b): int => $b['touchedAt'] <=> $a['touchedAt']);

        return Response::json([
            'rooms' => array_slice($rooms, 0, 50),
            'mine' => $code,
            'degraded' => $degraded,
            'now' => (int) (microtime(true) * 1000),
        ]);
    }

    public function match(Request $request, int $id): Response
    {
        try {
            $match = $this->ledger->findMatch($id);
        } catch (\Throwable $e) {
            return Response::error('database unavailable: ' . $e->getMessage(), 503);
        }
        if ($match === null) {
            return Response::error('match not found', 404);
        }

        return Response::json(['match' => $match]);
    }

    public function leaderboard(Request $request): Response
    {
        $limit = (int) $request->queryParam('limit', '10');
        try {
            $items = $this->ledger->leaderboard($limit);
            $recent = $this->ledger->recentMatches(min(10, max(1, $limit)));
        } catch (\Throwable $e) {
            return Response::error('database unavailable: ' . $e->getMessage(), 503);
        }

        return Response::json([
            'items' => $items,
            'recent' => $recent,
        ]);
    }
}