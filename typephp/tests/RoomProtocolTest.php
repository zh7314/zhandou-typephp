<?php

declare(strict_types=1);

namespace Tests;

use App\WebSocket\RoomProtocol;
use PHPUnit\Framework\TestCase;

final class RoomProtocolTest extends TestCase
{
    public function testDecodeRejectsNonEnvelope(): void
    {
        self::assertNull(RoomProtocol::decode('ping'));
        self::assertNull(RoomProtocol::decode('{}'));
        self::assertNull(RoomProtocol::decode('{"t":""}'));
        self::assertNull(RoomProtocol::decode('{"t":123}'));
        self::assertNull(RoomProtocol::decode('{"cmd":"ping"}'));
        self::assertNull(RoomProtocol::decode('[1,2,3]'));
    }

    public function testDecodeKeepsPayloadAndFields(): void
    {
        $frame = RoomProtocol::decode('{"t":"frame","seq":12,"d":{"p":[1,2,3]}}');
        self::assertNotNull($frame);
        self::assertSame('frame', RoomProtocol::type($frame));
        self::assertSame(12, RoomProtocol::seq($frame));
        self::assertSame(['p' => [1, 2, 3]], $frame['d'] ?? null);
    }

    public function testSeqRejectsNegativeAndNonInt(): void
    {
        self::assertSame(-1, RoomProtocol::seq(['t' => 'frame', 'seq' => -1]));
        self::assertSame(-1, RoomProtocol::seq(['t' => 'frame', 'seq' => '3']));
        self::assertSame(0, RoomProtocol::seq(['t' => 'frame', 'seq' => 0]));
        self::assertSame(-1, RoomProtocol::seq(['t' => 'frame']));
    }

    public function testEncodeRoundTripUnicode(): void
    {
        $raw = RoomProtocol::encode(['t' => 'roster', 'name' => '队员甲', 'url' => 'http://a/b']);
        self::assertStringContainsString('队员甲', $raw);
        self::assertStringNotContainsString('\\/', $raw);
        $decoded = RoomProtocol::decode($raw);
        self::assertSame('队员甲', $decoded['name'] ?? null);
    }

    public function testCleanName(): void
    {
        self::assertSame('Alice', RoomProtocol::cleanName("  Al\x01ice\n"));
        self::assertSame('', RoomProtocol::cleanName(" \t\n"));
        self::assertSame(4, mb_strlen(RoomProtocol::cleanName('一二三四五六', 4)));
    }

    public function testNewRoomCodeCharset(): void
    {
        for ($i = 0; $i < 50; $i++) {
            $code = RoomProtocol::newRoomCode();
            self::assertSame(4, strlen($code));
            self::assertMatchesRegularExpression('/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/', $code);
        }
        self::assertSame(6, strlen(RoomProtocol::newRoomCode(6)));
    }

    public function testHostOnlyAndControl(): void
    {
        self::assertTrue(RoomProtocol::isHostOnly('snapshot'));
        self::assertTrue(RoomProtocol::isHostOnly('result'));
        self::assertFalse(RoomProtocol::isHostOnly('frame'));
        self::assertFalse(RoomProtocol::isHostOnly('shot'));
        self::assertTrue(RoomProtocol::isControl('ready'));
        self::assertTrue(RoomProtocol::isControl('start'));
        self::assertTrue(RoomProtocol::isControl('kick'));
        self::assertTrue(RoomProtocol::isControl('result'));
        self::assertFalse(RoomProtocol::isControl('frame'));
        self::assertFalse(RoomProtocol::isControl('ping'));
    }

    public function testErrorFrameShape(): void
    {
        $frame = RoomProtocol::decode(RoomProtocol::error(RoomProtocol::ERR_ROOM_FULL, 'full'));
        self::assertNotNull($frame);
        self::assertSame('error', $frame['t'] ?? null);
        self::assertSame('room_full', $frame['code'] ?? null);
        self::assertSame('full', $frame['msg'] ?? null);
        self::assertArrayNotHasKey('ref', $frame);
    }
}