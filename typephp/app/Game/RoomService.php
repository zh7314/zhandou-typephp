<?php

declare(strict_types=1);

namespace App\Game;

use Config\Game;
use TypePhpSkeleton\Push\PushClient;
use TypePhpSkeleton\Redis\Redis;
use TypePhpSkeleton\Server\Connection\RegistryHolder;
use TypePhpSkeleton\Socket\Protocol\Command;
use TypePhpSkeleton\Socket\Protocol\Frame;

/**
 * 斗地主房间服务：建房 / 叫分 / 出牌 / 结算 / 超时托管。
 *
 * 约束：
 * - 状态全在 Redis，纯内存计算（网关内部回调超时 1s，禁止碰 MySQL）；
 * - 所有写操作走 RoomStore::lock 短锁，广播在锁外做；
 * - version 单调递增，客户端动作必须带自己看到的 seq，否则 40328。
 */
final class RoomService
{
    /* ---------------- 错误码（App\Game 专用段，避开 IM 的 40301-40315） ---------------- */

    public const E_ROOM_GONE = 40320;

    public const E_ROOM_FULL = 40321;

    public const E_NOT_IN_ROOM = 40322;

    public const E_STARTED = 40323;

    public const E_NOT_TURN = 40324;

    public const E_BAD_PATTERN = 40325;

    public const E_NOT_BEAT = 40326;

    public const E_NO_CARDS = 40327;

    public const E_STALE = 40328;

    public const E_BAD_STATE = 40329;

    public const E_BAD_BID = 40330;

    private const ERRORS = [
        self::E_ROOM_GONE => '房间不存在或已解散',
        self::E_ROOM_FULL => '房间已满（3 人）',
        self::E_NOT_IN_ROOM => '你不在这个房间',
        self::E_STARTED => '对局已开始，不能加入',
        self::E_NOT_TURN => '未到你的回合',
        self::E_BAD_PATTERN => '牌型不合法',
        self::E_NOT_BEAT => '管不上上家的牌',
        self::E_NO_CARDS => '手里没有这些牌',
        self::E_STALE => '牌局已更新，请重新同步',
        self::E_BAD_STATE => '当前状态不允许该操作',
        self::E_BAD_BID => '叫分不合法',
    ];

    private const AVATARS = ['🀄', '🌿', '🎋'];

    private const SEAT_NAMES = ['东', '南', '西'];

    /** 进程内复用：publicRoom 每个座位都要查一次在线，fromConfig() 每次都重建客户端太浪费 */
    private static ?PushClient $push = null;

    /* ---------------- 命令入口 ---------------- */

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function create(string $uid, string $name): array
    {
        // uid 级锁：同一账号并发点两次建房会各建一间，后写 locate 的把前一个变成孤儿房间
        $utoken = RoomStore::lockUser($uid);
        if ($utoken === null) {
            return self::err(self::E_STALE, '操作冲突，请稍候重试');
        }
        try {
            $loc = RoomStore::locate($uid);
            if ($loc !== null) {
                return self::reenter($uid, $loc);
            }

            $code = RoomStore::newCode();
            $room = self::blankRoom($code);
            $room['owner'] = $uid;
            $room['seats'][0] = self::seat($uid, $name, 0);
            RoomStore::saveRoom($room);
            RoomStore::setLocate($uid, $code, 0);
            self::pushRoom($room);

            return ['data' => self::publicRoom($room)];
        } finally {
            RoomStore::unlockUser($uid, $utoken);
        }
    }

    /** @return array{data?: array<string, mixed>, code?: int, msg?: string} */
    public static function join(string $uid, string $name, string $code): array
    {
        // 先进 uid 锁再进房间锁：所有路径都按这个顺序，不会形成环
        $utoken = RoomStore::lockUser($uid);
        if ($utoken === null) {
            return self::err(self::E_STALE, '操作冲突，请稍候重试');
        }
        try {
            $loc = RoomStore::locate($uid);
            if ($loc !== null) {
                return self::reenter($uid, $loc);
            }

            if (RoomStore::loadRoom($code) === null) {
                return self::err(self::E_ROOM_GONE);
            }
            $token = RoomStore::lock($code);
            if ($token === null) {
                return self::err(self::E_STALE, '操作冲突，请稍候重试');
            }
            $started = false;
            $room = null;
            try {
                // 锁内复查：拿房间锁之前，这个人可能已经被并发请求拉进/拉出了别的房间
                $again = RoomStore::locate($uid);
                if ($again !== null) {
                    return self::reenter($uid, $again);
                }

                $room = RoomStore::loadRoom($code);
                if ($room === null) {
                    return self::err(self::E_ROOM_GONE);
                }
                if ($room['phase'] !== 'waiting') {
                    return self::err(self::E_STARTED);
                }
                $seat = self::freeSeat($room);
                if ($seat < 0) {
                    return self::err(self::E_ROOM_FULL);
                }

                $room['seats'][$seat] = self::seat($uid, $name, $seat);
                RoomStore::saveRoom($room);
                RoomStore::setLocate($uid, $code, $seat);

                // 大厅流程：第三人入座即开局，不等准备也不等房主点开始
                if (self::occupiedCount($room) === 3) {
                    $room = self::beginRound($room);
                    $started = true;
                }
            } finally {
                RoomStore::unlock($code, $token);
            }
            if ($room === null) {
                return self::err(self::E_ROOM_GONE);
            }
            if (!$started) {
                self::pushRoom($room);
            }

            return ['data' => self::publicRoom($room)];
        } finally {
            RoomStore::unlockUser($uid, $utoken);
        }
    }

