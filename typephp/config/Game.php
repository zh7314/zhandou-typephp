<?php

declare(strict_types=1);

namespace Config;

/**
 * 斗地主玩法参数（app 业务代码直接引用，不进 Registry）。
 */
final class Game
{
    /** 房间 Redis TTL（秒），从最后一次写状态起算 */
    public const ROOM_TTL = 7200;

    /** 叫分思考时间（秒） */
    public const BID_SECONDS = 10;

    /** 出牌思考时间（秒） */
    public const TURN_SECONDS = 20;

    /** 连续超时多少次后转托管 */
    public const TIMEOUTS_TO_ROBOT = 2;

    /** 托管位（robot / 已离开）的思考时间（秒），要比真人短得多 */
    public const ROBOT_SECONDS = 1.2;

    /** 三家都不叫时的最大重发次数，超过则按牌力指定地主 */
    public const MAX_REDEAL = 5;

    /** 房间码长度 */
    public const ROOM_CODE_LEN = 6;

    /**
     * 空闲房回收阈值（秒）：等待中 / 已结算的房，这么久没有任何人推动就整间删掉。
     *
     * 为什么要这条：玩家直接关标签页时连接是靠自己过期才断的（半开连接可能拖很久），
     * 座位里还留着他的 uid，房间就会在「在线牌局」列表里一直挂着，直到 ROOM_TTL 两小时。
     */
    public const IDLE_ROOM_SECONDS = 600;

    /**
     * 「房里一个人都不在线」的宽限期（秒）。
     *
     * 不能一掉线就删：普通刷新（F5）也会先断 WS，页面回来要 1–3 秒，
     * 太急会把玩家自己正在用的房删掉，回来就找不到「继续」了。
     */
    public const OFFLINE_REAP_GRACE = 60;

    /** 昵称上限 */
    public const NAME_MAX = 16;
}
