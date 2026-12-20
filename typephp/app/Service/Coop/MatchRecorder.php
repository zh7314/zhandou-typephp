<?php

declare(strict_types=1);

namespace App\Service\Coop;

use App\WebSocket\RoomProtocol;
use TypePhpSkeleton\Contracts\LoggerInterface;
use TypePhpSkeleton\Log\LoggerFactory;

/**
 * 结算记录器（B-P2-2）。
 *
 * 约束（对应后端对接方案）：
 * - 只由 handler 在「host 的 result 已被房间状态机接受」之后调用一次；
 * - 校验在 `CoopRoomRegistry::recordResult()` 已完成（仅 host / 仅 playing / 只接受一次），
 *   这里再做一层防线：缺 startedAt、时长越界等直接拒绝；
 * - **转发路径零 IO**：落库丢给 `\Swoole\Coroutine::create` 起的短协程（go()），失败重试、
 *   最终只写 coop 日志，不向客户端报错（客户端早已收到 result 广播）；
 * - 幂等：进程内 `$seen` 去重 + DB 侧 `UNIQUE(room_code, started_at)` + `INSERT IGNORE`。
 */
final class MatchRecorder
{
    private const RETRIES = 3;

    /** @var array<string, true> code:startedAt 去重表 */
    private array $seen = [];

    private ?LoggerInterface $logger = null;

    public function __construct(private readonly MatchSinkInterface $sink)
    {
    }

    /**
     * 提交一局结算（非阻塞）。
     *
     * @param array<string, mixed> $room
     * @param array<string, mixed> $result
     */
    public function submit(array $room, array $result): bool
    {
        $match = self::buildRow($room, $result);
        if ($match === null) {
            $this->log('warning', 'match rejected: invalid row', ['code' => $room['code'] ?? '']);

            return false;
        }
        $key = $match['room_code'] . ':' . $match['started_at'];
        if (isset($this->seen[$key])) {
            return false;
        }
        $this->seen[$key] = true;
        if (count($this->seen) > 4096) {
            $this->seen = array_slice($this->seen, -2048, null, true);
        }

        if (function_exists('\Swoole\Coroutine::create') && \Swoole\Coroutine::getCid() >= 0) {
            \Swoole\Coroutine::create(function () use ($match, $key): void {
                $ok = $this->writeWithRetry($match);
                if (!$ok) {
                    unset($this->seen[$key]);
                }
            });

            return true;
        }
        $this->writeWithRetry($match);

        return true;
    }

    /**
     * 带重试的同步写入（协程里执行；单测可直接调用验证退避/幂等）。
     *
     * @param array{room_code:string, started_at:int, ended_at:int, duration:int, relays:int, outcome:string, score:int, player_count:int, party:list<array<string, mixed>>, players:list<array<string, mixed>>} $match
     */
    public function writeWithRetry(array $match): bool
    {
        $lastError = '';
        for ($attempt = 1; $attempt <= self::RETRIES; $attempt++) {
            try {
                $written = $this->sink->write($match);
                $this->log('info', $written ? 'match recorded' : 'match already recorded', [
                    'code' => $match['room_code'],
                    'startedAt' => $match['started_at'],
                    'outcome' => $match['outcome'],
                    'attempt' => $attempt,
                ]);

                return true;
            } catch (\Throwable $e) {
                $lastError = $e->getMessage();
                if ($attempt < self::RETRIES) {
                    $delayMs = 200 * $attempt;
                    if (function_exists('\Swoole\Coroutine::getCid') && \Swoole\Coroutine::getCid() >= 0) {
                        \Swoole\Coroutine::sleep($delayMs / 1000.0);
                    } else {
                        usleep($delayMs * 1000);
                    }
                }
            }
        }
        $this->log('warning', 'match record failed', [
            'code' => $match['room_code'],
            'startedAt' => $match['started_at'],
            'error' => $lastError,
        ]);

        return false;
    }

    /**
     * 由房间 + 已接受的 result 组装落库行；非法时返回 null。
     *
     * @param array<string, mixed> $room
     * @param array<string, mixed> $result
     * @return array{room_code:string, started_at:int, ended_at:int, duration:int, relays:int, outcome:string, score:int, player_count:int, party:list<array<string, mixed>>, players:list<array<string, mixed>>}|null
     */
    public static function buildRow(array $room, array $result): ?array
    {
        $code = is_string($room['code'] ?? null) ? $room['code'] : '';
        $startedAt = is_int($room['startedAt'] ?? null) ? $room['startedAt'] : 0;
        $duration = is_int($result['duration'] ?? null) ? $result['duration'] : -1;
        $relays = is_int($result['relays'] ?? null) ? $result['relays'] : -1;
        $outcome = is_string($result['outcome'] ?? null) ? $result['outcome'] : '';
        $score = is_int($result['score'] ?? null) ? $result['score'] : 0;
        if ($code === '' || $startedAt <= 0 || $duration < 0 || $duration > 10800 || $relays < 0 || $relays > 3) {
            return null;
        }
        if (!in_array($outcome, ['win', 'fail', 'abort'], true)) {
            return null;
        }
        $party = [];
        $players = [];
        $roomPlayers = is_array($room['players'] ?? null) ? $room['players'] : [];
        $rawParty = is_array($result['party'] ?? null) ? $result['party'] : [];
        foreach ($rawParty as $row) {
            if (!is_array($row)) {
                continue;
            }
            $pid = is_string($row['pid'] ?? null) ? $row['pid'] : '';
            $name = is_string($row['name'] ?? null) ? $row['name'] : '';
            $kills = is_int($row['kills'] ?? null) ? max(0, $row['kills']) : 0;
            $revives = is_int($row['revives'] ?? null) ? max(0, $row['revives']) : 0;
            $uid = is_string($roomPlayers[$pid]['uid'] ?? null) ? (string) $roomPlayers[$pid]['uid'] : '';
            $party[] = ['pid' => $pid, 'name' => $name, 'kills' => $kills, 'revives' => $revives];
            $players[] = ['uid' => $uid, 'pid' => $pid, 'name' => $name, 'kills' => $kills, 'revives' => $revives];
        }
        $endedAt = is_int($room['endedAt'] ?? null) ? $room['endedAt'] : 0;

        return [
            'room_code' => $code,
            'started_at' => $startedAt,
            'ended_at' => $endedAt,
            'duration' => $duration,
            'relays' => $relays,
            'outcome' => $outcome,
            'score' => max(0, $score),
            'player_count' => count($party),
            'party' => $party,
            'players' => $players,
        ];
    }

    /**
     * @param array<string, mixed> $context
     */
    private function log(string $level, string $message, array $context): void
    {
        try {
            $this->logger ??= LoggerFactory::make('coop');
            $this->logger->log($level, $message, $context);
        } catch (\Throwable) {
            // 日志不可用不影响业务
        }
    }
}