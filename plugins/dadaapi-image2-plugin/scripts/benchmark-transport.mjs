#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..");
const CURRENT_MODULE = path.join(PLUGIN_ROOT, "lib", "image-transport.js");
const BASELINE_GIT_PATH = "plugins/dadaapi-image2-plugin/lib/image-transport.js";

// Re-exec with --expose-gc so every timed iteration can collect garbage outside the timer.
if (typeof global.gc !== "function") {
  const child = spawnSync(
    process.execPath,
    ["--expose-gc", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: "inherit", env: process.env }
  );
  process.exit(child.status ?? 1);
}

const args = parseArgs(process.argv.slice(2));
const samples = positiveInt(args.samples, 9);
const warmup = nonNegativeInt(args.warmup, 2);
const includeMcp = Boolean(args.mcp);
const includeHeavy = Boolean(args.heavy);
const includeEventLoop = Boolean(args["event-loop"]);

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image2-bench-"));
let cleanupInProgress = false;
process.on("exit", () => {
  if (!cleanupInProgress) fs.rmSync(scratchRoot, { recursive: true, force: true });
});

try {
  const baselineSource = resolveBaselineSource(args, scratchRoot);
  const baselineFile = path.join(scratchRoot, "baseline-transport.mjs");
  fs.writeFileSync(baselineFile, baselineSource);
  const baselineMod = await import(pathToFileURL(baselineFile).href);
  const currentMod = await import(pathToFileURL(CURRENT_MODULE).href);

  const env = {
    node: process.version,
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model || "unknown",
    baselineRef: args["git-ref"] || null,
    baselinePath: args.baseline ? path.resolve(args.baseline) : null,
    samples,
    warmup,
    gcBetweenSamples: true,
    startedAt: new Date().toISOString()
  };

  const filter = typeof args.filter === "string" ? args.filter : null;
  const scenarios = buildScenarios(includeHeavy).filter((s) => !filter || s.name.includes(filter));
  const results = [];

  for (const scenario of scenarios) {
    const result = await benchmarkLibraryScenario(scenario, baselineMod, currentMod, {
      samples,
      warmup,
      scratchRoot
    });
    results.push(result);
    console.log(formatRow(result));
  }

  let mcpResults = [];
  if (includeMcp) {
    mcpResults = await benchmarkMcpEndToEnd({
      baselineSource,
      currentSource: fs.readFileSync(CURRENT_MODULE, "utf8"),
      samples: Math.max(3, Math.min(samples, 5)),
      warmup: Math.min(warmup, 1),
      scratchRoot
    });
    for (const result of mcpResults) console.log(formatRow(result));
  }

  let eventLoopResult = null;
  if (includeEventLoop) {
    eventLoopResult = await benchmarkEventLoopResponsiveness(baselineMod, currentMod, scratchRoot);
    console.log(
      `20ms timer lateness during 2MiB SSE @512B consume: before median ${eventLoopResult.beforeMedianMs.toFixed(2)} ms -> after median ${eventLoopResult.afterMedianMs.toFixed(2)} ms`
    );
  }

  const report = { env, results, mcpResults, eventLoopResult };
  if (args.out) {
    fs.writeFileSync(path.resolve(args.out), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nJSON report written to ${path.resolve(args.out)}`);
  }
  console.log("\nSummary (median before -> after, ratio of medians, median paired speedup):");
  for (const r of [...results, ...mcpResults]) {
    console.log(
      `- ${r.name}: ${r.before.medianMs.toFixed(2)} ms -> ${r.after.medianMs.toFixed(2)} ms | ` +
      `${r.medianRatio.toFixed(2)}x (paired median ${r.pairedMedianRatio.toFixed(2)}x)`
    );
  }
} finally {
  cleanupInProgress = true;
  fs.rmSync(scratchRoot, { recursive: true, force: true });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith("--")) continue;
    const key = item.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function nonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function resolveBaselineSource(options, scratchDir) {
  if (options.baseline) {
    return fs.readFileSync(path.resolve(options.baseline), "utf8");
  }
  const ref = options["git-ref"];
  if (!ref) {
    throw new Error("Pass --baseline <original image-transport.js path> or --git-ref <commit> for before/after comparison.");
  }
  const content = execFileSync("git", ["show", `${ref}:${BASELINE_GIT_PATH}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  fs.writeFileSync(path.join(scratchDir, ".gitkeep"), "");
  return content;
}

// Deterministic PRNG so both implementations receive byte-identical, non-repetitive payloads.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makePngBytes(sizeBytes, seed) {
  const random = mulberry32(seed);
  const bytes = Buffer.alloc(sizeBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  for (let i = 8; i + 4 <= sizeBytes; i += 4) {
    const n = Math.floor(random() * 0x100000000);
    bytes.writeUInt32LE(n, i);
  }
  return bytes;
}

function sseFrame(eventName, payload, crlf) {
  const nl = crlf ? "\r\n" : "\n";
  const lines = [`event: ${eventName}`, `data: ${JSON.stringify(payload)}`];
  return `${lines.join(nl)}${nl}${nl}`;
}

function toByteChunks(text, chunkSize) {
  const bytes = new TextEncoder().encode(text);
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize)));
  }
  return chunks;
}

