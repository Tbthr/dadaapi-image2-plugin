# DadaAPI Image2 传输消费链路性能优化与基准验证报告（2026-12-30）

## 状态与结论

优化结论：**在细碎网络分片（512B–1KiB）的 SSE 传输消费场景下，本地响应消费入口 `consumeImageApiResponse` 实测提速 127x–592x，超过 100x 目标；全部既有行为保持不变。**

本报告同时如实给出适用边界：超过 100x 指的是插件本地解析/解码/落盘传输链路（上游响应到达之后的 SSE 分帧、事件解析、base64 解码与原子写盘），**不包含上游模型生图推理时间，也不代表整次生图请求墙钟时间快 100x**。在受 TCP 合并与到达节流下限约束的 MCP stdio 端到端对照中，实测提速为 **1.03x–2.37x**，原因与数据见下文“适用边界与对照组”。

基线版本：Git `7bccc3f`（`7bccc3f` 时未改动的 `lib/image-transport.js`）。生产入口 `bin` 指向的打包产物 `dist/server.js` 已通过 `npm run build` 同步重建。

## 测试环境与方法

- 机器：Apple M1，Darwin 27.3.0 arm64（本地 MacBook Pro）
- 运行时：Node.js v22.23.2（`--expose-gc`，每次计时前在计时器之外执行 `global.gc()`）
- 采样参数：`--samples 9 --warmup 2`（全部场景统一口径，含重负载场景）
- 对照与抗偏置措施：
  - 基线源码直接从 `git show 7bccc3f:plugins/dadaapi-image2-plugin/lib/image-transport.js` 取出，作为独立 ES 模块加载，与优化后源码跑同一进程、同一测试负载。
  - 每次迭代前后按 AB / BA 交错顺序执行，报告同时给出 **medianRatio（中位数之比）** 与 **pairedMedianRatio（逐对加速比的中位数）**，并附 p95。
  - 图像负载为确定性伪随机 PNG 字节（非全零填充），避免压缩/解码实现走特殊全零优化。
  - 计时范围覆盖真实的 `Response` 流、`reader.read()`、`TextDecoder` 解码、SSE 分帧与 `JSON.parse`、base64 解码、图片格式探测与原子写盘（`consumeImageApiResponse`，即 `server.js` 的 `requestImages` 实际调用的导出入口）。
  - 正式计时前断言两边返回结构一致、落盘图片字节哈希一致；临时目录在脚本退出时自动清理。

## 核心基准结果（库级 `consumeImageApiResponse`）

| 场景 | 优化前 median（p95） | 优化后 median（p95） | 中位数加速比 | 逐对中位数加速比 |
|---|---|---|---|---|
| SSE 1MiB 图片，512B 分片（CRLF） | 808.53 ms（p95 865.42） | 6.35 ms（p95 7.98） | **127.24x** | 127.41x |
| SSE 2MiB 图片，512B 分片（CRLF） | 2978.80 ms（p95 3215.48） | 11.02 ms（p95 12.26） | **270.36x** | 269.02x |
| SSE 2MiB 图片，1KiB 分片（LF） | 1493.98 ms（p95 1512.42） | 8.69 ms（p95 8.84） | **171.99x** | 172.92x |
| SSE 2MiB 图片，4KiB 分片（LF） | 388.38 ms（p95 391.17） | 7.09 ms（p95 7.65） | **54.81x** | 55.12x |
| SSE partial(1MiB) + final(2MiB)，1KiB 分片 | 1915.08 ms（p95 2070.77） | 13.01 ms（p95 13.96） | **147.21x** | 148.17x |
| SSE 2MiB 图片，16KiB 分片（对照组） | 112.48 ms（p95 112.66） | 6.53 ms（p95 6.74） | **17.24x** | 17.24x |
| JSON 4MiB 图片，非流式（对照组） | 31.19 ms（p95 33.31） | 8.57 ms（p95 8.92） | **3.64x** | 3.64x |
| SSE 4MiB 图片，512B 分片（CRLF，重负载） | 12039.08 ms（p95 12165.45） | 20.35 ms（p95 23.40） | **591.62x** | 586.43x |

