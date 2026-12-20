<?php

declare(strict_types=1);

namespace Tests;

use App\Service\Coop\CoopRoomRegistry;
use App\Service\Coop\MemoryCoopRoomStore;
use App\Service\RoomChannel\SwooleRoomChannel;
use App\WebSocket\DdzSocketHandler;
use App\WebSocket\EchoHandler;
use App\WebSocket\GameRoomHandler;
use App\WebSocket\WsMux;
use PHPUnit\Framework\TestCase;
use Tests\Support\FakeWsConnection;
use TypePhpSkeleton\Server\Connection\ConnectionRegistry;

final class WsMuxTest extends TestCase
{
    private ConnectionRegistry $registry;

    private WsMux $mux;

    protected function setUp(): void
    {
        $this->registry = new ConnectionRegistry();
        $coop = new GameRoomHandler(new SwooleRoomChannel($this->registry, null), new CoopRoomRegistry(new MemoryCoopRoomStore()));
        $this->mux = new WsMux(new DdzSocketHandler(), $coop, new EchoHandler());
    }

    private function connect(string $id): FakeWsConnection
    {
        $client = new FakeWsConnection($id);
        $this->registry->add($client);
        $this->mux->onOpen($client);

        return $client;
    }

    public function testCmdFrameRoutesToDdz(): void
    {
        $client = $this->connect('c1');
        $this->mux->onMessage($client, '{"cmd":"ping","req_id":"r1"}');

        $reply = $client->lastJson();
        self::assertSame('pong', $reply['cmd'] ?? null);
        self::assertSame('r1', $reply['req_id'] ?? null);
        self::assertSame([], $client->framesOfType('welcome'), '不应给游戏连接发 Echo welcome');
    }

    public function testTFrameRoutesToCoop(): void
    {
        $client = $this->connect('c1');
        $this->mux->onMessage($client, '{"t":"join","name":"Alice"}');

        $welcomes = $client->framesOfType('welcome');
        self::assertCount(1, $welcomes);
        self::assertNotEmpty($welcomes[0]['code'] ?? '');
        self::assertSame('p1', $welcomes[0]['you'] ?? null);
    }

    public function testPlainTextRoutesToEchoLazily(): void
    {
        $client = $this->connect('c1');
        self::assertSame([], $client->sent, 'onOpen 不应主动发任何帧');

        $this->mux->onMessage($client, 'ping');
        $frames = $client->jsonFrames();
        self::assertSame('welcome', $frames[0]['type'] ?? null);
        self::assertSame('pong', $client->sent[count($client->sent) - 1] ?? null);

        $client->clear();
        $this->mux->onMessage($client, 'hello');
        self::assertSame(['echo:hello'], $client->sent, '同一连接第二次走 Echo 不再发 welcome');
    }

    public function testOnCloseFansOutToCoop(): void
    {
        $alice = $this->connect('c1');
        $this->mux->onMessage($alice, '{"t":"join","name":"Alice"}');
        $code = (string) ($alice->framesOfType('welcome')[0]['code'] ?? '');

        $bob = $this->connect('c2');
        $this->mux->onMessage($bob, '{"t":"join","name":"Bob","room":"' . $code . '"}');
        $alice->clear();

        $this->mux->onClose($bob);

        // P1 起断线保留座位进 60s 宽限（刷新可续位），roster 里该成员标记 online=false
        $rosters = $alice->framesOfType('roster');
        self::assertCount(1, $rosters);
        self::assertCount(2, $rosters[0]['players'] ?? []);
        $byId = [];
        foreach ($rosters[0]['players'] ?? [] as $pl) {
            $byId[$pl['id']] = $pl;
        }
        self::assertTrue($byId['p1']['online'] ?? null);
        self::assertFalse($byId['p2']['online'] ?? null);
    }
}