    public static function leave(string $uid): array
    {
        // 原来这里完全没有锁：两人同时退房、或退房与 sweep 撞车，会把房间快照写回旧版本
        $utoken = RoomStore::lockUser($uid);
        if ($utoken === null) {
            return self::err(self::E_STALE, '操作冲突，请稍候重试');
        }
        try {
            $loc = RoomStore::locate($uid);
            if ($loc === null) {
                RoomStore::clearLocate($uid);

                return ['data' => ['left' => true]];
            }

            $code = $loc['code'];
            $token = RoomStore::lock($code);
            if ($token === null) {
                return self::err(self::E_STALE, '操作冲突，请稍候重试');
            }
            $room = null;
            try {
                $room = RoomStore::loadRoom($code);
                $seat = $loc['seat'];
                if ($room !== null && $seat >= 0 && $seat < 3) {
                    if ($room['phase'] === 'waiting') {
                        $room['seats'][$seat] = ['uid' => '', 'name' => '', 'ready' => false, 'robot' => false, 'timeouts' => 0];
                        if ($room['owner'] === $uid) {
                            $next = self::firstOccupied($room);
                            $room['owner'] = $next >= 0 ? $room['seats'][$next]['uid'] : '';
                        }
                    } else {
                        // 对局中途离开：转托管，人不再回到该房间
                        $room['seats'][$seat]['robot'] = true;
                        $room['seats'][$seat]['name'] = $room['seats'][$seat]['name'] . '(离开)';
                    }
                    RoomStore::saveRoom($room);
                }
            } finally {
                RoomStore::unlock($code, $token);
            }

            // 广播与收尾都在锁外；locate 最后摘，后面的 ddz.sync 才不会把这个人再拉回房间
            RoomStore::clearLocate($uid);
            if ($room !== null) {
                self::pushRoom($room);
                if (self::occupiedCount($room) === 0) {
                    self::closeRoom($room['code'], '房主解散');
                }
            }

            return ['data' => ['left' => true]];
        } finally {
            RoomStore::unlockUser($uid, $utoken);
        }
    }

    public static function ready(string $uid, bool $ready): array
    {
        $room = self::roomOf($uid, $seat);
        if ($room === null) {
            return self::err(self::E_NOT_IN_ROOM);
        }
        $token = RoomStore::lock($room['code']);
        if ($token === null) {
            return self::err(self::E_STALE, '操作冲突，请稍候重试');
        }
        $started = false;
        try {
            $room = RoomStore::loadRoom($room['code']);
            if ($room === null) {
                return self::err(self::E_ROOM_GONE);
            }
            if (!in_array($room['phase'], ['waiting', 'over'], true)) {
                return self::err(self::E_BAD_STATE);
            }
            $room['seats'][$seat]['ready'] = $ready;
            RoomStore::saveRoom($room);

            // 大厅流程：满员且全员准备，直接开局（第二局起走这里）
            if ($ready && self::occupiedCount($room) === 3 && self::allReady($room)) {
                $room = self::beginRound($room);
                $started = true;
            }
        } finally {
            RoomStore::unlock($room['code'], $token);
        }
        if (!$started) {
            self::pushRoom($room);
        }

        return ['data' => self::publicRoom($room)];
    }

    /**
     * 在线牌局列表（大厅）：等待中的排前面，进行中的排后面。
     *
     * @return array{rooms: list<array<string, mixed>>}
     */
    public static function lobby(string $uid = ''): array
    {
        $list = [];
        foreach (RoomStore::activeRooms() as $code) {
            $room = RoomStore::loadRoom($code);
            if ($room === null) {
                RoomStore::forget($code); // 键已过期，顺手清索引
                continue;
            }

            $seats = [];
            $occupied = 0;
            $online = 0;
            // 「这间房里还有我的座位」：前端据此把进行中的房标成「继续」，
            // 否则刷新页面后既进不去（进行中不给加入）又退不掉，只能干等房间过期。
            $mine = false;
            for ($i = 0; $i < 3; $i++) {
                $s = $room['seats'][$i] ?? [];
                $suid = (string) ($s['uid'] ?? '');
                if ($suid !== '') {
                    $occupied++;
                }
                if ($uid !== '' && $suid === $uid) {
                    $mine = true;
                }
                $seatOnline = $suid !== '' && self::isOnline($suid);
                if ($seatOnline) {
                    $online++;
                }
                $seats[] = [
                    'seat' => $i,
                    'name' => $suid === '' ? '' : (string) ($s['name'] ?? ''),
                    'ready' => (bool) ($s['ready'] ?? false),
                    'robot' => (bool) ($s['robot'] ?? false),
                    'online' => $seatOnline,
                ];
            }

            if ($online === 0) {
                continue; // 全场都掉线：不展示僵尸房，靠 ROOM_TTL 自然回收
            }

            $phase = (string) $room['phase'];
            if ($phase === 'over' && !$mine) {
                continue; // 已结算的房只对房里的人可见：他们要「再来一局」，别人进去也没意义
            }
            $list[] = [
                'code' => $code,
                'phase' => $phase,
                'occupied' => $occupied,
                'capacity' => 3,
                'joinable' => $phase === 'waiting' && $occupied < 3,
                'owner' => (string) ($room['owner'] ?? ''),
                'mine' => $mine,
                'seats' => $seats,
                'version' => (int) ($room['version'] ?? 0),
            ];
        }

        usort($list, static function (array $a, array $b): int {
            $ra = $a['phase'] === 'waiting' ? 0 : 1;
            $rb = $b['phase'] === 'waiting' ? 0 : 1;
            if ($ra !== $rb) {
                return $ra <=> $rb;
            }

            return strcmp((string) $a['code'], (string) $b['code']);
        });

        return ['rooms' => $list];
    }

