<?php

declare(strict_types=1);

namespace App\Controller;

use TypePhpSkeleton\Contracts\Request;
use TypePhpSkeleton\Contracts\Response;

/**
 * 运行时自检入口（`GET /doctor`）。
 *
 * 默认只回环境信息（要被健康检查轮询，必须便宜）：PHP / SAPI / 扩展 / worker 状态。
 */
final class IndexController
{
    /**
     * 首页：`GET /` 直接把 `public/index.html` 原样返回。
     *
     * 静态文件管道对 `/` 是明确的「交给路由」分支（不是文件，也没有 index 回退），
     * 所以必须在路由表里显式登记，否则浏览器打开 `http://host:9501/` 只会拿到
     * `{"code":404,"message":"not found: /"}`。
     */
    public function home(Request $request): Response
    {
        $path = (string) \TypePhpSkeleton\Config\Repository::get('server.public_path', 'public') . '/index.html';

        // 首页必须每次回源：它里面的 game.js?v= / styles.css?v= 是每次构建重写的版本号，
        // 一旦浏览器把这份 HTML 缓存住，就会一直去加载旧包（表现：前端改了但界面没变）。
        // 静态文件管道（/index.html）自己带 must-revalidate + ETag，走路由的 `/` 没有，
        // 所以这里显式补上 no-store。
        return Response::file($path, 'text/html; charset=utf-8')
            ->withHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
            ->withHeader('Pragma', 'no-cache')
            ->withHeader('Expires', '0');
    }

    public function doctor(Request $request): Response
    {
        $payload = [
            'php' => PHP_VERSION,
            'sapi' => php_sapi_name(),
            'pdo_mysql' => extension_loaded('pdo_mysql'),
            'swoole' => extension_loaded('swoole'),
            'config' => [
                'app' => (string) \TypePhpSkeleton\Config\Repository::get('app.name', 'TypePhpSkeleton'),
                'version' => (string) \TypePhpSkeleton\Config\Repository::get('app.version', '0.0.0'),
            ],
            // master 模式：worker 数 / 各 worker 的 pid 与处理量（由 MasterHttpServer 定时落盘）
            'workers' => \Support\WorkerStatus::read(),
            // Saltline Coop（本 worker 视角）：房间/连接/转发/丢弃/踢人 + 协议限额
            'coop' => \App\Server\MasterHttpServer::coopStats() ?? [
                'enabled' => (bool) \TypePhpSkeleton\Config\Repository::get('coop.enabled', true),
                'transport' => (string) \TypePhpSkeleton\Config\Repository::get('coop.transport', 'swoole'),
                'active' => false,
            ],
        ];

        // 健康检查默认必须便宜；`?aot=1` 才跑语言级探针（门禁用来判定 Zend 绿、二进制是否走样）
        if ($request->queryParam('aot', '') === '1') {
            $payload['aot'] = \Support\AotCompat::summarize(\Support\AotCompat::run());
        }

        return Response::json($payload);
    }
}