function makeStreamResponse(chunks, contentType) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  }), {
    status: 200,
    headers: contentType ? { "content-type": contentType } : {}
  });
}

function buildScenarios(includeHeavy) {
  const partialB64 = makePngBytes(1024 * 1024, 101).toString("base64");
  const finalB64_1MiB = makePngBytes(1024 * 1024, 202).toString("base64");
  const finalB64_2MiB = makePngBytes(2 * 1024 * 1024, 303).toString("base64");
  const finalB64_4MiB = makePngBytes(4 * 1024 * 1024, 404).toString("base64");

  const completed1MiBCrlf = sseFrame("image_generation.completed", {
    type: "image_generation.completed", b64_json: finalB64_1MiB, usage: { total_tokens: 1000 }
  }, true) + "data: [DONE]\r\n\r\n";

  const completed2MiBCrlf = sseFrame("image_generation.completed", {
    type: "image_generation.completed", b64_json: finalB64_2MiB, usage: { total_tokens: 2000 }
  }, true) + "data: [DONE]\r\n\r\n";

  const completed2MiBLf = sseFrame("image_generation.completed", {
    type: "image_generation.completed", b64_json: finalB64_2MiB, usage: { total_tokens: 2000 }
  }, false) + "data: [DONE]\n\n";

  const realisticStream = [
    sseFrame("image_generation.queued", { type: "image_generation.queued", status: "queued" }, false),
    sseFrame("image_generation.in_progress", { type: "image_generation.in_progress", status: "in_progress" }, false),
    sseFrame("image_generation.partial_image", { type: "image_generation.partial_image", b64_json: partialB64 }, true),
    sseFrame("image_generation.completed", { type: "image_generation.completed", b64_json: finalB64_2MiB, usage: { total_tokens: 3000 } }, true),
    "data: [DONE]\r\n\r\n"
  ].join("");

  const json4MiB = JSON.stringify({
    data: [{ b64_json: finalB64_4MiB }],
    usage: { total_tokens: 4000 }
  });

  const list = [
    { name: "SSE 1MiB image, 512B chunks (CRLF)", kind: "sse", text: completed1MiBCrlf, chunkSize: 512, contentType: "text/event-stream", imageBytes: 1024 * 1024 },
    { name: "SSE 2MiB image, 512B chunks (CRLF)", kind: "sse", text: completed2MiBCrlf, chunkSize: 512, contentType: "text/event-stream", imageBytes: 2 * 1024 * 1024 },
    { name: "SSE 2MiB image, 1KiB chunks (LF)", kind: "sse", text: completed2MiBLf, chunkSize: 1024, contentType: "text/event-stream", imageBytes: 2 * 1024 * 1024 },
    { name: "SSE 2MiB image, 4KiB chunks (LF)", kind: "sse", text: completed2MiBLf, chunkSize: 4096, contentType: "text/event-stream", imageBytes: 2 * 1024 * 1024 },
    { name: "SSE partial(1MiB)+final(2MiB), 1KiB chunks", kind: "sse", text: realisticStream, chunkSize: 1024, contentType: "text/event-stream", imageBytes: 3 * 1024 * 1024, hasPartial: true },
    { name: "SSE 2MiB image, 16KiB chunks (control)", kind: "sse", text: completed2MiBLf, chunkSize: 16384, contentType: "text/event-stream", imageBytes: 2 * 1024 * 1024 },
    { name: "JSON 4MiB image, non-stream (control)", kind: "json", text: json4MiB, chunkSize: 65536, contentType: "application/json", imageBytes: 4 * 1024 * 1024 }
  ];

  if (includeHeavy) {
    const completed4MiB = sseFrame("image_generation.completed", {
      type: "image_generation.completed", b64_json: finalB64_4MiB, usage: { total_tokens: 4000 }
    }, true) + "data: [DONE]\r\n\r\n";
    list.push({
      name: "SSE 4MiB image, 512B chunks (CRLF, heavy)",
      kind: "sse",
      text: completed4MiB,
      chunkSize: 512,
      contentType: "text/event-stream",
      imageBytes: 4 * 1024 * 1024
    });
  }

  for (const item of list) item.chunks = toByteChunks(item.text, item.chunkSize);
  return list;
}