    public static function start(string $uid): array
    {
        $room = self::roomOf($uid, $seat);
        if ($room === null) {
            return self::err(self::E_NOT_IN_ROOM);
        }
        if ($room['owner'] !== $uid) {
            return self::err(self::E_BAD_STATE, '只有房主能开局');
        }
        if (!in_array($room['phase'], ['waiting', 'over'], true)) {
            return self::err(self::E_BAD_STATE, '牌局已在进行');
        }
        $token = RoomStore::lock($room['code']);
        if ($token === null) {
            return self::err(self::E_STALE, '操作冲突，请稍候重试');
        }
        try {
            $room = RoomStore::loadRoom($room['code']);
            if ($room === null) {
                return self::err(self::E_ROOM_GONE);
            }
            if (self::occupiedCount($room) !== 3) {
                return self::err(self::E_BAD_STATE, '人数未满 3 人');
            }
            if (!self::allReady($room)) {
                return self::err(self::E_BAD_STATE, '还有玩家未准备');
            }
            $room = self::beginRound($room);
        } finally {
            RoomStore::unlock($room['code'], $token);
        }

        return ['data' => self::publicRoom($room)];
    }

    public static function bid(string $uid, int $value): array
    {
        return self::lockedAct($uid, static function (array $room, int $seat) use ($value): array {
            if ($room['phase'] !== 'bidding') {
                return self::err(self::E_BAD_STATE);
            }
            if ($room['turn'] !== $seat) {
                return self::err(self::E_NOT_TURN);
            }
            if ($value < 0 || $value > 3 || ($value > 0 && $value <= $room['bid']['current'])) {
                return self::err(self::E_BAD_BID);
            }

            $room['bid']['acted'][$seat] = true;
            if ($value > $room['bid']['current']) {
                $room['bid']['current'] = $value;
                $room['bid']['holder'] = $seat;
            }

            self::pushToAll($room['code'], 'ddz.bid.played', [
                'seat' => $seat,
                'value' => $value,
                'current' => $room['bid']['current'],
                'holder' => $room['bid']['holder'],
            ]);

            return self::afterBidActed($room) ?? ['data' => ['version' => (int) $room['version']]];
        });
    }

    /** @param list<int> $cards */
    public static function play(string $uid, array $cards, int $seq): array
    {
        return self::lockedAct($uid, static function (array $room, int $seat) use ($cards, $seq): array {
            if ($room['phase'] !== 'playing') {
                return self::err(self::E_BAD_STATE);
            }
            if ($room['turn'] !== $seat) {
                return self::err(self::E_NOT_TURN);
            }
            if ($seq !== (int) $room['version']) {
                return self::err(self::E_STALE);
            }

            $hand = RoomStore::loadHand($room['code'], $seat);
            foreach ($cards as $id) {
                $pos = array_search($id, $hand, true);
                if ($pos === false) {
                    return self::err(self::E_NO_CARDS);
                }
                unset($hand[$pos]);
            }

            $pattern = Rules::parse($cards);
            if ($pattern === null) {
                return self::err(self::E_BAD_PATTERN);
            }
            $mustBeat = $room['last'] !== null && $room['last']['seat'] !== $seat;
            if ($mustBeat && !Rules::beats($pattern, $room['last']['pattern'])) {
                return self::err(self::E_NOT_BEAT);
            }

            RoomStore::saveHand($room['code'], $seat, array_values($hand));
            $room['last'] = ['seat' => $seat, 'cards' => array_values($cards), 'pattern' => [
                'type' => $pattern['type'], 'rank' => $pattern['rank'], 'len' => $pattern['len'],
            ]];
            $room['passStreak'] = 0;
            $room['version']++;
            if ($pattern['type'] === 'bomb' || $pattern['type'] === 'rocket') {
                $room['bombCount']++;
            }
            RoomStore::saveRoom($room);

            $remain = count($hand);
            self::pushToAll($room['code'], 'ddz.played', [
                'seat' => $seat,
                'cards' => array_values($cards),
                'pattern' => $pattern,
                'remain' => $remain,
                'version' => $room['version'],
            ]);

            if ($remain === 0) {
                self::settle($room, $seat);

                return ['data' => ['version' => $room['version']]];
            }

            self::advanceTurn($room, ($seat + 1) % 3);

            return ['data' => ['version' => $room['version']]];
        });
    }

