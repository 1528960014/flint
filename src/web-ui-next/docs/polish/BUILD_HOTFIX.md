# P0：默认 renderer 产物在 Electron 挂载前白屏

**2026-12-10，Windows，Vite 7.3.1 / Rollup 4.57.1 / Electron 35.7.5。** 默认构建的跨 chunk 静态环为 **0**；真实 `--ui-next` 宿主挂载 Home，未捕获异常和 `exports` 错误均为 **0**。本次只构建 renderer，没有制作桌面包、提交或推送。

## 根因与改法

旧 M0 策略打开 `onlyExplicitManualChunks`，但只点名包家族，没有分配其余静态依赖。用相同应用源码、在系统临时目录恢复这组规则后，Vite 退出 **0**，实际输出却有一个含三块的强连通分量：

```text
index → vendor-base-ui → index
index → vendor-skin    → index
```

这不是正常的「动态打开场景、场景静态引用公共代码」。两个 vendor 都**静态**导入了入口：`@floating-ui/utils`、`use-sync-external-store/shim` 的 CJS 包装，以及 `picocolors`、`__vite-browser-external` 等原来都在入口。旧产物的异常栈从 `vendor-skin` 回到入口的 `picocolors` 初始化函数；执行 `dn.exports = t()` 时包装对象还没有初始化。隔离 Electron 对照中 preload 桥已存在，但 Home 和 shell ready 标记都未出现。

- **分配：** 保留 `onlyExplicitManualChunks: true` 和 M0 家族表。对未点名的包模块及 Vite 虚拟模块，按静态 importer 图归并相互依赖的模块，再按使用方分配：一家独用跟随该家族，多家共享进共享块，仅由应用使用的交回 Rollup。只用 Rollup 的 `importers`，不减去 `dynamicImporters`：同一调用方可以同时使用两种导入，静态边不能丢。修复后上述两组代码分别归入 Base UI 和 skin，不再反向导入入口。
- **门禁：** 在 `generateBundle` 的 `order: 'post'` 阶段检查最终 `OutputChunk.imports`；任何跨文件静态环都使构建失败。从入口沿静态边检查真实模块 ID，防止重引擎藏进改名的普通块。动态边不算初始化环。负对照仅恢复旧分配、保留门禁，构建以 `Static chunk cycle: …index… → …vendor-base-ui… → …index…` **退出 1**。
- **测试：** 移除「已有 dist 才跑」和对压缩 JS 的正则猜测。分包测试每次用生产配置实际构建（`write: false`），检查 Rollup 返回的最终产物，不改磁盘上的 Electron 测试产物。

## 体积：同源 A/B

两张图中实际出现的 271 个应用源码模块 ID 相同，构建前后这些输入的内容哈希未变。单位为**字节**，每格为「磁盘原始 / 单文件 gzip」。左列使用旧显式匹配，右列使用默认修复配置。首屏**静态**预算 = HTML 入口的去重静态 JS 闭包 + HTML 链接的 CSS；不把整个 dist、动态 Home 场景、HTML 本身或运行耗时混入此指标。

| 产物 | 旧规则 | 修复后 |
| --- | ---: | ---: |
| 入口 JS | 280,125 / 89,347 | **256,339 / 80,147** |
| vendor-base-ui | 262,602 / 87,333 | 284,657 / 95,590 |
| vendor-react | 222,209 / 69,198 | 222,209 / 69,198 |
| vendor-skin | 134,696 / 50,272 | 135,726 / 50,746 |
| vendor-runtime | 1,858 / 971 | 1,858 / 971 |
| **静态 JS（均 5 块）** | **901,490 / 297,121** | **900,789 / 296,652** |
| HTML 链接的 CSS（1 块） | 70,444 / 13,192 | 70,444 / 13,192 |
| **静态 JS + CSS** | **971,934 / 310,313** | **971,233 / 309,844** |

入口 `index-CaJW8qRM.js` → `index-BekMnmBC.js`，原始少 **23,786 B**，gzip 少 **9,200 B**；不把移入 vendor 的字节算作消失：静态 JS 合计实际少 **701 B**（gzip **469 B**）。修复后 `vendor-shared` 为 18,922 / 6,371，**不在**首屏静态闭包。

