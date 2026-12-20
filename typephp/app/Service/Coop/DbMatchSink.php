<?php

declare(strict_types=1);

namespace App\Service\Coop;

use TypePhpSkeleton\Database\DB;

/**
 * MySQL 结算落库（game_match + game_player_stat）。
 *
 * 写入在单个事务里完成：
 *   1. `INSERT IGNORE INTO game_match ...` —— UNIQUE(room_code, started_at) 命中时 rowCount=0，
 *      直接返回 false 实现幂等（同一局重复提交只落 1 行）；
 *   2. 取到自增 id 后逐条写 game_player_stat。
 *
 * DB 不可用时抛异常，由调用方 `MatchRecorder` 重试/降级，不会影响 WS 转发路径。
 */
final class DbMatchSink implements MatchSinkInterface
{
    private const TABLE_MATCH = 'typephp_test.game_match';

    private const TABLE_STAT = 'typephp_test.game_player_stat';

    public function write(array $match): bool
    {
        $match['party_json'] = json_encode($match['party'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if (!is_string($match['party_json'])) {
            $match['party_json'] = '[]';
        }
        $match['created_at'] = time();

        return (bool) DB::transaction(static function (\PDO $pdo) use ($match): bool {
            $stmt = $pdo->prepare(
                'INSERT IGNORE INTO ' . self::TABLE_MATCH
                . ' (room_code, started_at, ended_at, duration, relays, outcome, score, player_count, party, created_at)'
                . ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            $stmt->execute([
                $match['room_code'],
                $match['started_at'],
                $match['ended_at'],
                $match['duration'],
                $match['relays'],
                $match['outcome'],
                $match['score'],
                $match['player_count'],
                $match['party_json'],
                $match['created_at'],
            ]);
            if ($stmt->rowCount() === 0) {
                return false;
            }
            $matchId = (int) $pdo->lastInsertId();
            if ($matchId <= 0) {
                return false;
            }
            $stat = $pdo->prepare(
                'INSERT INTO ' . self::TABLE_STAT
                . ' (match_id, room_code, uid, pid, name, kills, revives, outcome, score, duration, created_at)'
                . ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            foreach ($match['players'] as $row) {
                $stat->execute([
                    $matchId,
                    $match['room_code'],
                    (string) ($row['uid'] ?? ''),
                    (string) ($row['pid'] ?? ''),
                    (string) ($row['name'] ?? ''),
                    (int) ($row['kills'] ?? 0),
                    (int) ($row['revives'] ?? 0),
                    $match['outcome'],
                    $match['score'],
                    $match['duration'],
                    $match['created_at'],
                ]);
            }

            return true;
        });
    }
}