    public static function pass(string $uid, int $seq): array
    {
        return self::lockedAct($uid, static function (array $room, int $seat) use ($seq): array {
            if ($room['phase'] !== 'playing') {
                return self::err(self::E_BAD_STATE);
            }
            if ($room['turn'] !== $seat) {
                return self::err(self::E_NOT_TURN);
            }
            if ($seq !== (int) $room['version']) {
                return self::err(self::E_STALE);
            }
            if ($room['last'] === null || $room['last']['seat'] === $seat) {
                return self::err(self::E_BAD_STATE, '轮到你领出，必须出牌');
            }

            $room['passStreak']++;
            $room['version']++;
            self::pushToAll($room['code'], 'ddz.passed', ['seat' => $seat, 'version' => $room['version']]);

            if ($room['passStreak'] >= 2) {
                // 两家都不要：最后出牌的人重新领出（必须同步更新 room.turn，否则领出者出牌会被 40324 拒绝）
                $leader = $room['last']['seat'];
                $room['last'] = null;
                $room['passStreak'] = 0;
                self::saveAndTurn($room, $leader, true);
            } else {
                RoomStore::saveRoom($room);
                self::advanceTurn($room, ($seat + 1) % 3);
            }

            return ['data' => ['version' => $room['version']]];
        });
    }

    /** 重连同步：返回全量公共状态 + 自己手牌 */
    public static function sync(string $uid): array
    {
        $loc = RoomStore::locate($uid);
        if ($loc === null) {
            return ['data' => ['room' => null]];
        }
        $room = RoomStore::loadRoom($loc['code']);
        if ($room === null) {
            RoomStore::clearLocate($uid);

            return ['data' => ['room' => null]];
        }
        $hand = $room['phase'] === 'waiting' ? [] : RoomStore::loadHand($room['code'], $loc['seat']);

        return ['data' => [
            'room' => self::publicRoom($room),
            'hand' => $hand,
            'deadline' => $room['deadline'] ?? 0,
            'server_time' => microtime(true),
        ]];
    }

    /* ---------------- 超时托管 ----------------
     *
     * sweepExpired() 每秒跑一次，干两件事：
     * 1. 对局中（bidding/playing）到点没动作 → 托管代打；
     * 2. 等待中/已结算的房长时间没人推进 → 整间回收，见 reapIdleRoom()。
     */

    /** 房里还有没有在线的真人（robot/空座不算） */
    private static function anySeatOnline(array $room): bool
    {
        foreach ($room['seats'] as $seat) {
            $uid = (string) ($seat['uid'] ?? '');
            if ($uid !== '' && self::isOnline($uid)) {
                return true;
            }
        }

        return false;
    }

    /** 回收一间空闲房：清座位 locate、删房间键与手牌、通知房里还连着的人 */
    private static function reapIdleRoom(string $code): void
    {
        $token = RoomStore::lock($code);
        if ($token === null) {
            return;
        }
        try {
            $room = RoomStore::loadRoom($code);
            if ($room === null) {
                RoomStore::forget($code);

                return;
            }
            if (in_array($room['phase'], ['bidding', 'playing'], true)) {
                return; // 锁内复查：这期间开局了就不动
            }
            self::pushToAll($code, 'ddz.room.closed', ['reason' => '房间长时间未开局，已回收']);
            foreach ($room['seats'] as $seat) {
                $uid = (string) ($seat['uid'] ?? '');
                if ($uid !== '') {
                    RoomStore::clearLocate($uid);
                }
            }
            RoomStore::removeRoom($code);
        } finally {
            RoomStore::unlock($code, $token);
        }
    }

