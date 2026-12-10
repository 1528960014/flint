# 重录 Arc 基线

在仓库根目录运行：

```sh
pnpm --filter @flint/web-ui-next exec playwright install chromium
pnpm --filter @flint/web-ui-next exec node --test tests/visual/metrics.test.mjs
pnpm --filter @flint/web-ui-next polish:capture
```

已缓存该版本 Chromium 和 ffmpeg 时跳过第一行。在 Linux CI 新镜像上，可用 Playwright 的 `install --with-deps chromium` 准备系统依赖。不要借用日常 Chrome、Electron 用户目录、真实工作区、凭据或已启动的开发服务。

脚本自己启动 loopback 临时端口上的 Vite；不读取产品 Vite 配置或 env 文件，不构建、不写共享 dist。每个任务用独立、非持久的 Chromium 上下文和内存宿主数据。**shell** 场景加载本包真实入口；**recipe** 场景加载本目录样机，是交互底座的证据，不是业务已迁移的证据。

打开 `docs/polish/baseline/index.html` 看截图和 WebM；同目录 `metrics.json` 含阈值、原始交互样本、计数和环境，可离线阅读。报告虽能生成，进程仍会因超标、缺测、交互断言或采集失败而**非零退出**。不要用多轮取最好或增加空闲时间稀释慢帧。比较两轮时固定视口、DPR、浏览器版本及录屏设置；记录是否热加载、机器负载。目标及人工验收项见 [BENCHMARKS](../../docs/polish/BENCHMARKS.md)。
