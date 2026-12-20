<?php

declare(strict_types=1);

namespace App\Service\Coop;

/**
 * 结算落库的写入端抽象（AOT 友好：接口 + 显式实现，不做动态类名）。
 */
interface MatchSinkInterface
{
    /**
     * 幂等写入一局结算。返回 true=本次新写入，false=已存在（UNIQUE(room_code, started_at) 命中）。
     *
     * @param array{room_code:string, started_at:int, ended_at:int, duration:int, relays:int, outcome:string, score:int, player_count:int, party:list<array<string, mixed>>, players:list<array<string, mixed>>} $match
     */
    public function write(array $match): bool;
}