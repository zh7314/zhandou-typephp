<?php

declare(strict_types=1);

namespace Tests;

use App\Controller\CoopController;
use App\Service\Coop\CoopRoomRegistry;
use App\Service\Coop\MatchLedger;
use App\Service\Coop\MatchRecorder;
use App\Service\Coop\MemoryCoopRoomStore;
use PHPUnit\Framework\TestCase;
use Tests\Support\MemoryMatchSink;
use TypePhpSkeleton\Contracts\Request;

/**
 * P2：MatchRecorder（构建行 / 幂等 / 重试降级）+ CoopController（房间列表 / 我的房间 / 降级）单测。
 * MySQL 不可用时 leaderboard/match 的 503 由集成脚本验证，单测不连库。
 */
final class MatchRecorderTest extends TestCase
{
    /** @return array{room: array<string, mixed>, result: array<string, mixed>} */
    private function sample(): array
    {
        $room = [
            'code' => 'AB12',
            'startedAt' => 1700000000123,
            'endedAt' => 1700000060456,
            'players' => [
                'p1' => ['pid' => 'p1', 'uid' => 'u:1001', 'name' => 'Alice'],
                'p2' => ['pid' => 'p2', 'uid' => 'guest-abcd1234', 'name' => 'Bob'],
            ],
        ];
        $result = [
            'duration' => 604,
            'relays' => 2,
            'outcome' => 'win',
            'score' => 1200,
            'party' => [
                ['pid' => 'p1', 'name' => 'Alice', 'kills' => 5, 'revives' => 1],
                ['pid' => 'p2', 'name' => 'Bob', 'kills' => 3, 'revives' => 0],
            ],
            'recordedAt' => 1700000060456,
        ];

        return ['room' => $room, 'result' => $result];
    }

    public function testBuildRowMapsPartyAndUid(): void
    {
        ['room' => $room, 'result' => $result] = $this->sample();
        $row = MatchRecorder::buildRow($room, $result);
        self::assertTrue(is_array($row));
        self::assertSame('AB12', $row['room_code']);
        self::assertSame(1700000000123, $row['started_at']);
        self::assertSame(1700000060456, $row['ended_at']);
        self::assertSame(604, $row['duration']);
        self::assertSame(2, $row['relays']);
        self::assertSame('win', $row['outcome']);
        self::assertSame(1200, $row['score']);
        self::assertSame(2, $row['player_count']);
        self::assertCount(2, $row['party']);
        self::assertSame('u:1001', $row['players'][0]['uid']);
        self::assertSame('guest-abcd1234', $row['players'][1]['uid']);
        self::assertSame(5, $row['players'][0]['kills']);
        self::assertSame('Bob', $row['players'][1]['name']);
    }

    public function testBuildRowRejectsInvalid(): void
    {
        ['room' => $room, 'result' => $result] = $this->sample();
        self::assertNull(MatchRecorder::buildRow($room, ['outcome' => 'nope'] + $result));
        self::assertNull(MatchRecorder::buildRow($room, ['duration' => -1] + $result));
        self::assertNull(MatchRecorder::buildRow($room, ['duration' => 10801] + $result));
        self::assertNull(MatchRecorder::buildRow($room, ['relays' => 4] + $result));
        self::assertNull(MatchRecorder::buildRow(['startedAt' => 0] + $room, $result));
        self::assertNull(MatchRecorder::buildRow(['code' => ''] + $room, $result));
    }

    public function testSubmitIsIdempotent(): void
    {
        ['room' => $room, 'result' => $result] = $this->sample();
        $sink = new MemoryMatchSink();
        $recorder = new MatchRecorder($sink);

        self::assertTrue($recorder->submit($room, $result));
        self::assertFalse($recorder->submit($room, $result));
        self::assertCount(1, $sink->rows);
        self::assertSame(1, $sink->calls);

        // 非法 result 直接拒绝，不触达 sink
        self::assertFalse($recorder->submit($room, ['outcome' => 'bad'] + $result));
        self::assertSame(1, $sink->calls);

        // 同一房间第二局（startedAt 不同）允许再次写入
        $room2 = ['startedAt' => 1700001000000] + $room;
        self::assertTrue($recorder->submit($room2, $result));
        self::assertCount(2, $sink->rows);
    }

    public function testWriteWithRetryRecoversFromTransientFailure(): void
    {
        ['room' => $room, 'result' => $result] = $this->sample();
        $sink = new MemoryMatchSink();
        $sink->failTimes = 2;
        $recorder = new MatchRecorder($sink);
        $row = MatchRecorder::buildRow($room, $result);
        self::assertTrue(is_array($row));

        self::assertTrue($recorder->writeWithRetry($row));
        self::assertSame(3, $sink->calls);
        self::assertCount(1, $sink->rows);
    }

    public function testWriteWithRetryGivesUpAfterThreeFailures(): void
    {
        ['room' => $room, 'result' => $result] = $this->sample();
        $sink = new MemoryMatchSink();
        $sink->failTimes = 99;
        $recorder = new MatchRecorder($sink);
        $row = MatchRecorder::buildRow($room, $result);
        self::assertTrue(is_array($row));

        self::assertFalse($recorder->writeWithRetry($row));
        self::assertSame(3, $sink->calls);
        self::assertSame([], $sink->rows);
    }

    public function testControllerRoomsListsActiveRoomsAndMine(): void
    {
        $store = new MemoryCoopRoomStore();
        $registry = new CoopRoomRegistry($store);
        $created = $registry->create('Alice', 'u:1001', 'sid-a', 1000.0);
        $code = (string) $created['room']['code'];
        $registry->join($code, 'Bob', 'u:2002', 'sid-b', 1001.0);

        $controller = new CoopController($registry, new MatchLedger());
        $request = new Request('GET', '/api/coop/rooms', ['uid' => 'u:1001']);
        $response = $controller->rooms($request);
        // Response 内部结构：取 body 断言 JSON
        $envelope = json_decode($this->bodyOf($response), true);
        $body = is_array($envelope['data'] ?? null) ? $envelope['data'] : [];
        self::assertTrue(is_array($body));
        self::assertFalse($body['degraded']);
        self::assertSame($code, $body['mine']);
        self::assertCount(1, $body['rooms']);
        self::assertSame($code, $body['rooms'][0]['code']);
        self::assertSame('waiting', $body['rooms'][0]['phase']);
        self::assertSame('Alice', $body['rooms'][0]['host']);
        self::assertSame(2, $body['rooms'][0]['players']);
        self::assertSame(2, $body['rooms'][0]['online']);
        self::assertSame(4, $body['rooms'][0]['maxPlayers']);

        // 非法 uid 不查询 mine
        $otherEnv = json_decode($this->bodyOf($controller->rooms(new Request('GET', '/api/coop/rooms', ['uid' => 'x']))), true);
        $other = is_array($otherEnv['data'] ?? null) ? $otherEnv['data'] : [];
        self::assertNull($other['mine']);
    }

    private function bodyOf(object $response): string
    {
        $ref = new \ReflectionObject($response);
        foreach (['body', 'content', 'buffer'] as $prop) {
            if ($ref->hasProperty($prop)) {
                $p = $ref->getProperty($prop);
                $val = $p->getValue($response);
                if (is_string($val)) {
                    return $val;
                }
            }
        }
        if (method_exists($response, 'getBody')) {
            $val = $response->getBody();
            if (is_string($val)) {
                return $val;
            }
            if (is_object($val) && method_exists($val, '__toString')) {
                return (string) $val;
            }
        }
        self::fail('cannot extract body from Response');
    }
}