    public static function sweepExpired(): void
    {
        $now = microtime(true);
        foreach (RoomStore::activeRooms() as $code) {
            $room = RoomStore::loadRoom($code);
            if ($room === null) {
                RoomStore::forget($code); // 房间键已过期，清掉索引里的死码
                continue;
            }
            if (!in_array($room['phase'], ['bidding', 'playing'], true)) {
                // 等待中 / 已结算的房：没人推进就回收。
                // 否则关掉浏览器（或半开连接一直不掉）留下的空房会在列表里堆到 ROOM_TTL（2h）。
                // 老房间（改造前建的，没有 touchedAt 字段）用 TTL 反推房龄兜底，
                // 这样以前留下的空房也能被回收，而不是死等 ROOM_TTL。
                $idle = isset($room['touchedAt'])
                    ? $now - (float) $room['touchedAt']
                    : RoomStore::ageSeconds($code);
                // 空闲够久 → 回收；或者全员离线且过了宽限期（刷新页面会先断一下 WS，别误删）
                if ($idle > Game::IDLE_ROOM_SECONDS
                    || ($idle > Game::OFFLINE_REAP_GRACE && !self::anySeatOnline($room))) {
                    self::reapIdleRoom($code);
                }
                continue;
            }
            if ((float) ($room['deadline'] ?? 0) > $now) {
                continue;
            }
            $token = RoomStore::lock($code);
            if ($token === null) {
                continue;
            }
            try {
                $room = RoomStore::loadRoom($code);
                if ($room === null || !in_array($room['phase'], ['bidding', 'playing'], true)
                    || (float) ($room['deadline'] ?? 0) > microtime(true)) {
                    continue;
                }
                $seat = (int) $room['turn'];
                $room['seats'][$seat]['timeouts'] = (int) $room['seats'][$seat]['timeouts'] + 1;
                if ($room['seats'][$seat]['timeouts'] >= Game::TIMEOUTS_TO_ROBOT) {
                    $room['seats'][$seat]['robot'] = true;
                }

                if ($room['phase'] === 'bidding') {
                    $room['bid']['acted'][$seat] = true;
                    self::pushToAll($code, 'ddz.bid.played', [
                        'seat' => $seat, 'value' => 0, 'current' => $room['bid']['current'], 'holder' => $room['bid']['holder'],
                    ]);
                    self::afterBidActed($room);
                } else {
                    $hand = RoomStore::loadHand($code, $seat);
                    $mustLead = $room['last'] === null || $room['last']['seat'] === $seat;
                    $cards = Rules::autoAct($hand, $mustLead ? null : $room['last']['pattern']);
                    if ($cards === []) {
                        $room['passStreak']++;
                        $room['version']++;
                        self::pushToAll($code, 'ddz.passed', ['seat' => $seat, 'version' => $room['version']]);
                        if ($room['passStreak'] >= 2) {
                            $leader = $room['last']['seat'];
                            $room['last'] = null;
                            $room['passStreak'] = 0;
                            self::saveAndTurn($room, $leader, true);
                        } else {
                            self::saveAndTurn($room, ($seat + 1) % 3);
                        }
                    } else {
                        foreach ($cards as $id) {
                            $pos = array_search($id, $hand, true);
                            if ($pos !== false) {
                                unset($hand[$pos]);
                            }
                        }
                        $pattern = Rules::parse($cards) ?? ['type' => 'single', 'rank' => 0, 'len' => 1, 'cards' => $cards];
                        RoomStore::saveHand($code, $seat, array_values($hand));
                        $room['last'] = ['seat' => $seat, 'cards' => array_values($cards), 'pattern' => [
                            'type' => $pattern['type'], 'rank' => $pattern['rank'], 'len' => $pattern['len'],
                        ]];
                        $room['passStreak'] = 0;
                        $room['version']++;
                        if ($pattern['type'] === 'bomb' || $pattern['type'] === 'rocket') {
                            $room['bombCount']++;
                        }
                        $remain = count($hand);
                        self::pushToAll($code, 'ddz.played', [
                            'seat' => $seat, 'cards' => array_values($cards), 'pattern' => $pattern,
                            'remain' => $remain, 'version' => $room['version'],
                        ]);
                        if ($remain === 0) {
                            self::settle($room, $seat);
                        } else {
                            self::saveAndTurn($room, ($seat + 1) % 3);
                        }
                    }
                }
            } finally {
                RoomStore::unlock($code, $token);
            }
        }
    }

    /* ---------------- 内部流程 ---------------- */

    /**
     * @param array<string, mixed> $room
     * @return array{data: array<string, mixed>}|null null = 叫分未结束，调用方保存并推下一轮
     */
    private static function afterBidActed(array $room): ?array
    {
        $allActed = !in_array(false, $room['bid']['acted'], true);
        if (!$allActed) {
            $next = self::nextOccupied($room, $room['turn']);
            $room['turn'] = $next;
            self::saveAndTurn($room); // 推 ddz.bid.turn

            return null;
        }

        $holder = (int) $room['bid']['holder'];
        if ($holder < 0 || $room['bid']['current'] === 0) {
            // 三家都不叫：重发或按牌力指定
            if ($room['redealCount'] >= Game::MAX_REDEAL) {
                $holder = self::strongestSeat($room);
            } else {
                $room['redealCount']++;
                self::pushToAll($room['code'], 'ddz.redeal', ['round' => $room['redealCount']]);
                $room = self::beginRound($room);

                return ['data' => self::publicRoom($room)];
            }
        }

        self::assignLandlord($room, $holder);

        return ['data' => self::publicRoom($room)];
    }

    /** @param array<string, mixed> $room */
    private static function assignLandlord(array $room, int $holder): void
    {
        $room['landlord'] = $holder;
        $room['multiplier'] = max(1, (int) $room['bid']['current']);
        $bottom = $room['bottom'];
        $hand = array_merge(RoomStore::loadHand($room['code'], $holder), $bottom);
        RoomStore::saveHand($room['code'], $holder, $hand);
        $room['phase'] = 'playing';
        $room['turn'] = $holder;
        $room['last'] = null;
        $room['passStreak'] = 0;
        $room['version']++;
        // 换阶段必须重算 deadline：这里原来沿用「叫分」那个时间戳（早就过期了），
        // sweepExpired 下一秒就把地主的牌自动打出去——表现就是"我还没点出牌，牌自己飞出去了"。
        $room['deadline'] = microtime(true) + self::thinkSeconds($room, $holder);
        RoomStore::saveRoom($room);

        self::pushToAll($room['code'], 'ddz.bid.result', [
            'landlord' => $holder,
            'bottom' => $bottom,
            'multiplier' => $room['multiplier'],
            'version' => $room['version'],
        ]);
        self::turnPush($room, $holder, false);
    }

