<?php

declare(strict_types=1);

namespace App\Wire;

use App\Controller\TestController;
use App\Service\Coop\CoopRoomRegistry;
use App\Service\Coop\MatchLedger;
use App\Service\Coop\RedisCoopRoomStore;

/**
 * 装配清单：`php tools/wire/generate.php` 读这些静态方法，生成 `App\Generated\Wire`。
 *
 * 约定（与 google/wire 的 provider 一致）：
 * - 一个方法 = 一种类型，参数就是它依赖的类型，返回类型就是它提供的类型；
 * - 参数只写「必须有」的类依赖；标量配置（端口号、超时）在方法体里自己读 `Repository::get()`；
 * - 只声明会被用到的东西：生成器从路由表的控制器出发做闭包，没被用到的 provider 不会进生成代码。
 *
 * 这些方法只在装配期各跑一次（每个 worker 启动时），不要在方法体里做 IO。
 *
 * 2026-12-12：MySQL 整条链路已从本项目摘掉（斗地主只跑 Redis），
 * `adminRepository()` provider 与 `TestController` 的 AdminRepository 依赖一并注释，
 * `TestController` 现在是零依赖的无状态控制器。
 */
final class Providers
{
    // public static function adminRepository(): AdminRepository
    // {
    //     return new AdminRepository((int) Repository::get('database.default_server', 1));
    // }

    public static function testController(): TestController
    {
        return new TestController();
    }

    /** Coop 房间注册表（HTTP 只读接口用；与 WS 侧共用同一套 Redis 键） */
    public static function coopRoomRegistry(): CoopRoomRegistry
    {
        return new CoopRoomRegistry(new RedisCoopRoomStore());
    }

    /** Coop 战绩只读查询（MySQL；DB 不可用时控制器降级 503） */
    public static function matchLedger(): MatchLedger
    {
        return new MatchLedger();
    }

    /** Coop HTTP 只读控制器（显式装配：生成器只对零参构造做隐式 new） */
    public static function coopController(): \App\Controller\CoopController
    {
        return new \App\Controller\CoopController(self::coopRoomRegistry(), self::matchLedger());
    }
}