function stripPaths(value, outputDir) {
  if (Array.isArray(value)) return value.map((item) => stripPaths(item, outputDir));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === "path" && typeof val === "string") {
      const content = fs.readFileSync(val);
      out.path = `${path.extname(val)}:${content.length}:${content.subarray(8, 24).toString("hex")}`;
      // Also verify full byte content via deterministic hash below.
      out.__fileHash = hashBuffer(content);
    } else {
      out[key] = stripPaths(val, outputDir);
    }
  }
  return out;
}

function hashBuffer(buffer) {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < buffer.length; i += 1) {
    h1 ^= buffer[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return h1.toString(16);
}

async function runLibraryOnce(mod, scenario, scratchRoot) {
  const outputDir = fs.mkdtempSync(path.join(scratchRoot, "out-"));
  const response = makeStreamResponse(scenario.chunks, scenario.contentType);
  const options = {
    outputDir,
    prefix: "bench",
    outputFormat: "png",
    baseUrl: "https://provider.example/v1",
    operation: "generation",
    maxOutputBytes: 64 * 1024 * 1024,
    downloadTimeoutMs: 1000,
    requestId: "req_bench",
    upstreamRequestId: "up_bench",
    clientRequestId: "client_bench"
  };
  try {
    const result = await mod.consumeImageApiResponse(response, options);
    return { result, outputDir };
  } catch (error) {
    fs.rmSync(outputDir, { recursive: true, force: true });
    throw error;
  }
}

async function benchmarkLibraryScenario(scenario, baselineMod, currentMod, config) {
  // Verify identical behavior on the exact measured workload before timing anything.
  const checkA = await runLibraryOnce(baselineMod, scenario, config.scratchRoot);
  const checkB = await runLibraryOnce(currentMod, scenario, config.scratchRoot);
  try {
    assert.deepEqual(stripPaths(checkA.result, checkA.outputDir), stripPaths(checkB.result, checkB.outputDir));
  } finally {
    fs.rmSync(checkA.outputDir, { recursive: true, force: true });
    fs.rmSync(checkB.outputDir, { recursive: true, force: true });
  }

  // Warm up both implementations equally.
  for (let i = 0; i < config.warmup; i += 1) {
    for (const mod of [baselineMod, currentMod]) {
      const run = await runLibraryOnce(mod, scenario, config.scratchRoot);
      fs.rmSync(run.outputDir, { recursive: true, force: true });
    }
  }

  const beforeTimes = [];
  const afterTimes = [];
  for (let i = 0; i < config.samples; i += 1) {
    const order = i % 2 === 0 ? [baselineMod, currentMod] : [currentMod, baselineMod];
    for (const mod of order) {
      global.gc();
      const outputDir = fs.mkdtempSync(path.join(config.scratchRoot, "timed-"));
      const response = makeStreamResponse(scenario.chunks, scenario.contentType);
      const options = {
        outputDir,
        prefix: "bench",
        outputFormat: "png",
        baseUrl: "https://provider.example/v1",
        operation: "generation",
        maxOutputBytes: 64 * 1024 * 1024,
        downloadTimeoutMs: 1000,
        requestId: "req_bench",
        upstreamRequestId: "up_bench",
        clientRequestId: "client_bench"
      };
      const t0 = performance.now();
      const result = await mod.consumeImageApiResponse(response, options);
      const ms = performance.now() - t0;
      assert.equal(result.images.length, 1);
      fs.rmSync(outputDir, { recursive: true, force: true });
      if (mod === baselineMod) beforeTimes.push(ms);
      else afterTimes.push(ms);
    }
  }

  const stats = summarize(beforeTimes, afterTimes);
  return {
    suite: "library.consumeImageApiResponse",
    name: scenario.name,
    payloadTextBytes: scenario.chunks.reduce((sum, c) => sum + c.byteLength, 0),
    chunkSize: scenario.chunkSize,
    ...stats
  };
}

function summarize(before, after) {
  const b = [...before].sort((x, y) => x - y);
  const a = [...after].sort((x, y) => x - y);
  const median = (arr) => arr.length % 2
    ? arr[(arr.length - 1) / 2]
    : (arr[arr.length / 2 - 1] + arr[arr.length / 2]) / 2;
  const p95 = (arr) => arr[Math.max(0, Math.ceil(arr.length * 0.95) - 1)];
  const mean = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
  const pairedRatios = before.map((bMs, i) => bMs / after[i]).sort((x, y) => x - y);
  return {
    before: { medianMs: median(b), minMs: b[0], p95Ms: p95(b), meanMs: mean(b), allMs: before },
    after: { medianMs: median(a), minMs: a[0], p95Ms: p95(a), meanMs: mean(a), allMs: after },
    medianRatio: median(b) / median(a),
    pairedMedianRatio: median(pairedRatios)
  };
}

function formatRow(r) {
  return `${r.name}\n  before median ${r.before.medianMs.toFixed(2)} ms (min ${r.before.minMs.toFixed(2)}, p95 ${r.before.p95Ms.toFixed(2)}) -> after median ${r.after.medianMs.toFixed(2)} ms (min ${r.after.minMs.toFixed(2)}, p95 ${r.after.p95Ms.toFixed(2)}) | median ratio ${r.medianRatio.toFixed(2)}x, paired median ${r.pairedMedianRatio.toFixed(2)}x`;
}

// Measures how late a macrotask setTimeout(..., 20) fires while consuming a pre-buffered 2MiB SSE stream
// in 512B chunks. Baseline's repeated full-buffer regex scans starve timers, I/O and abort handlers.
async function benchmarkEventLoopResponsiveness(baselineMod, currentMod, scratchDir) {
  const pngB64 = makePngBytes(2 * 1024 * 1024, 606).toString("base64");
  const text = sseFrame("image_generation.completed", {
    type: "image_generation.completed",
    b64_json: pngB64,
    usage: { total_tokens: 2000 }
  }, true) + "data: [DONE]\r\n\r\n";
  const chunks = toByteChunks(text, 512);

  const measure = async (mod) => {
    const lateness = [];
    for (let i = 0; i < 5; i += 1) {
      const outputDir = fs.mkdtempSync(path.join(scratchDir, "el-"));
      const response = makeStreamResponse(chunks, "text/event-stream");
      const start = performance.now();
      const timerDone = new Promise((resolve) => {
        setTimeout(() => resolve(performance.now() - start), 20);
      });
      await Promise.all([
        mod.consumeImageApiResponse(response, {
          outputDir,
          prefix: "el",
          outputFormat: "png",
          baseUrl: "https://provider.example/v1",
          operation: "generation",
          maxOutputBytes: 64 * 1024 * 1024
        }),
        timerDone
      ]);
      lateness.push((await timerDone) - 20);
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
    lateness.sort((a, b) => a - b);
    return { medianMs: lateness[2], allMs: lateness };
  };

  await measure(baselineMod);
  await measure(currentMod);
  const before = await measure(baselineMod);
  const after = await measure(currentMod);
  return { beforeMedianMs: before.medianMs, afterMedianMs: after.medianMs, beforeAllMs: before.allMs, afterAllMs: after.allMs };
}

// Full MCP stdio benchmark. Upstream SSE is pushed in paced chunks via setImmediate so TCP does not
// coalesce small writes into 64KB reads on loopback. Pacing floor is shared identically by both versions.
async function benchmarkMcpEndToEnd({ baselineSource, currentSource, samples, warmup, scratchRoot }) {
  const ClientMod = await import("@modelcontextprotocol/sdk/client/index.js");
  const TransportMod = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { Client } = ClientMod;
  const { StdioClientTransport } = TransportMod;

  const makeServerTree = (name, transportSource) => {
    const dir = path.join(scratchRoot, name);
    fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(dir, "lib", "image-transport.js"), transportSource);
    fs.copyFileSync(path.join(PLUGIN_ROOT, "server.js"), path.join(dir, "server.js"));
    fs.symlinkSync(path.join(PLUGIN_ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
    return dir;
  };

  const beforeRoot = makeServerTree("mcp-before", baselineSource);
  const afterRoot = makeServerTree("mcp-after", currentSource);
  const emptyEnvFile = path.join(scratchRoot, "empty.env");
  fs.writeFileSync(emptyEnvFile, "");

  const imageB64 = makePngBytes(2 * 1024 * 1024, 505).toString("base64");
  const sseBody = sseFrame("image_generation.partial_image", { type: "image_generation.partial_image", b64_json: imageB64 }, false)
    + sseFrame("image_generation.completed", { type: "image_generation.completed", b64_json: imageB64, usage: { total_tokens: 2222 } }, false)
    + "data: [DONE]\n\n";
  const bodyBytes = new TextEncoder().encode(sseBody);

  const state = { chunkSize: 1024, requests: 0 };
  const apiServer = http.createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/images/generations") {
      response.writeHead(404);
      response.end();
      return;
    }
    state.requests += 1;
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      let offset = 0;
      const pushNext = () => {
        while (offset < bodyBytes.length) {
          const end = Math.min(bodyBytes.length, offset + state.chunkSize);
          const ok = response.write(bodyBytes.subarray(offset, end));
          offset = end;
          if (!ok) {
            response.once("drain", pushNext);
            return;
          }
          setImmediate(pushNext);
          return;
        }
        response.end();
      };
      pushNext();
    });
  });
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const port = apiServer.address().port;

  const connectClient = async (root, tag) => {
    const outputDir = path.join(scratchRoot, `mcp-out-${tag}`);
    fs.mkdirSync(outputDir, { recursive: true });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "server.js")],
      cwd: root,
      env: {
        PATH: process.env.PATH || "",
        HOME: os.homedir(),
        IMAGE2_ENV_FILE: emptyEnvFile,
        IMAGE2_API_KEY: "bench-key",
        IMAGE2_BASE_URL: `http://127.0.0.1:${port}`,
        IMAGE2_MODEL: "gpt-image-2",
        IMAGE2_DEFAULT_OUTPUT_DIR: outputDir,
        IMAGE2_REQUEST_TIMEOUT_MS: "60000",
        IMAGE2_DOWNLOAD_TIMEOUT_MS: "60000",
        IMAGE2_MAX_OUTPUT_BYTES: String(64 * 1024 * 1024)
      },
      stderr: "pipe"
    });
    const client = new Client({ name: `bench-${tag}`, version: "1.0.0" });
    await client.connect(transport);
    return { client, transport };
  };

  const beforeClient = await connectClient(beforeRoot, "before");
  const afterClient = await connectClient(afterRoot, "after");
  const results = [];

  try {
    for (const chunkSize of [1024, 4096]) {
      state.chunkSize = chunkSize;
      const callOnce = async (client, tag) => {
        const t0 = performance.now();
        const res = await client.callTool({
          name: "image2_generate",
          arguments: {
            prompt: "benchmark fragmented sse",
            stream: true,
            partial_images: 1,
            filename_prefix: `${tag}-${Date.now()}`
          }
        }, undefined, { timeout: 60000, maxTotalTimeout: 60000 });
        const ms = performance.now() - t0;
        assert.notEqual(res.isError, true);
        const payload = JSON.parse(res.content.find((c) => c.type === "text").text);
        assert.equal(payload.images.length, 1);
        assert.equal(payload.partial_images.length, 1);
        return ms;
      };

      for (let i = 0; i < warmup; i += 1) {
        await callOnce(beforeClient.client, "before");
        await callOnce(afterClient.client, "after");
      }
      const before = [];
      const after = [];
      for (let i = 0; i < samples; i += 1) {
        if (i % 2 === 0) {
          before.push(await callOnce(beforeClient.client, "before"));
          after.push(await callOnce(afterClient.client, "after"));
        } else {
          after.push(await callOnce(afterClient.client, "after"));
          before.push(await callOnce(beforeClient.client, "before"));
        }
      }
      const stats = summarize(before, after);
      results.push({
        suite: "mcp.image2_generate (stdio + loopback HTTP, paced chunks, 2MiB partial + 2MiB final)",
        name: `MCP image2_generate paced ${chunkSize}B upstream writes (2MiB partial + 2MiB final)`,
        chunkSize,
        ...stats
      });
    }
  } finally {
    await beforeClient.transport.close();
    await afterClient.transport.close();
    await new Promise((resolve) => apiServer.close(resolve));
  }
  return results;
}
