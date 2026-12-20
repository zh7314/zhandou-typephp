<?php

declare(strict_types=1);

namespace App\Game;

/**
 * 斗地主牌型判定（纯函数，无 IO，可单测）。
 *
 * pattern 结构：{type, rank, len, cards}
 * - type  single|pair|triple|triple1|triple2|straight|pairStraight|plane|plane1|plane2|four2|four2pair|bomb|rocket
 * - rank  主牌点数（比较用）；rocket 固定 99
 * - len   顺子/连对/飞机的连续段长度，其余 = 1
 */
final class Rules
{
    /**
     * 解析一手牌，非法返回 null。
     *
     * @param list<int> $ids
     * @return array{type: string, rank: int, len: int, cards: list<int>}|null
     */
    public static function parse(array $ids): ?array
    {
        $n = count($ids);
        if ($n === 0 || $n > 20) {
            return null;
        }
        foreach ($ids as $id) {
            if (!is_int($id) || $id < 0 || $id > 53) {
                return null;
            }
        }

        // 按点数统计
        $counts = array_fill(0, 15, 0); // rank 0..14（13=小王 14=大王）
        foreach ($ids as $id) {
            $counts[Card::rankOf($id)]++;
        }

        $jokers = $counts[13] + $counts[14];
        if ($n === 2 && $jokers === 2) {
            return ['type' => 'rocket', 'rank' => 99, 'len' => 1, 'cards' => $ids];
        }

        $quad = self::rankWith($counts, 4);
        $triple = self::rankWith($counts, 3);

        switch ($n) {
            case 1:
                return ['type' => 'single', 'rank' => self::soleRank($counts), 'len' => 1, 'cards' => $ids];
            case 2:
                $r = self::soleRank($counts);
                if ($r >= 0) {
                    return ['type' => 'pair', 'rank' => $r, 'len' => 1, 'cards' => $ids];
                }

                return null;
            case 3:
                if ($triple >= 0) {
                    return ['type' => 'triple', 'rank' => $triple, 'len' => 1, 'cards' => $ids];
                }

                return null;
            case 4:
                if ($quad >= 0) {
                    return ['type' => 'bomb', 'rank' => $quad, 'len' => 1, 'cards' => $ids];
                }
                if ($triple >= 0) {
                    return ['type' => 'triple1', 'rank' => $triple, 'len' => 1, 'cards' => $ids];
                }

                return null;
            case 5:
                if ($triple >= 0) {
                    $pair = self::rankWith($counts, 2);
                    if ($pair >= 0 && $pair !== $triple) {
                        return ['type' => 'triple2', 'rank' => $triple, 'len' => 1, 'cards' => $ids];
                    }
                }
                if (($p = self::parseStraight($counts, $n)) !== null) {
                    $p['cards'] = $ids;

                    return $p;
                }

                return null;
        }

        // 通用顺子（n>=5 全单连续）
        if (self::isAllDistinct($counts, $n) && ($p = self::parseStraight($counts, $n)) !== null) {
            $p['cards'] = $ids;

            return $p;
        }

        // 连对
        if ($n >= 6 && $n % 2 === 0 && ($p = self::parsePairStraight($counts, $n)) !== null) {
            $p['cards'] = $ids;

            return $p;
        }

        // 四带二（4+2 单） / 四带两对（4+2 对）
        if ($quad >= 0) {
            $rest = $counts;
            $rest[$quad] = 0;
            $restN = $n - 4;
            if ($restN === 2) {
                // 两张任意单牌（可成对）
                return ['type' => 'four2', 'rank' => $quad, 'len' => 1, 'cards' => $ids];
            }
            if ($restN === 4) {
                $pairs = 0;
                $ok = true;
                foreach ($rest as $c) {
                    if ($c === 0) {
                        continue;
                    }
                    if ($c === 2) {
                        $pairs++;
                    } else {
                        $ok = false;
                        break;
                    }
                }
                if ($ok && $pairs === 2) {
                    return ['type' => 'four2pair', 'rank' => $quad, 'len' => 1, 'cards' => $ids];
                }
            }
        }

        // 飞机 / 飞机带单 / 飞机带对
        return self::parsePlane($counts, $n, $ids);
    }

    /**
     * a 是否压过 b；b=null 表示自由出牌（任意合法牌型即可）。
     *
     * @param array{type: string, rank: int, len: int}|null $a
     * @param array{type: string, rank: int, len: int}|null $b
     */
    public static function beats(?array $a, ?array $b): bool
    {
        if ($a === null) {
            return false;
        }
        if ($b === null) {
            return true;
        }
        if ($a['type'] === 'rocket') {
            return true;
        }
        if ($b['type'] === 'rocket') {
            return false;
        }
        if ($a['type'] === 'bomb') {
            return $b['type'] !== 'bomb' || $a['rank'] > $b['rank'];
        }
        if ($b['type'] === 'bomb') {
            return false;
        }

        return $a['type'] === $b['type'] && $a['len'] === $b['len'] && $a['rank'] > $b['rank'];
    }

    /**
     * 自动出牌（超时托管 / 机器人）：能过就过，自由出牌出最小单张。
     *
     * @param list<int> $hand
     * @return list<int> 出的牌；空数组 = 不出
     */
    public static function autoAct(array $hand, ?array $last): array
    {
        if ($last !== null) {
            return []; // 有人压着，托管直接过
        }
        if ($hand === []) {
            return [];
        }
        $sorted = $hand;
        usort($sorted, static fn (int $x, int $y): int => Card::rankOf($x) <=> Card::rankOf($y));

        // 优先出最小单张；若手里只剩对子/三张结构也照出最小那张
        return [$sorted[0]];
    }