    /** 这一家该等多久：托管位用短思考时间，真人按阶段取叫分/出牌时长 */
    private static function thinkSeconds(array $room, int $seat): float
    {
        $next = $room['seats'][$seat] ?? null;
        $robot = $next === null
            || ($next['uid'] ?? '') === ''
            || (bool) ($next['robot'] ?? false);
        if ($robot) {
            return Game::ROBOT_SECONDS;
        }

        return $room['phase'] === 'bidding' ? Game::BID_SECONDS : Game::TURN_SECONDS;
    }

    /** @param array<string, mixed> $room */
    private static function beginRound(array $room): array
    {
        $deck = Card::deck();
        shuffle($deck);
        $bottom = array_splice($deck, 51, 3);

        for ($seat = 0; $seat < 3; $seat++) {
            RoomStore::saveHand($room['code'], $seat, array_slice($deck, $seat * 17, 17));
            $room['seats'][$seat]['ready'] = false;
            $room['seats'][$seat]['timeouts'] = 0;
            $room['seats'][$seat]['robot'] = false;
        }

        $room['phase'] = 'bidding';
        $room['landlord'] = -1;
        $room['redealCount'] = 0;
        $room['turn'] = random_int(0, 2);
        $room['bid'] = ['first' => $room['turn'], 'current' => 0, 'holder' => -1, 'acted' => [false, false, false]];
        $room['bottom'] = $bottom;
        $room['last'] = null;
        $room['passStreak'] = 0;
        $room['multiplier'] = 1;
        $room['bombCount'] = 0;
        $room['version']++;
        // 第一家可能正好是托管位，同样别按真人 10s 等
        $room['deadline'] = microtime(true) + self::thinkSeconds($room, (int) $room['turn']);
        RoomStore::saveRoom($room);

        // 发牌：每人只收自己的手牌
        $first = $room['turn'];
        for ($seat = 0; $seat < 3; $seat++) {
            $uid = $room['seats'][$seat]['uid'];
            if ($uid === '') {
                continue;
            }
            self::push($uid, 'ddz.game.start', [
                'code' => $room['code'],
                'seat' => $seat,
                'hand' => RoomStore::loadHand($room['code'], $seat),
                'first' => $first,
                'deadline' => $room['deadline'],
                'server_time' => microtime(true),
            ]);
        }
        self::pushRoom($room);
        self::bidTurnPush($room);

        return $room;
    }

    /** @param array<string, mixed> $room */
    private static function advanceTurn(array $room, int $seat): void
    {
        $room['turn'] = $seat;
        self::saveAndTurn($room, $seat);
    }

    /** 保存并把 deadline 重置到下一家的思考时间，推 ddz.turn */
    private static function saveAndTurn(array $room, ?int $seat = null, bool $clear = false): void
    {
        if ($seat !== null) {
            $room['turn'] = $seat;
        }
        // 托管位（掉线/中途离开转 robot）不该再等满一个真人思考时间，
        // 否则房里两个人盯着一个「不出牌」的空座干等 20s，看起来就是卡死。
        $room['deadline'] = microtime(true) + self::thinkSeconds($room, (int) $room['turn']);
        RoomStore::saveRoom($room);
        if ($room['phase'] === 'bidding') {
            self::bidTurnPush($room);
        } else {
            self::turnPush($room, (int) $room['turn'], $clear);
        }
    }

    /** @param array<string, mixed> $room */
    private static function turnPush(array $room, int $seat, bool $clear): void
    {
        self::pushToAll($room['code'], 'ddz.turn', [
            'seat' => $seat,
            'clear' => $clear,
            'deadline' => $room['deadline'],
            'last' => $room['last'] === null ? null : [
                'seat' => $room['last']['seat'],
                'pattern' => $room['last']['pattern'],
            ],
            'version' => $room['version'],
            'server_time' => microtime(true),
        ]);
    }

    /** @param array<string, mixed> $room */
    private static function bidTurnPush(array $room): void
    {
        self::pushToAll($room['code'], 'ddz.bid.turn', [
            'seat' => $room['turn'],
            'current' => $room['bid']['current'],
            'holder' => $room['bid']['holder'],
            'deadline' => $room['deadline'],
            'server_time' => microtime(true),
        ]);
    }

