<?php

declare(strict_types=1);

namespace App\Service\Coop;

use TypePhpSkeleton\Database\DB;

/**
 * 战绩查询（CoopController 的只读数据源）。
 *
 * 表：typephp_test.game_match / typephp_test.game_player_stat（见 docker/mysql80-init/02_game.sql）。
 * DB 不可用时由控制器捕获异常转 503；这里不做吞异常。
 */
final class MatchLedger
{
    /**
     * @return array<string, mixed>|null
     */
    public function findMatch(int $id): ?array
    {
        if ($id <= 0) {
            return null;
        }
        $rows = DB::select(
            'SELECT id, room_code, started_at, ended_at, duration, relays, outcome, score, player_count, party, created_at'
            . ' FROM typephp_test.game_match WHERE id = ? LIMIT 1',
            [$id]
        );
        if ($rows === []) {
            return null;
        }
        $row = $rows[0];
        $party = json_decode((string) $row['party'], true);
        $row['party'] = is_array($party) ? $party : [];
        $row['players'] = DB::select(
            'SELECT uid, pid, name, kills, revives FROM typephp_test.game_player_stat WHERE match_id = ? ORDER BY id ASC',
            [$id]
        );

        return $row;
    }

    /**
     * 得分榜：优先 win，再按分数降序、时长升序。同一玩家（uid 非空）只保留最高分。
     *
     * @return list<array<string, mixed>>
     */
    public function leaderboard(int $limit = 10): array
    {
        $limit = max(1, min(50, $limit));
        $rows = DB::select(
            'SELECT room_code, uid, name, score, duration, outcome, created_at'
            . ' FROM typephp_test.game_player_stat'
            . ' WHERE outcome = ? AND uid <> ""'
            . ' ORDER BY score DESC, duration ASC, id ASC LIMIT ' . ($limit * 3),
            ['win']
        );
        $seen = [];
        $out = [];
        foreach ($rows as $row) {
            $uid = (string) $row['uid'];
            if (isset($seen[$uid])) {
                continue;
            }
            $seen[$uid] = true;
            $out[] = [
                'uid' => $uid,
                'name' => (string) $row['name'],
                'score' => (int) $row['score'],
                'duration' => (int) $row['duration'],
                'outcome' => (string) $row['outcome'],
                'room' => (string) $row['room_code'],
                'at' => (int) $row['created_at'],
            ];
            if (count($out) >= $limit) {
                break;
            }
        }

        return $out;
    }

    /**
     * 最近结算的对局。
     *
     * @return list<array<string, mixed>>
     */
    public function recentMatches(int $limit = 10): array
    {
        $limit = max(1, min(50, $limit));
        $rows = DB::select(
            'SELECT id, room_code, started_at, ended_at, duration, relays, outcome, score, player_count, created_at'
            . ' FROM typephp_test.game_match ORDER BY id DESC LIMIT ' . $limit
        );
        foreach ($rows as $i => $row) {
            $rows[$i]['id'] = (int) $row['id'];
            $rows[$i]['duration'] = (int) $row['duration'];
            $rows[$i]['relays'] = (int) $row['relays'];
            $rows[$i]['score'] = (int) $row['score'];
            $rows[$i]['player_count'] = (int) $row['player_count'];
        }

        return $rows;
    }
}