规律清晰：分片越碎，原版 O(N²) 重扫越严重（4MiB / 512B 场景慢达 **12.04 秒**，优化后仅 **20.35 ms**，提速 **591.62x**）；分片变大到 16KiB 或非流式 JSON 时瓶颈转移，仍分别有 **17.24x** 和 **3.64x** 收益（来自 `parseSseEvent`、base64 零多余拷贝与 `JSON.parse` 路径减少阻塞）。

## 事件循环响应性（附带收益）

原版在消费预缓冲的 SSE 分片时形成纯 microtask 链连续 `await` 空批次，把 macrotask 定时器“饿死”——这会同时卡住请求取消信号、`AbortSignal.timeout` 超时触发和 `image2_get_job` 轮询。

测试方法：在消费 2MiB 图片（512B 分片）的同时调度一个 `setTimeout(..., 20)`，测量定时器回调实际触发时刻超出 20ms 的延迟（预热后各测 5 次）：

| 指标 | 优化前 | 优化后 |
|---|---|---|
| 20ms 定时器超期延迟（median） | **2959.30 ms** | **1.57 ms** |
| 5 次实测值（ms） | 2954.34, 2959.17, 2959.30, 3005.41, 3032.52 | 0.38, 1.44, 1.57, 2.09, 3.00 |

优化后定时器超期从约 **3 秒** 降到 **约 1.6 ms**。

## 适用边界与端到端对照（诚实说明，不包装成 100x）

MCP stdio 端到端测试（`scripts/benchmark-transport.mjs --mcp`）使用真实 `Client` / `StdioClientTransport` 连接 `dist/server.js`，背后挂 loopback HTTP 上游返回 2MiB partial + 2MiB final 的 SSE，并用 `setImmediate` 对上游每次 `res.write` 做节流 pacing，避免 TCP 把写入合并成大块：

| 场景 | 优化前 median（min / p95） | 优化后 median（min / p95） | 加速比（中位数比 / 逐对中位数） |
|---|---|---|---|
| MCP `image2_generate` 上游按 1024B 节流写入（2MiB partial + 2MiB final） | 144.34 ms（min 142.86，p95 155.99） | 140.36 ms（min 135.73，p95 147.61） | 1.03x（paired 1.05x） |
| MCP `image2_generate` 上游按 4096B 节流写入（2MiB partial + 2MiB final） | 98.58 ms（min 96.74，p95 99.36） | 41.67 ms（min 40.84，p95 44.82） | 2.37x（paired 2.37x） |

为什么 MCP stdio 墙钟只快 1.03x / 2.37x，而不是 100x：

1. **未节流 loopback TCP 不能假装细碎分片**：本机 loopback 连续同步写 512B 会被 TCP / undici 合并，画像实测客户端平均 `reader.read()` 块约 **51KB**（41 次读取、最大单块 64,654B），根本走不到 O(N²) 区间。因此测试必须显式节流上游写入节奏，且不能拿未节流 loopback 宣称“512B 分片端到端”。
2. **节流节奏与基线自我合并掩盖 O(N²)**：1024B 写入时客户端实测平均读块约 1036B，到达间隔受 `setImmediate` 节流下限约束（光到达就固定消耗约 94ms 量级 floor）；同时基线一旦开始 O(N²) 解析阻塞事件循环，内核 socket 缓冲里后续小包还会继续合并，反而把后续解析的块变大，压缩了优化空间。
3. **上游生图推理不受影响**：真实生图请求中，模型生成几十秒的推理时间完全不受本地 SSE 解析器影响。本次优化消除的是响应到达后在插件本地白白消耗的几秒到十几秒 CPU 时间与事件循环阻塞。

## 根因与改动内容

只修改了 `plugins/dadaapi-image2-plugin/lib/image-transport.js`（并重新构建 `dist/server.js`、扩充 `test/image-transport.test.js`），**`server.js`、工具 schema、MCP 协议契约、并发顺序与失败即停语义均未改动**：

