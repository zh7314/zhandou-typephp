<?php

/**
 * 无 PHPUnit 依赖的极简测试运行器（本机 vendor 里的 phpunit 包缺文件时用）。
 *
 * 用法：php .doubao/mini_phpunit_runner.php typephp/tests/RoomProtocolTest.php ...
 * 只实现本项目测试用到的断言；行为与 PHPUnit 一致（断言失败抛异常、每个测试方法前跑 setUp）。
 */

declare(strict_types=1);

namespace PHPUnit\Framework {
    class AssertionFailedError extends \RuntimeException
    {
    }

    class TestCase
    {
        protected function setUp(): void
        {
        }

        private function fail(string $msg): never
        {
            throw new AssertionFailedError($msg);
        }

        public function assertSame(mixed $expected, mixed $actual, string $msg = ''): void
        {
            if ($expected !== $actual) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . 'assertSame 失败：期望 ' . var_export($expected, true) . '，实际 ' . var_export($actual, true));
            }
        }

        public function assertTrue(mixed $cond, string $msg = ''): void
        {
            if ($cond !== true) {
                $this->fail($msg !== '' ? $msg : 'assertTrue 失败');
            }
        }

        public function assertFalse(mixed $cond, string $msg = ''): void
        {
            if ($cond !== false) {
                $this->fail($msg !== '' ? $msg : 'assertFalse 失败');
            }
        }

        public function assertNull(mixed $value, string $msg = ''): void
        {
            if ($value !== null) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . 'assertNull 失败，实际 ' . var_export($value, true));
            }
        }

        public function assertNotNull(mixed $value, string $msg = ''): void
        {
            if ($value === null) {
                $this->fail($msg !== '' ? $msg : 'assertNotNull 失败');
            }
        }

        public function assertCount(int $expected, array $haystack, string $msg = ''): void
        {
            if (count($haystack) !== $expected) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . 'assertCount 失败：期望 ' . $expected . '，实际 ' . count($haystack));
            }
        }

        public function assertNotEmpty(mixed $value, string $msg = ''): void
        {
            if (empty($value)) {
                $this->fail($msg !== '' ? $msg : 'assertNotEmpty 失败');
            }
        }

        public function assertIsInt(mixed $value, string $msg = ''): void
        {
            if (!is_int($value)) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . 'assertIsInt 失败，实际 ' . var_export($value, true));
            }
        }

        public function assertStringContainsString(string $needle, string $haystack, string $msg = ''): void
        {
            if (!str_contains($haystack, $needle)) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . "assertStringContainsString 失败：期望包含 {$needle}，实际 {$haystack}");
            }
        }

        public function assertStringNotContainsString(string $needle, string $haystack, string $msg = ''): void
        {
            if (str_contains($haystack, $needle)) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . "assertStringNotContainsString 失败：不应包含 {$needle}，实际 {$haystack}");
            }
        }

        public function assertMatchesRegularExpression(string $pattern, string $string, string $msg = ''): void
        {
            if (preg_match($pattern, $string) !== 1) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . "assertMatchesRegularExpression 失败：{$string} 不匹配 {$pattern}");
            }
        }

        public function assertGreaterThan(mixed $expected, mixed $actual, string $msg = ''): void
        {
            if (!($actual > $expected)) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . "assertGreaterThan 失败：{$actual} 不大于 {$expected}");
            }
        }

        public function assertLessThan(mixed $expected, mixed $actual, string $msg = ''): void
        {
            if (!($actual < $expected)) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . "assertLessThan 失败：{$actual} 不小于 {$expected}");
            }
        }

        public function assertArrayHasKey(int|string $key, array $array, string $msg = ''): void
        {
            if (!array_key_exists($key, $array)) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . "assertArrayHasKey 失败：缺少键 {$key}");
            }
        }

        public function assertArrayNotHasKey(int|string $key, array $array, string $msg = ''): void
        {
            if (array_key_exists($key, $array)) {
                $this->fail(($msg !== '' ? $msg . ' | ' : '') . "assertArrayNotHasKey 失败：不应有键 {$key}");
            }
        }
    }
}

namespace {
    require __DIR__ . '/../typephp/vendor/autoload.php';

    $files = array_slice($argv, 1);
    if ($files === []) {
        fwrite(STDERR, "usage: php mini_phpunit_runner.php <Test.php> [...]\n");
        exit(2);
    }

    $before = get_declared_classes();
    foreach ($files as $file) {
        require $file;
    }
    $newClasses = array_diff(get_declared_classes(), $before);

    $passed = 0;
    $failed = 0;
    foreach ($newClasses as $class) {
        if (!is_subclass_of($class, \PHPUnit\Framework\TestCase::class)) {
            continue;
        }
        $ref = new ReflectionClass($class);
        if ($ref->isAbstract()) {
            continue;
        }
        foreach ($ref->getMethods(ReflectionMethod::IS_PUBLIC) as $method) {
            if (!str_starts_with($method->getName(), 'test')) {
                continue;
            }
            $instance = $ref->newInstance();
            $setUp = $ref->getMethod('setUp');
            try {
                $setUp->invoke($instance);
                $method->invoke($instance);
                $passed++;
                echo "  [PASS] {$class}::{$method->getName()}\n";
            } catch (\Throwable $e) {
                $failed++;
                echo "  [FAIL] {$class}::{$method->getName()} -> {$e->getMessage()}\n";
            }
        }
    }

    echo "\n结果：{$passed} 通过，{$failed} 失败\n";
    exit($failed === 0 ? 0 : 1);
}