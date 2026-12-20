<?php

declare(strict_types=1);

namespace Tests\Support;

use TypePhpSkeleton\Contracts\ConnectionInterface;

/**
 * WS 单元测试用的内存连接：把 send 的内容记进 $sent，close 只打标记。
 */
final class FakeWsConnection implements ConnectionInterface
{
    /** @var list<string> */
    public array $sent = [];

    public bool $closed = false;

    public function __construct(private readonly string $id)
    {
    }

    public function id(): string
    {
        return $this->id;
    }

    public function send(string $data): bool
    {
        if ($this->closed) {
            return false;
        }
        $this->sent[] = $data;

        return true;
    }

    public function close(): void
    {
        $this->closed = true;
    }

    /**
     * @return array<string, mixed>
     */
    public function lastJson(): array
    {
        $last = $this->sent[count($this->sent) - 1] ?? '';
        $decoded = json_decode($last, true);

        return is_array($decoded) ? $decoded : [];
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function jsonFrames(): array
    {
        $frames = [];
        foreach ($this->sent as $raw) {
            $decoded = json_decode($raw, true);
            if (is_array($decoded)) {
                $frames[] = $decoded;
            }
        }

        return $frames;
    }

    /** @return list<array<string, mixed>> 只取指定 t 的帧 */
    public function framesOfType(string $t): array
    {
        $out = [];
        foreach ($this->jsonFrames() as $frame) {
            if (($frame['t'] ?? null) === $t) {
                $out[] = $frame;
            }
        }

        return $out;
    }

    public function clear(): void
    {
        $this->sent = [];
    }
}