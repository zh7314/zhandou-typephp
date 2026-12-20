<?php

declare(strict_types=1);

namespace Tests\Support;

use App\Service\Coop\MatchSinkInterface;

/**
 * 内存结算落库（单测用）：记录写入行、可选前 N 次抛异常模拟 DB 抖动、按 room_code+started_at 幂等。
 */
final class MemoryMatchSink implements MatchSinkInterface
{
    /** @var list<array<string, mixed>> */
    public array $rows = [];

    /** 前 N 次 write 抛异常（验证重试） */
    public int $failTimes = 0;

    /** write 被调用总次数（含失败） */
    public int $calls = 0;

    public function write(array $match): bool
    {
        $this->calls++;
        if ($this->failTimes > 0) {
            $this->failTimes--;

            throw new \RuntimeException('simulated db failure');
        }
        $key = $match['room_code'] . ':' . $match['started_at'];
        foreach ($this->rows as $row) {
            if ($row['room_code'] . ':' . $row['started_at'] === $key) {
                return false;
            }
        }
        $this->rows[] = $match;

        return true;
    }
}