### 重包的证据边界

- 默认应用图实际包含冷块 Monaco（3,855,425 B）、xterm（619,138 B）、Shiki（106,204 → 177,564 B，传递依赖随引擎归组）和 **16** 个 Shiki 语言块（合计 1,092,263 B）。它们均不在首屏静态 JS。Vite 的大块体积提示仍保留，不是循环警告。
- PDF、Tiptap、Mermaid、ECharts、KaTeX 的消费代码存在，但本次默认入口图没有到达相应适配器，故**没有为未使用的功能强行造包**。第二个产物测试只在内存 HTML 中增加动态意图，保留同一应用、真实包、eager vendor 和默认分包配置。实际生成 `lazy-pdf-reader`、`lazy-pdf-worker`、`lazy-pdf-export`、`lazy-tiptap`、`lazy-mermaid`、`lazy-echarts`、`lazy-katex`、`lazy-shiki` 八块，以及独立 PDF worker 资源。逐个意图沿静态边检查只开启对应家族，并核对块内确有该包渲染的代码；入口不含任何重引擎。

## 验收

| 项目 | 实测结果 |
| --- | --- |
| 默认 `pnpm run build` | 裸构建退出 0，无 `Circular chunk`；65 个 JS chunk，入口与任一 vendor 之间无静态环。与带旁路审计的默认构建逐文件核对，全部 71 个产物 SHA-256 相同 |
| `tests/chunk-rules.test.ts` / `tests/eslint-fences.test.ts` | **118/118 + 17/17**；含原路径用例、闭包和两次真实产物检查 |
| `pnpm run type-check` / 白名单 TypeScript 文件 ESLint | 均退出 0 |
| 附加检查：整包 `pnpm run lint` | 本次最终复查退出 1，仅并行新增的 `tests/visual/sampler.mjs:1`（`performance`）与 `tests/visual/scenes.mjs:1`（`document`）报未使用变量；不属于 17 条护栏或本次改动，未越过白名单修改或屏蔽 |
| 生产 Electron `--ui-next` | `flint://app/index.html` 选中所测默认入口；preload 桥、`[data-flint-shell="ready"]`、`[data-scene="home"]` 均存在。导航前监听控制台和 CDP：未捕获异常 0，无 `exports` 错误。启动至 Home 实际解析 14 个 JS 文件，无重包或语法包；加上两块 CSS，对应磁盘 1,015,395 B（逐文件 gzip 327,608 B） |
| 原样 `test:electron:polish` | 退出 0：112 次 HWND 命中；Home 空闲 10s 无 rAF；宽度/方向/缩放、dock/Sheet 焦点、键盘/IME、12 组皮肤/模式、减动效及脏设置守卫全部通过 |

生产启动探针用 `tests/electron/sandbox.mjs` 的 `sandboxEnv` 创建一次性 home、产品数据、配置、日志和 Chromium 目录，显式传 `--ui-next --user-data-dir=<临时目录>`，在创建窗口前挂监听并启动**已有的生产 main/preload 和 daemon**。仅旧规则对照把 URL 指到临时基线；修复验证**没有 dev URL 或轨道环境覆盖**。polish 则按其原有方式用独立临时 profile、fixture preload 和同一磁盘 dist 验原生窗口，两者不互相替代。未使用生产用户资料；未做远程场景或安装包验证。

复验命令（`src/web-ui-next` 下；Windows Git Bash）：

```bash
pnpm run build
pnpm exec vitest run tests/chunk-rules.test.ts tests/eslint-fences.test.ts
pnpm run type-check
pnpm exec eslint vite.config.ts build/chunk-rules.ts tests/chunk-rules.test.ts
ELECTRON_BINARY="$(node -p "require('../apps/electron/node_modules/electron')")" pnpm run test:electron:polish
```

如需导出每块的模块和静态边，可为构建设 `FLINT_CHUNK_AUDIT=<系统临时目录中的绝对 JSON 路径>`；默认不随 dist 发布。此次写入限于 `vite.config.ts`、M0 模块 `build/chunk-rules.ts`、`tests/chunk-rules.test.ts` 和本报告；复用工作树中原有的 `build/chunk-graph.ts`，未改写该文件或其他车道。
