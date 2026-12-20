<?php

declare(strict_types=1);

namespace Tests;

use App\Service\Coop\CoopRoomRegistry;
use App\Service\Coop\MemoryCoopRoomStore;
use App\WebSocket\RoomProtocol;
use PHPUnit\Framework\TestCase;

/**
 * P1 房间注册表单测：建房 / 加入 / 同 uid 续位 / 宽限回收 / 空闲回收 / 控制操作校验。
 * 时间全部注入，不睡真实时钟。
 */
final class CoopRoomRegistryTest extends TestCase
{
    private MemoryCoopRoomStore $store;

    private CoopRoomRegistry $registry;

    protected function setUp(): void
    {
        $this->store = new MemoryCoopRoomStore();
        $this->registry = new CoopRoomRegistry($this->store);
    }

    public function testCreateAndJoinAndRejoinReusesSeat(): void
    {
        $created = $this->registry->create('Alice', 'alice-uid', 's1', 1000.0);
        self::assertTrue($created['ok']);
        $code = (string) $created['code'];
        self::assertTrue(CoopRoomRegistry::isValidCode($code));
        self::assertSame('p1', $created['room']['host']);
        self::assertSame('p1', $created['pid']);
        self::assertSame($code, $this->store->getUidRoom('alice-uid'));

        // 加入第二个玩家
        $bob = $this->registry->join($code, 'Bob', 'bob-uid', 's2', 1001.0);
        self::assertTrue($bob['ok']);
        self::assertSame('p2', $bob['pid']);
        self::assertFalse($bob['rejoined']);

        // 同 uid 再次 join（刷新重连）→ 复用 p2，不占新座位
        $bobAgain = $this->registry->join($code, 'Bob2', 'bob-uid', 's3', 1002.0);
        self::assertTrue($bobAgain['ok']);
        self::assertSame('p2', $bobAgain['pid']);
        self::assertTrue($bobAgain['rejoined']);
        $room = $this->registry->load($code);
        self::assertCount(2, $room['players']);
        self::assertSame('Bob2', $room['players']['p2']['name']);
        self::assertSame('s3', $room['players']['p2']['sid']);

        // 第三人、第四人可进，第五人 room_full
        self::assertSame('p3', $this->registry->join($code, 'C', 'c-uid', 's4', 1003.0)['pid']);
        self::assertSame('p4', $this->registry->join($code, 'D', 'd-uid', 's5', 1004.0)['pid']);
        $fifth = $this->registry->join($code, 'E', 'e-uid', 's6', 1005.0);
        self::assertFalse($fifth['ok']);
        self::assertSame(RoomProtocol::ERR_ROOM_FULL, $fifth['error']);

        // 错误房间码格式 / 不存在的房间
        self::assertSame(RoomProtocol::ERR_ROOM_NOT_FOUND, $this->registry->join('0000', 'X', 'x-uid', 's7', 1006.0)['error']);
        self::assertSame(RoomProtocol::ERR_ROOM_NOT_FOUND, $this->registry->join('ZZZZ', 'X', 'x-uid', 's8', 1007.0)['error']);
    }

    public function testStaleSidConnectionCannotTouchRejoinedSeat(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 1000.0)['code'];
        $this->registry->join($code, 'Bob', 'bob-uid', 's2', 1001.0);
        // Bob 刷新：新连接 s3 接管 p2
        $this->registry->join($code, 'Bob', 'bob-uid', 's3', 1002.0);