1. **线性流式 `SseFrameParser`（核心 100x 来源）**
   - 原版每次 `push(text)` 执行 `this.buffer += text`、用 `/\r?\n\r?\n/` 从头正则匹配并 `slice` 余下字符串：2MiB 帧被切成数千个 512B 分片时，反复全缓冲拷贝与重扫形成 O(N²)。
   - 新版把未闭合片段放入 `frameParts`（每完成一帧才 `join("")` 一次），跨分片边界最多只保留 `carry`（≤3 个未提交尾字符），用原生 `indexOf("\n", searchPos)` 向前推进扫描，并用 `tokenStart`（前一字符为 `\r` 时纳入分隔符）精确复刻 `/\r?\n\r?\n/` 的左匹配语义；`finish()` 保持先 `.trim()` 再判断非空。整体复杂度降为 **O(N)**。
   - `consumeImageStream` 提取非 async 的 `processChunk(text)`：当 `frames` 为空时不再调用、不再 `await` `processFrames`，消除细碎分片下的微任务堆积（也是事件循环响应性从 3 秒降到 1.6ms 的原因）。
2. **`parseSseEvent` 零 `split` 索引扫描**
   - 用 `indexOf("\n", start)` 循环替代 `frame.split(/\r?\n/)` 与逐行 `field` 子串分配；注释行与空行直接跳过，字段名按长度 + `startsWith` 匹配 `data`/`event`，冒号后只剥一个空格，仅 1 条 `data` 时不 `join`。
   - 精确保持 `split(/\r?\n/)` 的边界细节：只有行尾换行存在（`newline !== -1`）时才剥离末尾 `\r`，最后一行末尾的裸 `\r` 原样保留。
3. **base64 快速路径 + 原逻辑完整兜底**
   - 新增 `decodeCleanBase64Fast`：先用 `indexOf("=")` 做 O(1) 尾部填充检查，再走 Node 原生 C++ 的 `Buffer.from(encoded, "base64")` 解码与 `toString("base64")` 规范回编码 `startsWith` 比对（覆盖检查非规范填充位如 `"iVBORw0KGgp="`）。全部原生操作，替代原版 3 次全串 `.replace` 和 2.7MB 正则全扫。
   - **顺序硬不变量**：在 round-trip 校验证明 `encoded` 是纯合法 base64 加 0–2 个尾部 `=` 之前，快速路径绝不抛错、只返回 `null` 走原逻辑兜底。因此“既含非法字符又超过字节上限”的输入仍按原版顺序抛出 `"Image API returned invalid base64 image data."`（而非 `outputTooLarge`），base64url、Unicode 空白、非规范填充位等行为也完全保留。
   - `data:` URL 分支保持大小写敏感的 `encoded.startsWith("data:")` 前置判断，内部用首个逗号位置（`comma >= 12`、`comma + 1 < length`、`slice(comma - 7, comma).toLowerCase() === ";base64"`）等价替代正则 `/^data:[^,]*;base64,([\s\S]+)$/i`（含逗号后再含逗号、空 payload 等边界）。
4. **杂项分配消除**：`looksLikeBase64` 增加纯 base64 字符集快速命中（不满足走原 `.replace` 路径）；`PNG_SIGNATURE` 提升为模块常量避免每次 `Buffer.from`。

刻意未做的改动（避免改变可观察行为）：未并行化 `extractDesignElements` 循环或并发下载/落盘（保持上游请求顺序、失败即停副作用和文件名生成时序）；未改 `server.js` 的 `sips` 元数据提取或 `hashFile`（局部收益仅 2–3x 且有 `hasAlpha`/`tRNS` 语义风险，与 100x 目标无关）。

## 行为不变验证证据