    /** @param array<string, mixed> $room */
    private static function settle(array $room, int $winner): void
    {
        $unit = $room['base'] * max(1, (int) $room['multiplier']) * (2 ** (int) $room['bombCount']);
        $landlordWin = $winner === $room['landlord'];

        $rows = [];
        for ($seat = 0; $seat < 3; $seat++) {
            $isLandlord = $seat === $room['landlord'];
            $delta = $isLandlord
                ? ($landlordWin ? 2 : -2) * $unit
                : ($landlordWin ? -1 : 1) * $unit;
            $rows[] = [
                'seat' => $seat,
                'uid' => $room['seats'][$seat]['uid'],
                'name' => $room['seats'][$seat]['name'],
                'role' => $isLandlord ? 'landlord' : 'farmer',
                'delta' => $delta,
                'handCount' => count(RoomStore::loadHand($room['code'], $seat)),
            ];
        }

        $hands = [];
        for ($seat = 0; $seat < 3; $seat++) {
            $hands[$seat] = RoomStore::loadHand($room['code'], $seat);
        }

        $room['phase'] = 'over';
        $room['version']++;
        RoomStore::saveRoom($room);

        for ($seat = 0; $seat < 3; $seat++) {
            $uid = $room['seats'][$seat]['uid'];
            if ($uid === '') {
                continue;
            }
            self::push($uid, 'ddz.settle', [
                'winner' => $winner,
                'landlord' => $room['landlord'],
                'landlordWin' => $landlordWin,
                'unit' => $unit,
                'multiplier' => $room['multiplier'],
                'bombCount' => $room['bombCount'],
                'rows' => $rows,
                'hands' => $hands,
            ]);
        }
    }

    /* ---------------- 广播 ---------------- */

    /**
     * 推进帧：WS 与业务同进程（app 的 serve 进程），直接投本 worker 的连接表，
     * 其它 worker / 副本由 WsRelay（Redis pub/sub）中继，不再经 gateway 节点频道。
     *
     * @param array<string, mixed> $data
     */
    private static function push(string $uid, string $cmd, array $data): void
    {
        try {
            $frame = (new Frame($cmd, '', Command::CODE_OK, $data))->encode();
            RegistryHolder::sendToUid($uid, $frame);
        } catch (\Throwable $e) {
            echo 'ddz: push failed uid=' . $uid . ' cmd=' . $cmd . ' ' . $e->getMessage() . "\n";
        }
    }

    /**
     * @param array<string, mixed> $data
     */
    private static function pushToAll(string $code, string $cmd, array $data): void
    {
        $room = RoomStore::loadRoom($code);
        if ($room === null) {
            return;
        }
        foreach ($room['seats'] as $s) {
            if (is_array($s) && ($s['uid'] ?? '') !== '') {
                self::push((string) $s['uid'], $cmd, $data);
            }
        }
    }

    /** @param array<string, mixed> $room */
    private static function pushRoom(array $room): void
    {
        self::pushToAll($room['code'], 'ddz.room.update', [
            'room' => self::publicRoom($room),
            'server_time' => microtime(true),
        ]);
    }

    /* ---------------- 视图与辅助 ---------------- */

    /**
     * 公共快照（不含任何手牌）。
     *
     * @param array<string, mixed> $room
     * @return array<string, mixed>
     */
    private static function publicRoom(array $room): array
    {
        $seats = [];
        for ($i = 0; $i < 3; $i++) {
            $s = $room['seats'][$i];
            $uid = (string) ($s['uid'] ?? '');
            $seats[] = [
                'seat' => $i,
                'uid' => $uid,
                'name' => $uid !== '' ? (string) $s['name'] : '',
                'avatar' => $uid !== '' ? self::AVATARS[$i] : '',
                'ready' => (bool) ($s['ready'] ?? false),
                'robot' => (bool) ($s['robot'] ?? false),
                'online' => $uid !== '' && self::isOnline($uid),
                'handCount' => $room['phase'] === 'waiting' ? 0 : count(RoomStore::loadHand($room['code'], $i)),
            ];
        }

        return [
            'code' => $room['code'],
            'base' => $room['base'],
            'phase' => $room['phase'],
            'owner' => $room['owner'],
            'landlord' => $room['landlord'],
            'turn' => $room['turn'],
            'version' => $room['version'],
            'bid' => $room['phase'] === 'bidding' ? $room['bid'] : null,
            'last' => $room['last'],
            'multiplier' => $room['multiplier'],
            'bombCount' => $room['bombCount'],
            'deadline' => $room['deadline'] ?? 0,
            'seats' => $seats,
        ];
    }

    /**
     * 在线判定：WS 已在 serve 进程内时先看本进程连接表（无 Redis 往返）；
     * 若仍部署了独立 gateway（presence 由它维护），再回退到 Redis。
     */
    private static function isOnline(string $uid): bool
    {
        $registry = RegistryHolder::get();
        if ($registry !== null && $registry->idsOfUid($uid) !== []) {
            return true;
        }

        try {
            return self::pushClient()->online($uid);
        } catch (\Throwable) {
            return false;
        }
    }

    private static function pushClient(): PushClient
    {
        return self::$push ??= PushClient::fromConfig();
    }

    /** @return array<string, mixed> */
    private static function blankRoom(string $code): array
    {
        return [
            'code' => $code,
            'base' => 1,
            'phase' => 'waiting',
            'owner' => '',
            'landlord' => -1,
            'turn' => -1,
            'version' => 0,
            'bid' => ['first' => -1, 'current' => 0, 'holder' => -1, 'acted' => [false, false, false]],
            'bottom' => [],
            'last' => null,
            'passStreak' => 0,
            'multiplier' => 1,
            'bombCount' => 0,
            'redealCount' => 0,
            'deadline' => 0,
            'seats' => [
                ['uid' => '', 'name' => '', 'ready' => false, 'robot' => false, 'timeouts' => 0],
                ['uid' => '', 'name' => '', 'ready' => false, 'robot' => false, 'timeouts' => 0],
                ['uid' => '', 'name' => '', 'ready' => false, 'robot' => false, 'timeouts' => 0],
            ],
        ];
    }

