<?php

declare(strict_types=1);

namespace App\Game;

/**
 * 斗地主牌编码（前后端唯一事实源）。
 *
 * 0-51  普通牌：id = rank * 4 + suit
 *       rank 0..12 → 3 4 5 6 7 8 9 10 J Q K A 2
 *       suit 0..3  → ♠ ♥ ♣ ♦（只影响显示，不影响大小）
 * 52    小王；53 大王
 */
final class Card
{
    public const JOKER_SMALL = 52;

    public const JOKER_BIG = 53;

    /** 三张顺子里允许的最大 rank（A=11；2 不能进顺/连对/飞机主体） */
    public const MAX_SEQUENCE_RANK = 11;

    /** @var array<int, string> */
    public const RANK_TEXT = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];

    /** @var array<int, string> */
    private const SUIT_TEXT = ['♠', '♥', '♣', '♦'];

    /** rank 0..12；王返回 13/14 */
    public static function rankOf(int $id): int
    {
        return $id >= self::JOKER_SMALL ? 13 + ($id - self::JOKER_SMALL) : intdiv($id, 4);
    }

    public static function isJoker(int $id): bool
    {
        return $id >= self::JOKER_SMALL;
    }

    /** @return list<int> 0..53 */
    public static function deck(): array
    {
        return range(0, 53);
    }

    public static function label(int $id): string
    {
        if ($id === self::JOKER_SMALL) {
            return '小王';
        }
        if ($id === self::JOKER_BIG) {
            return '大王';
        }

        return self::RANK_TEXT[self::rankOf($id)] . self::SUIT_TEXT[$id % 4];
    }

    /** @param list<int> $ids */
    public static function labels(array $ids): string
    {
        return implode(' ', array_map(self::label(...), $ids));
    }
}
