<?php

declare(strict_types=1);

namespace Config;

/**
 * Saltline 合作联机（Coop）配置。
 *
 * 与其它 `Config\*` 一样只用类常量（AOT 编译期折叠）；所有常量都必须在
 * `TypePhpSkeleton\Config\Registry` 登记，否则配置覆盖测试会红。
 *
 * 注意：常量名一律 UPPER_SNAKE，Registry 的键是 `coop.` + 全小写常量名。
 */
final class Coop
{
    /** 总开关：关闭后 /ws 的 coop 帧直接回 error，不影响斗地主 */
    public const ENABLED = true;

    /** 房间广播通道实现：swoole = ConnectionRegistry + WsRelay；gateway 留给后续接入 */
    public const TRANSPORT = 'swoole';

    /** 房间人数上限 */
    public const MAX_PLAYERS = 4;

    /** 单帧上限（字节），超限直接丢弃并计一次违规 */
    public const FRAME_MAX_BYTES = 2048;

    /** 上行令牌桶：每秒补充速率（含心跳） */
    public const RATE_PER_SEC = 40;

    /** 上行令牌桶：桶容量 */
    public const RATE_BURST = 80;

    /** 房间码长度 */
    public const ROOM_CODE_LEN = 4;

    /** 房间码字符集（去掉 0/O/1/I） */
    public const ROOM_CODE_CHARSET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

    /** 昵称最大长度（字符） */
    public const NAME_MAX = 32;

    /** 房间空闲 TTL（秒，Redis，P1 使用） */
    public const ROOM_TTL = 7200;

    /** 无帧超时（秒）：连续这么久没收到某玩家 frame → 广播 stale */
    public const STALE_SECONDS = 3.0;

    /** 无帧踢人（秒）：连续这么久没收到某玩家 frame → 踢出并广播 roster */
    public const STALE_KICK_SECONDS = 15.0;

    /** 全员离线宽限（秒）：刷新会先断后连，宽限内不回收房间 */
    public const OFFLINE_REAP_GRACE = 60;

    /** 空闲房间回收（秒）：P1 使用 */
    public const IDLE_ROOM_SECONDS = 600;

    /** Redis 键前缀：房间元数据 */
    public const ROOM_KEY_PREFIX = 'game:room:';

    /** Redis 键前缀：玩家当前房号（防一人多房） */
    public const UID_ROOM_PREFIX = 'game:uid:';

    /** Redis 键前缀：建房撞码锁 */
    public const CODE_LOCK_PREFIX = 'game:code:';

    /** Redis 键：存活房间码集合（sweep 扫描用） */
    public const ROOMS_INDEX_KEY = 'game:rooms';

    /** Redis 键前缀：房间读-判-写短锁（值为持有凭证） */
    public const LOCK_PREFIX = 'game:lock:';

    /** Redis 键前缀：每分钟指标哈希（game:metrics:{YmdHi}） */
    public const METRICS_PREFIX = 'game:metrics:';

    /** 指标键保留秒数 */
    public const METRICS_TTL = 3600;

    /** 持续超频（令牌桶连续耗尽）多久后踢出该连接（秒） */
    public const RATE_OVER_KICK_SECONDS = 5.0;
}