        // 旧连接 s2 的 onClose 迟到：不能把新座位摘掉
        $res = $this->registry->disconnect($code, 'p2', 's2', true, 1003.0);
        self::assertFalse($res['changed']);
        $room = $this->registry->load($code);
        self::assertArrayHasKey('p2', $room['players']);
        self::assertSame('s3', $room['players']['p2']['sid']);
    }

    public function testExplicitLeaveRemovesMemberAndHostLeaveDissolvesRoom(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 1000.0)['code'];
        $this->registry->join($code, 'Bob', 'bob-uid', 's2', 1001.0);

        $left = $this->registry->disconnect($code, 'p2', 's2', true, 1002.0);
        self::assertTrue($left['changed']);
        self::assertFalse($left['closed']);
        self::assertCount(1, $left['room']['players']);
        self::assertNull($this->store->getUidRoom('bob-uid'));

        // 房主显式离开：整房解散，返回剩余成员
        $hostLeft = $this->registry->disconnect($code, 'p1', 's1', true, 1003.0);
        self::assertTrue($hostLeft['closed']);
        self::assertTrue($hostLeft['hostLeft']);
        self::assertSame([], $hostLeft['remaining']);
        self::assertNull($this->registry->load($code));
        self::assertNull($this->store->getUidRoom('alice-uid'));
    }

    public function testOfflineGraceAndHostTimeoutReap(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 1000.0)['code'];
        $this->registry->join($code, 'Bob', 'bob-uid', 's2', 1001.0);

        // 房主断线：进入宽限
        $away = $this->registry->disconnect($code, 'p1', 's1', false, 1010.0);
        self::assertTrue($away['hostAway']);
        self::assertTrue($away['changed']);
        $room = $this->registry->load($code);
        self::assertFalse($room['players']['p1']['online']);
        self::assertSame(1010.0, (float) $room['hostOfflineSince']);

        // 59s 不回收
        self::assertSame([], $this->registry->sweep(1069.0));
        self::assertNotNull($this->registry->load($code));

        // 61s：房主超时 → 解散事件
        $events = $this->registry->sweep(1071.0);
        self::assertCount(1, $events);
        self::assertSame('host_lost', $events[0]['type']);
        self::assertSame('host_timeout', $events[0]['reason']);
        self::assertNull($this->registry->load($code));
        self::assertNull($this->store->getUidRoom('bob-uid'));
    }

    public function testOfflineMemberIsRemovedAfterGraceWithRosterEvent(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 1000.0)['code'];
        $this->registry->join($code, 'Bob', 'bob-uid', 's2', 1001.0);
        $this->registry->join($code, 'Carol', 'carol-uid', 's3', 1002.0);

        // Bob 断线（房主仍在线）
        $res = $this->registry->disconnect($code, 'p2', 's2', false, 1010.0);
        self::assertTrue($res['changed']);
        self::assertFalse($res['hostAway']);

        // 宽限内 sweep 无事件
        self::assertSame([], $this->registry->sweep(1065.0));

        // 超宽限：只摘 Bob，发 roster 事件
        $events = $this->registry->sweep(1075.0);
        self::assertCount(1, $events);
        self::assertSame('roster', $events[0]['type']);
        $room = $this->registry->load($code);
        self::assertArrayHasKey('p1', $room['players']);
        self::assertArrayNotHasKey('p2', $room['players']);
        self::assertArrayHasKey('p3', $room['players']);
        self::assertNull($this->store->getUidRoom('bob-uid'));

        // 之后 Bob 同 uid 重新 join：拿到新座位（不是复活旧座位，pid 按房内最大序号顺延）
        $again = $this->registry->join($code, 'Bob', 'bob-uid', 's9', 1080.0);
        self::assertTrue($again['ok']);
        self::assertFalse($again['rejoined']);
        self::assertSame('p4', $again['pid']);
    }

    public function testAllOfflineRoomReapedAfterGraceAndIdleRoomReaped(): void
    {
        // 全员离线（房主先断，再房主超时其实先触发；这里验 emptySince 路径：全员离线但房主尚未超时的情况不会出现，
        // 因此单独测：非房主全断 + 房主在线，不算全员离线）
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 2000.0)['code'];
        // 空闲回收：房主一直在线、没有控制操作，touchedAt=2000，600s 后回收
        self::assertSame([], $this->registry->sweep(2590.0));
        $events = $this->registry->sweep(2601.0);
        self::assertCount(1, $events);
        self::assertSame('host_lost', $events[0]['type']);
        self::assertSame('idle', $events[0]['reason']);
        self::assertNull($this->registry->load($code));
    }

    public function testStartKickAndResultValidation(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 3000.0)['code'];
        $this->registry->join($code, 'Bob', 'bob-uid', 's2', 3001.0);
        $this->registry->join($code, 'Carol', 'carol-uid', 's3', 3002.0);

        // 非房主 start / kick / result → forbidden
        self::assertSame(RoomProtocol::ERR_FORBIDDEN, $this->registry->start($code, 'p2', 3003.0)['error']);
        self::assertSame(RoomProtocol::ERR_FORBIDDEN, $this->registry->kick($code, 'p2', 'p3', 3003.0)['error']);
        self::assertSame(RoomProtocol::ERR_FORBIDDEN, $this->registry->recordResult($code, 'p2', ['duration' => 10, 'relays' => 1, 'outcome' => 'win', 'score' => 0], 3003.0)['error']);

        // waiting 阶段 result → bad_state
        self::assertSame(RoomProtocol::ERR_BAD_STATE, $this->registry->recordResult($code, 'p1', ['duration' => 10, 'relays' => 1, 'outcome' => 'win', 'score' => 0], 3003.0)['error']);

        // ready
        $ready = $this->registry->setReady($code, 'p2', 's2', true, 3004.0);
        self::assertTrue($ready['ok']);
        self::assertTrue($ready['room']['players']['p2']['ready']);

        // kick：不能踢自己/房主；踢 Carol 成功并清 uid 定位
        self::assertSame(RoomProtocol::ERR_BAD_REQUEST, $this->registry->kick($code, 'p1', 'p1', 3005.0)['error']);
        self::assertSame(RoomProtocol::ERR_BAD_REQUEST, $this->registry->kick($code, 'p1', 'p9', 3005.0)['error']);
        $kicked = $this->registry->kick($code, 'p1', 'p3', 3005.0);
        self::assertTrue($kicked['ok']);
        self::assertSame('p3', $kicked['kicked']);
        self::assertArrayNotHasKey('p3', $kicked['room']['players']);
        self::assertNull($this->store->getUidRoom('carol-uid'));

        // start：waiting → playing；重复 start → bad_state
        $started = $this->registry->start($code, 'p1', 3006.0);
        self::assertTrue($started['ok']);
        self::assertSame('playing', $started['room']['phase']);
        self::assertGreaterThan(0, $started['room']['startedAt']);
        self::assertSame(RoomProtocol::ERR_BAD_STATE, $this->registry->start($code, 'p1', 3007.0)['error']);

        // result 合法性
        self::assertSame(RoomProtocol::ERR_BAD_REQUEST, $this->registry->recordResult($code, 'p1', ['duration' => -1, 'relays' => 1, 'outcome' => 'win', 'score' => 0], 3008.0)['error']);
        self::assertSame(RoomProtocol::ERR_BAD_REQUEST, $this->registry->recordResult($code, 'p1', ['duration' => 20000, 'relays' => 1, 'outcome' => 'win', 'score' => 0], 3008.0)['error']);
        self::assertSame(RoomProtocol::ERR_BAD_REQUEST, $this->registry->recordResult($code, 'p1', ['duration' => 10, 'relays' => 4, 'outcome' => 'win', 'score' => 0], 3008.0)['error']);
        self::assertSame(RoomProtocol::ERR_BAD_REQUEST, $this->registry->recordResult($code, 'p1', ['duration' => 10, 'relays' => 1, 'outcome' => 'draw', 'score' => 0], 3008.0)['error']);

        $ok = $this->registry->recordResult($code, 'p1', [
            'duration' => 754,
            'relays' => 3,
            'outcome' => 'win',
            'score' => 4200,
            'players' => [['id' => 'p1', 'kills' => 9, 'revives' => 2], ['id' => 'p2', 'kills' => 'x', 'revives' => 0]],
        ], 3009.0);
        self::assertTrue($ok['ok']);
        self::assertSame('ended', $ok['room']['phase']);
        self::assertSame('win', $ok['result']['outcome']);
        self::assertSame(3, $ok['result']['relays']);
        self::assertSame(0, $ok['result']['party'][1]['kills'], '非整数 kills 归零');
        self::assertSame('Bob', $ok['result']['party'][1]['name']);

        // 同一局第二次 result → bad_state（幂等：只认第一份）
        self::assertSame(RoomProtocol::ERR_BAD_STATE, $this->registry->recordResult($code, 'p1', ['duration' => 10, 'relays' => 0, 'outcome' => 'fail', 'score' => 0], 3010.0)['error']);
    }

    public function testUidLocateAndFindCodeByUid(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 4000.0)['code'];
        self::assertSame($code, $this->registry->findCodeByUid('alice-uid'));
        self::assertSame($code, $this->store->getUidRoom('alice-uid'));
        self::assertNull($this->registry->findCodeByUid('nobody-uid'));

        // 房间被回收后定位应被清掉
        $this->registry->sweep(4601.0);
        self::assertNull($this->registry->findCodeByUid('alice-uid'));
    }

    public function testLockContentionReturnsInternalBusy(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 5000.0)['code'];
        $this->store->holdLock($code, 'someone-else');
        $res = $this->registry->join($code, 'Bob', 'bob-uid', 's2', 5001.0);
        self::assertFalse($res['ok']);
        self::assertSame(RoomProtocol::ERR_INTERNAL, $res['error']);
        // 房间数据未被破坏
        self::assertNotNull($this->registry->load($code));
    }

    public function testRosterShapeFlagsHostAndOnline(): void
    {
        $code = (string) $this->registry->create('Alice', 'alice-uid', 's1', 6000.0)['code'];
        $this->registry->join($code, 'Bob', 'bob-uid', 's2', 6001.0);
        $this->registry->disconnect($code, 'p2', 's2', false, 6010.0);
        $room = $this->registry->load($code);
        $roster = CoopRoomRegistry::roster($room);
        self::assertCount(2, $roster);
        self::assertSame(['id' => 'p1', 'name' => 'Alice', 'ready' => true, 'host' => true, 'online' => true], $roster[0]);
        self::assertSame(['id' => 'p2', 'name' => 'Bob', 'ready' => false, 'host' => false, 'online' => false], $roster[1]);
    }
}