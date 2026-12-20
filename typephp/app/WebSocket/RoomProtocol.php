<?php

declare(strict_types=1);

namespace App\WebSocket;

use Config\Coop;

/**
 * Saltline 合作联机信封协议（纯函数，方便单测）。
 *
 * 信封：`{"t":"<type>", ...}`，`d` 为对服务端不透明的 payload。
 * 服务端只在信封上做「解析 → 校验 → 补 from/at → 转发」，不递归理解 payload，
 * 这样游戏协议迭代不需要重编 AOT 二进制（见后端对接方案 §4.3）。
 */
final class RoomProtocol
{
    /** 只有房主能发的透传/控制帧 */
    public const HOST_ONLY = ['snapshot', 'result', 'start', 'kick'];

    /** 房间控制帧（P1 起由 handler 处理后广播/改状态，不再当普通透传） */
    public const CONTROL = ['ready', 'start', 'kick', 'result'];

    /** 错误码（字符串，客户端按 code 分支） */
    public const ERR_BAD_REQUEST = 'bad_request';
    public const ERR_ROOM_NOT_FOUND = 'room_not_found';
    public const ERR_ROOM_FULL = 'room_full';
    public const ERR_ALREADY_JOINED = 'already_joined';
    public const ERR_NOT_JOINED = 'not_joined';
    public const ERR_FORBIDDEN = 'forbidden';
    public const ERR_FRAME_TOO_LARGE = 'frame_too_large';
    public const ERR_RATE_LIMITED = 'rate_limited';
    public const ERR_UNSUPPORTED = 'unsupported';
    public const ERR_DISABLED = 'disabled';
    public const ERR_INTERNAL = 'internal';
    public const ERR_BAD_STATE = 'bad_state';

    /**
     * 解析信封。不是合法 JSON、或缺少非空字符串 `t` 时返回 null。
     *
     * @return array<string, mixed>|null
     */
    public static function decode(string $raw): ?array
    {
        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return null;
        }
        $t = $decoded['t'] ?? null;
        if (!is_string($t) || $t === '') {
            return null;
        }

        return $decoded;
    }

    /**
     * @param array<string, mixed> $frame
     */
    public static function encode(array $frame): string
    {
        $json = json_encode($frame, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);

        return is_string($json) ? $json : '{"t":"error","code":"internal","msg":"encode failed"}';
    }

    /**
     * @param array<string, mixed> $frame
     */
    public static function type(array $frame): string
    {
        $t = $frame['t'] ?? null;

        return is_string($t) ? $t : '';
    }

    /**
     * @param array<string, mixed> $frame
     */
    public static function str(array $frame, string $key): string
    {
        $value = $frame[$key] ?? null;

        return is_string($value) ? $value : '';
    }

    /**
     * @param array<string, mixed> $frame
     */
    public static function intVal(array $frame, string $key, int $default = 0): int
    {
        $value = $frame[$key] ?? null;

        return is_int($value) ? $value : $default;
    }

    /**
     * @param array<string, mixed> $frame
     */
    public static function seq(array $frame): int
    {
        $seq = self::intVal($frame, 'seq', -1);

        return $seq >= 0 ? $seq : -1;
    }

    public static function isHostOnly(string $type): bool
    {
        return in_array($type, self::HOST_ONLY, true);
    }

    public static function isControl(string $type): bool
    {
        return in_array($type, self::CONTROL, true);
    }

    public static function error(string $code, string $msg, string $ref = ''): string
    {
        $frame = ['t' => 'error', 'code' => $code, 'msg' => $msg];
        if ($ref !== '') {
            $frame['ref'] = $ref;
        }

        return self::encode($frame);
    }

    /** 昵称清洗：去控制字符、去首尾空白、按字符数截断（UTF-8） */
    public static function cleanName(string $name, int $max = 0): string
    {
        $max = $max > 0 ? $max : Coop::NAME_MAX;
        $clean = preg_replace('/[\x00-\x1F\x7F]/u', '', $name);
        $clean = is_string($clean) ? trim($clean) : '';
        if ($clean === '') {
            return '';
        }
        if (function_exists('mb_substr')) {
            return mb_substr($clean, 0, $max, 'UTF-8');
        }

        return substr($clean, 0, $max);
    }

    /** 生成房间码：字符集去掉 0/O/1/I，避免口头/手输混淆 */
    public static function newRoomCode(int $len = 0): string
    {
        $len = $len > 0 ? $len : Coop::ROOM_CODE_LEN;
        $charset = Coop::ROOM_CODE_CHARSET;
        $max = strlen($charset) - 1;
        $code = '';
        for ($i = 0; $i < $len; $i++) {
            $code .= $charset[random_int(0, $max)];
        }

        return $code;
    }

    public static function nowMs(): int
    {
        return (int) round(microtime(true) * 1000);
    }
}