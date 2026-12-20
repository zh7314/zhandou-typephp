<?php

declare(strict_types=1);

namespace Tests;

use App\Service\Coop\CoopRoomRegistry;
use App\Service\Coop\MatchRecorder;
use App\Service\Coop\MemoryCoopRoomStore;
use App\Service\RoomChannel\SwooleRoomChannel;
use App\WebSocket\GameRoomHandler;
use App\WebSocket\RoomProtocol;
use PHPUnit\Framework\TestCase;
use Tests\Support\FakeWsConnection;
use Tests\Support\MemoryMatchSink;
use TypePhpSkeleton\Server\Connection\ConnectionRegistry;

final class CoopRoomHandlerTest extends TestCase
{
    private ConnectionRegistry $registry;

    private MemoryCoopRoomStore $store;

    private CoopRoomRegistry $rooms;

    private GameRoomHandler $handler;

    private MemoryMatchSink $matchSink;

    protected function setUp(): void
    {
        $this->registry = new ConnectionRegistry();
        $this->store = new MemoryCoopRoomStore();
        $this->rooms = new CoopRoomRegistry($this->store);
        $this->matchSink = new MemoryMatchSink();
        $this->handler = new GameRoomHandler(new SwooleRoomChannel($this->registry, null), $this->rooms, new MatchRecorder($this->matchSink));
    }

    private function connect(string $id): FakeWsConnection
    {
        $client = new FakeWsConnection($id);
        $this->registry->add($client);
        $this->handler->onOpen($client);

        return $client;
    }

    /**
     * @param array<string, mixed> $extra
     * @return array<string, mixed> welcome 帧
     */
    private function join(FakeWsConnection $client, string $name, string $room = '', array $extra = []): array
    {
        $frame = ['t' => 'join', 'name' => $name] + $extra;
        if ($room !== '') {
            $frame['room'] = $room;
        }
        $this->handler->onMessage($client, RoomProtocol::encode($frame));
        $welcomes = $client->framesOfType('welcome');

        return $welcomes[count($welcomes) - 1] ?? [];
    }

    /** @return array<string, mixed> */
    private function lastError(FakeWsConnection $client): array
    {
        $errs = $client->framesOfType('error');

        return $errs[count($errs) - 1] ?? [];
    }

    public function testJoinCreatesRoomAndBroadcastsRoster(): void
    {
        $alice = $this->connect('c1');
        $welcome = $this->join($alice, 'Alice');

        self::assertSame('p1', $welcome['you'] ?? null);
        self::assertSame('p1', $welcome['hostId'] ?? null);
        self::assertSame('waiting', $welcome['phase'] ?? null);
        self::assertFalse($welcome['rejoined'] ?? null);
        $code = (string) ($welcome['code'] ?? '');
        self::assertMatchesRegularExpression('/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/', $code);
        self::assertCount(1, $welcome['roster'] ?? []);
        self::assertTrue($welcome['roster'][0]['online'] ?? null);
        self::assertTrue($welcome['roster'][0]['host'] ?? null);
        self::assertSame(4, $welcome['limits']['maxPlayers'] ?? null);
        self::assertSame(2048, $welcome['limits']['frameMax'] ?? null);

        $rosters = $alice->framesOfType('roster');
        self::assertCount(1, $rosters);
        self::assertCount(1, $rosters[0]['players'] ?? []);

        // 第二人加入：welcome 名单 2 人，A 收到 roster 广播 2 人
        $alice->clear();
        $bob = $this->connect('c2');
        $welcome2 = $this->join($bob, 'Bob', $code);
        self::assertSame('p2', $welcome2['you'] ?? null);
        self::assertSame('p1', $welcome2['hostId'] ?? null);
        self::assertCount(2, $welcome2['roster'] ?? []);

        $rosters = $alice->framesOfType('roster');
        self::assertCount(1, $rosters);
        self::assertCount(2, $rosters[0]['players'] ?? []);
    }

    public function testFrameRelayAddsFromAndAt(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code);
        $alice->clear();
        $bob->clear();

        $this->handler->onMessage($alice, RoomProtocol::encode(['t' => 'frame', 'seq' => 7, 'd' => ['p' => [1, 2, 3]]]));