    /** @return array<string, mixed> */
    private static function seat(string $uid, string $name, int $i): array
    {
        return [
            'uid' => $uid,
            'name' => $name !== '' ? mb_substr($name, 0, Game::NAME_MAX) : '玩家' . self::SEAT_NAMES[$i],
            'ready' => false,
            'robot' => false,
            'timeouts' => 0,
        ];
    }

    /** @param array<string, mixed> $room */
    private static function freeSeat(array $room): int
    {
        for ($i = 0; $i < 3; $i++) {
            if (($room['seats'][$i]['uid'] ?? '') === '') {
                return $i;
            }
        }

        return -1;
    }

    /** @param array<string, mixed> $room */
    private static function occupiedCount(array $room): int
    {
        $n = 0;
        foreach ($room['seats'] as $s) {
            if (($s['uid'] ?? '') !== '') {
                $n++;
            }
        }

        return $n;
    }

    /** @param array<string, mixed> $room */
    private static function firstOccupied(array $room): int
    {
        for ($i = 0; $i < 3; $i++) {
            if (($room['seats'][$i]['uid'] ?? '') !== '') {
                return $i;
            }
        }

        return -1;
    }

    /** 从 from 的下一个座位起找第一个有人坐的座位 */
    private static function nextOccupied(array $room, int $from): int
    {
        for ($k = 1; $k <= 3; $k++) {
            $i = ($from + $k) % 3;
            if (($room['seats'][$i]['uid'] ?? '') !== '') {
                return $i;
            }
        }

        return $from;
    }

    /** @param array<string, mixed> $room */
    private static function allReady(array $room): bool
    {
        foreach ($room['seats'] as $s) {
            if (($s['uid'] ?? '') !== '' && !($s['ready'] ?? false)) {
                return false;
            }
        }

        return true;
    }

    /** 兜底地主：按牌力（2/王/A/炸弹计数）挑最强的座位 */
    private static function strongestSeat(array $room): int
    {
        $best = 0;
        $bestScore = -1;
        for ($seat = 0; $seat < 3; $seat++) {
            $score = 0;
            foreach (RoomStore::loadHand($room['code'], $seat) as $id) {
                $r = Card::rankOf($id);
                $score += match (true) {
                    $r >= 13 => 15,
                    $r === 12 => 10,
                    $r === 11 => 5,
                    default => 0,
                };
            }
            if ($score > $bestScore) {
                $bestScore = $score;
                $best = $seat;
            }
        }

        return $best;
    }

    /* ---------------- 锁内动作框架 ---------------- */

    /**
     * 取房间 → 加锁 → 校验座位 → 执行 → 解锁。
     * 回调返回 null 表示动作已自行保存并推送；返回数组则直接作为响应。
     *
     * @return array{data?: array<string, mixed>, code?: int, msg?: string}
     */
    private static function lockedAct(string $uid, \Closure $fn): array
    {
        $loc = RoomStore::locate($uid);
        if ($loc === null) {
            return self::err(self::E_NOT_IN_ROOM);
        }
        $room = RoomStore::loadRoom($loc['code']);
        if ($room === null) {
            RoomStore::clearLocate($uid);

            return self::err(self::E_ROOM_GONE);
        }
        $token = RoomStore::lock($loc['code']);
        if ($token === null) {
            return self::err(self::E_STALE, '操作冲突，请稍候重试');
        }
        try {
            $room = RoomStore::loadRoom($loc['code']);
            if ($room === null) {
                return self::err(self::E_ROOM_GONE);
            }

            return $fn($room, $loc['seat']) ?? ['data' => ['version' => $room['version']]];
        } finally {
            RoomStore::unlock($loc['code'], $token);
        }
    }

    private static function roomOf(string $uid, ?int &$seatOut): ?array
    {
        $loc = RoomStore::locate($uid);
        if ($loc === null) {
            return null;
        }
        $room = RoomStore::loadRoom($loc['code']);
        if ($room === null) {
            RoomStore::clearLocate($uid);

            return null;
        }
        $seatOut = $loc['seat'];

        return $room;
    }

    /** 已在别的房间：直接当重连处理 */
    private static function reenter(string $uid, array $loc): array
    {
        $room = RoomStore::loadRoom($loc['code']);
        if ($room === null) {
            RoomStore::clearLocate($uid);

            return ['data' => ['room' => null]];
        }

        return ['data' => self::publicRoom($room) + ['reentered' => true]];
    }

    private static function closeRoom(string $code, string $reason): void
    {
        self::pushToAll($code, 'ddz.room.closed', ['reason' => $reason]);
        RoomStore::removeRoom($code);
    }

    private static function err(int $code, ?string $msg = null): array
    {
        return ['code' => $code, 'msg' => $msg ?? self::ERRORS[$code] ?? '操作失败'];
    }
}