    /* ------------------------------------------------------------------ */

    /** @param list<int> $counts */
    private static function rankWith(array $counts, int $want): int
    {
        foreach ($counts as $rank => $c) {
            if ($c === $want) {
                return $rank;
            }
        }

        return -1;
    }

    /** @param list<int> $counts 全部牌同为一点数时返回该点数，否则 -1 */
    private static function soleRank(array $counts): int
    {
        $rank = -1;
        foreach ($counts as $r => $c) {
            if ($c === 0) {
                continue;
            }
            if ($rank >= 0) {
                return -1;
            }
            $rank = $r;
        }

        return $rank;
    }

    /** @param list<int> $counts */
    private static function isAllDistinct(array $counts, int $n): bool
    {
        $kinds = 0;
        foreach ($counts as $c) {
            if ($c === 0) {
                continue;
            }
            if ($c !== 1) {
                return false;
            }
            $kinds++;
        }

        return $kinds === $n;
    }

    /**
     * 顺子：>=5 张连续单张，最高 rank <= A（2 不允许）。
     *
     * @param list<int> $counts
     * @return array{type: string, rank: int, len: int}|null
     */
    private static function parseStraight(array $counts, int $n): ?array
    {
        if ($n < 5) {
            return null;
        }
        $min = -1;
        $max = -1;
        for ($r = 0; $r <= Card::MAX_SEQUENCE_RANK; $r++) {
            if ($counts[$r] === 1) {
                if ($min < 0) {
                    $min = $r;
                }
                $max = $r;
            } elseif ($counts[$r] !== 0) {
                return null;
            }
        }
        // 高段（2/王）必须为空
        for ($r = Card::MAX_SEQUENCE_RANK + 1; $r <= 14; $r++) {
            if ($counts[$r] !== 0) {
                return null;
            }
        }
        if ($min < 0 || $max - $min + 1 !== $n) {
            return null;
        }

        return ['type' => 'straight', 'rank' => $max, 'len' => $n];
    }

    /**
     * 连对：>=3 组连续对子。
     *
     * @param list<int> $counts
     * @return array{type: string, rank: int, len: int}|null
     */
    private static function parsePairStraight(array $counts, int $n): ?array
    {
        $pairs = intdiv($n, 2);
        if ($pairs < 3) {
            return null;
        }
        for ($r = 0; $r <= 14; $r++) {
            if ($counts[$r] !== 0 && $counts[$r] !== 2) {
                return null;
            }
        }
        // 找到最低的连续 pairs 组，且整体必须恰好连续
        $min = -1;
        $max = -1;
        for ($r = 0; $r <= Card::MAX_SEQUENCE_RANK; $r++) {
            if ($counts[$r] === 2) {
                if ($min < 0) {
                    $min = $r;
                }
                $max = $r;
            }
        }
        for ($r = Card::MAX_SEQUENCE_RANK + 1; $r <= 14; $r++) {
            if ($counts[$r] !== 0) {
                return null;
            }
        }
        if ($min < 0 || $max - $min + 1 !== $pairs) {
            return null;
        }

        return ['type' => 'pairStraight', 'rank' => $max, 'len' => $pairs];
    }

    /**
     * 飞机：>=2 组连续三张；可带 k 张单（plane1）或 k 个对（plane2）。
     *
     * @param list<int> $counts
     * @param list<int> $ids
     * @return array{type: string, rank: int, len: int, cards: list<int>}|null
     */
    private static function parsePlane(array $counts, int $n, array $ids): ?array
    {
        for ($k = 2; $k <= 6; $k++) {
            if ($n !== 3 * $k && $n !== 4 * $k && $n !== 5 * $k) {
                continue;
            }
            // 枚举起点：k 组连续三张（2 不参与）
            for ($start = 0; $start + $k - 1 <= Card::MAX_SEQUENCE_RANK; $start++) {
                $ok = true;
                for ($r = $start; $r < $start + $k; $r++) {
                    if ($counts[$r] < 3) {
                        $ok = false;
                        break;
                    }
                }
                if (!$ok) {
                    continue;
                }

                $rest = $counts;
                for ($r = $start; $r < $start + $k; $r++) {
                    $rest[$r] -= 3;
                }
                $restN = $n - 3 * $k;

                if ($restN === 0) {
                    return ['type' => 'plane', 'rank' => $start + $k - 1, 'len' => $k, 'cards' => $ids];
                }
                if ($restN === $k) {
                    // 带单：剩余为 k 张任意单牌（每点数剩余 <=2）
                    $clean = true;
                    foreach ($rest as $c) {
                        if ($c > 2) {
                            $clean = false;
                            break;
                        }
                    }
                    if ($clean) {
                        return ['type' => 'plane1', 'rank' => $start + $k - 1, 'len' => $k, 'cards' => $ids];
                    }
                }
                if ($restN === 2 * $k) {
                    // 带对：剩余必须恰好 k 个对子
                    $pairs = 0;
                    $clean = true;
                    foreach ($rest as $c) {
                        if ($c === 0) {
                            continue;
                        }
                        if ($c === 2) {
                            $pairs++;
                        } else {
                            $clean = false;
                            break;
                        }
                    }
                    if ($clean && $pairs === $k) {
                        return ['type' => 'plane2', 'rank' => $start + $k - 1, 'len' => $k, 'cards' => $ids];
                    }
                }
            }
        }

        return null;
    }
}
