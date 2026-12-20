<?php

declare(strict_types=1);

namespace App\Game;

/**
 * ddz.* 命令入口（挂到 CommandMap，网关透传后在这里分发）。
 *
 * 只做参数清洗，游戏逻辑在 RoomService / Rules。
 */
final class DdzHandler
{
    public static function echo(string $uid, array $data, array $context): array
    {
        return ['data' => ['echo' => $data, 'server_time' => microtime(true)]];
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function create(string $uid, array $data, array $context): array
    {
        return RoomService::create($uid, self::name($data));
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function join(string $uid, array $data, array $context): array
    {
        $code = preg_replace('/[^0-9]/', '', (string) ($data['code'] ?? '')) ?? '';

        return RoomService::join($uid, self::name($data), $code);
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function leave(string $uid, array $data, array $context): array
    {
        return RoomService::leave($uid);
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function ready(string $uid, array $data, array $context): array
    {
        return RoomService::ready($uid, (bool) ($data['ready'] ?? false));
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function start(string $uid, array $data, array $context): array
    {
        return RoomService::start($uid);
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function bid(string $uid, array $data, array $context): array
    {
        $value = (int) ($data['value'] ?? 0);

        return RoomService::bid($uid, $value);
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function play(string $uid, array $data, array $context): array
    {
        $cards = $data['cards'] ?? [];
        if (!is_array($cards)) {
            return ['code' => RoomService::E_BAD_PATTERN, 'msg' => 'cards 必须是数组'];
        }
        $ids = [];
        foreach ($cards as $id) {
            if (is_int($id)) {
                $ids[] = $id;
            } elseif (is_numeric($id)) {
                $ids[] = (int) $id;
            }
        }

        return RoomService::play($uid, $ids, (int) ($data['seq'] ?? -1));
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function pass(string $uid, array $data, array $context): array
    {
        return RoomService::pass($uid, (int) ($data['seq'] ?? -1));
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function sync(string $uid, array $data, array $context): array
    {
        return RoomService::sync($uid);
    }

    /** 在线牌局列表（大厅）：只读，不含任何手牌 */
    public static function rooms(string $uid, array $data, array $context): array
    {
        return ['data' => RoomService::lobby($uid)];
    }

    /** 昵称：空则用「玩家+uid 后四位」 */
    private static function name(array $data): string
    {
        $name = trim((string) ($data['name'] ?? ''));

        return $name !== '' ? $name : '玩家' . substr((string) (crc32($name . microtime())), 0, 4);
    }
}