        foreach ([$alice, $bob] as $client) {
            $frames = $client->framesOfType('frame');
            self::assertCount(1, $frames, $client->id() . ' 应收到一帧');
            self::assertSame('p1', $frames[0]['from'] ?? null);
            self::assertSame(7, $frames[0]['seq'] ?? null);
            self::assertSame(['p' => [1, 2, 3]], $frames[0]['d'] ?? null);
            self::assertIsInt($frames[0]['at'] ?? null);
        }
    }

    public function testPingPong(): void
    {
        $alice = $this->connect('c1');
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"ping","c":123456}');
        $pong = $alice->lastJson();
        self::assertSame('pong', $pong['t'] ?? null);
        self::assertSame(123456, $pong['c'] ?? null);
        self::assertIsInt($pong['serverTime'] ?? null);
    }

    public function testRejectsBadEnvelopeUnknownRoomAndFullRoom(): void
    {
        $alice = $this->connect('c1');
        $alice->clear();
        $this->handler->onMessage($alice, 'not json');
        self::assertSame('bad_request', $this->lastError($alice)['code'] ?? null);

        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"join","name":"A","room":"ZZZZ"}');
        self::assertSame('room_not_found', $this->lastError($alice)['code'] ?? null);

        // 自己建房后再次 join → already_joined
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"join","name":"Alice"}');
        self::assertSame('already_joined', $this->lastError($alice)['code'] ?? null);

        // 4 人满编后第 5 人 room_full
        $this->join($this->connect('c2'), 'B', $code);
        $this->join($this->connect('c3'), 'C', $code);
        $this->join($this->connect('c4'), 'D', $code);
        $fifth = $this->connect('c5');
        $fifth->clear();
        $this->handler->onMessage($fifth, RoomProtocol::encode(['t' => 'join', 'name' => 'E', 'room' => $code]));
        self::assertSame('room_full', $this->lastError($fifth)['code'] ?? null);
    }

    public function testNotJoinedAndHostOnly(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code);

        $stranger = $this->connect('c3');
        $stranger->clear();
        $this->handler->onMessage($stranger, '{"t":"frame","seq":1,"d":{}}');
        self::assertSame('not_joined', $this->lastError($stranger)['code'] ?? null);

        // 非房主发控制帧：ready 可以，start/kick/result 与非 host 的 snapshot 都 forbidden
        $bob->clear();
        $this->handler->onMessage($bob, '{"t":"ready"}');
        $rosters = $bob->framesOfType('roster');
        self::assertCount(1, $rosters);
        $readyByPid = [];
        foreach ($rosters[0]['players'] ?? [] as $pl) {
            $readyByPid[$pl['id']] = $pl['ready'];
        }
        self::assertTrue($readyByPid['p1']);
        self::assertTrue($readyByPid['p2']);

        $bob->clear();
        $this->handler->onMessage($bob, '{"t":"start"}');
        self::assertSame('forbidden', $this->lastError($bob)['code'] ?? null);
        $bob->clear();
        $this->handler->onMessage($bob, '{"t":"result","duration":10,"relays":1,"outcome":"win"}');
        self::assertSame('forbidden', $this->lastError($bob)['code'] ?? null);
        $bob->clear();
        $this->handler->onMessage($bob, '{"t":"snapshot","d":{"enemies":[]}}');
        self::assertSame('forbidden', $this->lastError($bob)['code'] ?? null);

        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"snapshot","d":{"enemies":[]}}');
        $frames = $alice->framesOfType('snapshot');
        self::assertCount(1, $frames);
        self::assertSame('p1', $frames[0]['from'] ?? null);
    }

    public function testStartAndResultFlow(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code);
        $alice->clear();
        $bob->clear();

        // waiting 阶段不能 result
        $this->handler->onMessage($alice, '{"t":"result","duration":10,"relays":1,"outcome":"win"}');
        self::assertSame('bad_state', $this->lastError($alice)['code'] ?? null);

        $this->handler->onMessage($alice, '{"t":"start"}');
        foreach ([$alice, $bob] as $client) {
            $starts = $client->framesOfType('start');
            self::assertCount(1, $starts);
            self::assertSame('p1', $starts[0]['from'] ?? null);
            self::assertIsInt($starts[0]['startedAt'] ?? null);
            self::assertCount(2, $starts[0]['players'] ?? []);
        }
        // 再次 start → bad_state
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"start"}');
        self::assertSame('bad_state', $this->lastError($alice)['code'] ?? null);

        // 非法 result → bad_request
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"result","duration":99999,"relays":1,"outcome":"win"}');
        self::assertSame('bad_request', $this->lastError($alice)['code'] ?? null);
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"result","duration":100,"relays":9,"outcome":"win"}');
        self::assertSame('bad_request', $this->lastError($alice)['code'] ?? null);
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"result","duration":100,"relays":2,"outcome":"nope"}');
        self::assertSame('bad_request', $this->lastError($alice)['code'] ?? null);

        // 合法 result：全房广播；重复 result → bad_state
        $bob->clear();
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"result","duration":100,"relays":2,"outcome":"win","score":1200,"players":[{"id":"p1","kills":5,"revives":1},{"id":"p2","kills":3}]}');
        foreach ([$alice, $bob] as $client) {
            $results = $client->framesOfType('result');
            self::assertCount(1, $results);
            self::assertSame('win', $results[0]['outcome'] ?? null);
            self::assertSame(2, $results[0]['relays'] ?? null);
            self::assertCount(2, $results[0]['party'] ?? []);
            self::assertSame('Alice', $results[0]['party'][0]['name'] ?? null);
        }
        $alice->clear();
        $this->handler->onMessage($alice, '{"t":"result","duration":100,"relays":2,"outcome":"win"}');
        self::assertSame('bad_state', $this->lastError($alice)['code'] ?? null);

        // 结算只落库一次（重复 result 不再写）
        self::assertCount(1, $this->matchSink->rows);
        self::assertSame('win', $this->matchSink->rows[0]['outcome'] ?? null);
        self::assertSame(2, $this->matchSink->rows[0]['player_count'] ?? null);
        self::assertTrue(('' !== ($this->matchSink->rows[0]['players'][0]['uid'] ?? '')));
        self::assertSame(5, $this->matchSink->rows[0]['players'][0]['kills'] ?? null);
    }

    public function testFrameTooLargeAndRateLimitDrop(): void
    {
        $alice = $this->connect('c1');
        $this->join($alice, 'Alice');
        $alice->clear();

        $big = RoomProtocol::encode(['t' => 'frame', 'seq' => 1, 'd' => ['pad' => str_repeat('x', 3000)]]);
        $this->handler->onMessage($alice, $big);
        self::assertSame('frame_too_large', $this->lastError($alice)['code'] ?? null);

        $alice->clear();
        for ($i = 0; $i < 200; $i++) {
            $this->handler->onMessage($alice, RoomProtocol::encode(['t' => 'frame', 'seq' => $i, 'd' => []]));
        }
        $relayed = count($alice->framesOfType('frame'));
        self::assertGreaterThan(50, $relayed);
        self::assertLessThan(120, $relayed, '令牌桶应丢掉超频帧');
        // 短暂超频只丢帧不踢人
        self::assertFalse($alice->closed);
    }

    public function testLeaveBroadcastsRosterAndCloseKeepsGrace(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code, ['uid' => 'bob-uid-1']);
        $alice->clear();

        // 显式 leave：直接摘座位
        $this->handler->onMessage($bob, '{"t":"leave"}');
        $rosters = $alice->framesOfType('roster');
        self::assertCount(1, $rosters);
        self::assertCount(1, $rosters[0]['players'] ?? []);

        // 重连：显式离开后座位已释放，同 uid 重新加入拿到顺延的新座位 p2（rejoined=false）
        $alice->clear();
        $bob2 = $this->connect('c3');
        $welcome = $this->join($bob2, 'Bob', $code, ['uid' => 'bob-uid-1']);
        self::assertSame('p2', $welcome['you'] ?? null);
        self::assertFalse($welcome['rejoined'] ?? null);

        // 断线（非显式）：保留座位进 60s 宽限，roster 标记 online=false
        $alice->clear();
        $this->handler->onClose($bob2);
        $rosters = $alice->framesOfType('roster');
        self::assertCount(1, $rosters);
        $players = $rosters[0]['players'] ?? [];
        self::assertCount(2, $players);
        self::assertFalse($players[1]['online'] ?? null);
        self::assertTrue($players[0]['online'] ?? null);
        self::assertSame(1, $this->handler->stats()['members']);
    }

    public function testHostLostClosesRoomOnExplicitLeave(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code);
        $bob->clear();

        $this->handler->onMessage($alice, '{"t":"leave"}');
        $lost = $bob->framesOfType('host_lost');
        self::assertCount(1, $lost);
        self::assertSame($code, $lost[0]['code'] ?? null);

        $bob->clear();
        $this->handler->onMessage($bob, '{"t":"frame","seq":1,"d":{}}');
        self::assertSame('not_joined', $this->lastError($bob)['code'] ?? null);
        self::assertSame(['rooms' => 0, 'members' => 0], array_intersect_key($this->handler->stats(), ['rooms' => 1, 'members' => 1]));
        self::assertNull($this->rooms->load($code));
    }

    public function testHostSocketCloseWaitsGraceThenSweepDissolves(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code);
        $alice->clear();
        $bob->clear();

        // 房主连接断开（如刷新页面）：不立刻解散，广播 host_away + roster(host offline)
        $this->handler->onClose($alice);
        $away = $bob->framesOfType('host_away');
        self::assertCount(1, $away);
        self::assertSame($code, $away[0]['code'] ?? null);
        self::assertSame(60, $away[0]['grace'] ?? null);
        $rosters = $bob->framesOfType('roster');
        self::assertCount(1, $rosters);
        self::assertFalse($rosters[0]['players'][0]['online'] ?? null);

        // 宽限内：房主重连同 uid → 复用 p1 + host_back
        $bob->clear();
        $alice2 = $this->connect('c3');
        $welcome = $this->join($alice2, 'Alice', $code, ['uid' => (string) $this->uidOfFirstPlayer($code)]);
        self::assertSame('p1', $welcome['you'] ?? null);
        self::assertTrue($welcome['rejoined'] ?? null);
        self::assertSame('p1', $welcome['hostId'] ?? null);
        self::assertCount(1, $bob->framesOfType('host_back'));

        // 再次断开且超过 60s 宽限 → sweep 广播 host_lost 并解散
        $alice2->clear();
        $this->handler->onClose($alice2);
        $bob->clear();
        $future = microtime(true) + 59.0;
        $this->handler->sweep($future);
        self::assertCount(0, $bob->framesOfType('host_lost'));
        $this->handler->sweep(microtime(true) + 61.0);
        $lost = $bob->framesOfType('host_lost');
        self::assertCount(1, $lost);
        self::assertSame('host_timeout', $lost[0]['reason'] ?? null);
        self::assertNull($this->rooms->load($code));
        self::assertSame(0, $this->handler->stats()['members']);
    }

    public function testKickRemovesTargetAndClosesItsSocket(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code, ['uid' => 'bob-kick-1']);
        $alice->clear();
        $bob->clear();

        // 非房主不能踢人
        $this->handler->onMessage($bob, '{"t":"kick","pid":"p1"}');
        self::assertSame('forbidden', $this->lastError($bob)['code'] ?? null);

        $this->handler->onMessage($alice, '{"t":"kick","pid":"p2"}');
        $kicked = $bob->framesOfType('kicked');
        self::assertCount(1, $kicked);
        self::assertSame('p2', $kicked[0]['pid'] ?? null);
        self::assertTrue($bob->closed);
        $rosters = $alice->framesOfType('roster');
        self::assertCount(1, $rosters);
        self::assertCount(1, $rosters[0]['players'] ?? []);
        self::assertNull($this->store->getUidRoom('bob-kick-1'));
    }

    public function testStaleTickBroadcastsThenKicks(): void
    {
        $alice = $this->connect('c1');
        $code = (string) ($this->join($alice, 'Alice')['code'] ?? '');
        $bob = $this->connect('c2');
        $this->join($bob, 'Bob', $code);
        $alice->clear();
        $bob->clear();

        // 4s 无帧：广播 stale，不踢
        $this->handler->tick(microtime(true) + 4.0);
        $stale = $alice->framesOfType('stale');
        self::assertNotEmpty($stale);
        self::assertFalse($bob->closed);

        // 16s 无帧：踢出并关闭连接
        $this->handler->tick(microtime(true) + 16.0);
        $kicked = $bob->framesOfType('kicked');
        $last = $kicked[count($kicked) - 1] ?? [];
        self::assertSame('stale', $last['reason'] ?? null);
        self::assertTrue($bob->closed);
        self::assertSame(0, $this->handler->stats()['members']);
    }

    private function uidOfFirstPlayer(string $code): string
    {
        $room = $this->store->load($code);

        return (string) ($room['players']['p1']['uid'] ?? '');
    }
}