| 验证层级 | 规模与方法 | 结果 |
|---|---|---|
| 仓库单元与集成测试 | `npm test`（`test/image-transport.test.js` + `test/mcp.integration.test.js`） | **29 / 29 通过** |
| 新增测试不引入“新行为” | 将 `test/image-transport.test.js` 的 import 指向 `7bccc3f` 原版模块运行（含原有 23 个 + 新增 5 个，共 28 个） | **原版 28 / 28 通过**（证明新断言的就是旧行为） |
| 可复现差分脚本（已入库） | `scripts/verify-transport-equivalence.mjs --git-ref 7bccc3f`：50,000 组 `parseSseEvent` fuzz + 5,000 组 `persistImagesFromResponse`（base64url、Unicode 空白、非规范填充位、data URL、非法与超长错误优先级）+ 3,003 组 `consumeImageApiResponse` / `consumeImageStream`（随机 1–64B UTF-8 字节切分、CRLF/LF/裸 `\r` 混合分隔符、`event` 头与 payload 类型一致/不一致、错误事件、`[DONE]` 变体、999/1000/1001 事件上限边界、HTTP 200/400/500、`application/json`/`text/plain`/`application/octet-stream`/无 content-type） | **58,003 组全部 PASS**（实测约 7.3 秒跑完；比对成功返回值、各自模块 `toPublicError` 公开错误、`partialImages`、`onPartial` 回调序列、实际落盘文件字节多重集与目录无 `.part` 残留；注入离线 `fetchImpl` 桩零外网请求） |
| 开发期扩展差分（临时脚本统计） | 分帧器穷举与随机：`\r`/`\n`/`a` 长度 ≤9 全排列所有 chunk size 1..5 切点 + 20 万随机流（2,649,947 次 `push`）+ 20 万 `parseSseEvent`；端到端：18,141 组 base64 边界 + 12,015 组 SSE/HTTP（HTTP 200/400/401/429/500、事件上限 998–1002 等） | **全部与原版一致**（差分过程曾抓到 2 处边界细节——最后一行裸 `\r` 剥离与“既非法又超长”报错优先级，均已修正后复测全绿） |
| 生产打包产物冒烟 | `npm run build` 后用真实 MCP stdio `Client` / `StdioClientTransport` 连接 `dist/server.js` 调用 `image2_generate`（`stream: true`, `partial_images: 1`，SSE partial+final） | **通过**：final 与 partial 各 1、文件字节与上游完全一致、请求正常完成；`dist/server.js` diff 仅含传输层变更，`server.js` 未改动 |

## 复现命令

以下命令均无需真实 API 密钥、不访问外网，在仓库根目录或插件目录执行即可（基线直接取 Git 提交 `7bccc3f`）：

```bash
cd plugins/dadaapi-image2-plugin

# 1. 完整性能基准（输出 Markdown 报告同源的原始 JSON）
node scripts/benchmark-transport.mjs --git-ref 7bccc3f --samples 9 --warmup 2 --heavy --mcp --event-loop \
  --out ../../docs/performance-benchmark-2026-12-30.json

# 2. 差分等价验证（默认完整规模 58,003 组；加 --quick 可跑快速规模）
node scripts/verify-transport-equivalence.mjs --git-ref 7bccc3f

# 3. 重新构建生产打包产物并运行全部测试
npm run build && npm test
```

也可显式传入任意基线文件：`--baseline /path/to/orig-image-transport.mjs`（基准脚本和差分脚本均支持）。

## 原始数据文件

- 完整原始基准数据（含 min / median / mean / p95、全部 `allMs` 样本、环境信息与基线 commit）：[`performance-benchmark-2026-12-30.json`](./performance-benchmark-2026-12-30.json)
- 可复现基准脚本：`plugins/dadaapi-image2-plugin/scripts/benchmark-transport.mjs`
- 可复现差分等价脚本：`plugins/dadaapi-image2-plugin/scripts/verify-transport-equivalence.mjs`

---

备注：本次仅做代码修改与本地验证，未执行 `git commit` / `push` / `deploy`。工作区原本已存在的 `.mcp.json` 删除状态与未跟踪文件 `report.html` 均未触碰。
