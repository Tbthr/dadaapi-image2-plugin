#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..");
const GIT_PATH = "plugins/dadaapi-image2-plugin/lib/image-transport.js";
const CURRENT_MODULE = path.join(PLUGIN_ROOT, "lib", "image-transport.js");

const args = parseArgs(process.argv.slice(2));
const quick = Boolean(args.quick);
const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image2-equiv-"));
const startedAt = Date.now();
const pngFixture = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1)
]);
// Deterministic offline fetch stub: never touches the real network.
async function fakeFetch(target) {
  if (String(target).startsWith("https://fake.local/")) {
    return new Response(pngFixture, { status: 200, headers: { "content-type": "image/png" } });
  }
  return new Response("offline stub", { status: 404 });
}

let baselineModule;
let currentModule;
let seed = 0x5eed1234;
function rand() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
}
function pick(list) {
  return list[Math.floor(rand() * list.length)];
}

try {
  const baselineFile = path.join(scratchRoot, "baseline-transport.mjs");
  const baselineSource = args.baseline
    ? fs.readFileSync(path.resolve(args.baseline), "utf8")
    : args["git-ref"]
      ? execFileSync("git", ["show", `${args["git-ref"]}:${GIT_PATH}`], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024
        })
      : (() => {
          throw new Error("Pass --git-ref <commit> (e.g. HEAD~1) or --baseline <original file> to compare against.");
        })();
  fs.writeFileSync(baselineFile, baselineSource);
  baselineModule = await import(pathToFileURL(baselineFile).href);
  currentModule = await import(pathToFileURL(CURRENT_MODULE).href);

  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32, 1)
  ]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);

  const counts = { parseSseEvent: 0, persistImagesFromResponse: 0, streams: 0 };

  const baselineMod = baselineModule;
  const currentMod = currentModule;

  // 1. Exported SSE line parser fuzz over CR, LF, fields, spaces, unicode and comments.
  const lineTokens = [
    "data:", "data: ", "data", "event:", "event: ", "event", ":", " ", "  ", "x", "1",
    "\r", "\n", "\r\n", "😀", "é", "\u00a0", "\t"
  ];
  const parseIterations = quick ? 5000 : 50000;
  for (let i = 0; i < parseIterations; i += 1) {
    const n = Math.floor(rand() * 20);
    let input = "";
    for (let j = 0; j < n; j += 1) input += pick(lineTokens);
    assert.deepEqual(
      currentMod.parseSseEvent(input),
      baselineMod.parseSseEvent(input),
      `parseSseEvent mismatch for ${JSON.stringify(input)}`
    );
    counts.parseSseEvent += 1;
  }

  // 2. Base64 / data URL / field / size-cap differential cases.
  const b64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=-_=! \r\n\t:,";
  const wsTokens = [" ", "\t", "\n", "\r\n", "\u00a0", "\u2028", "\u3000", "\ufeff"];
  const b64Inputs = [
    png.toString("base64"),
    png.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    `data:;base64,${png.toString("base64")}`,
    `data:image/png;BASE64,${png.toString("base64")}`,
    `DATA:image/png;base64,${png.toString("base64")}`,
    `data:a,b;base64,${png.toString("base64")}`,
    "data:image/png;base64,",
    "iVBORw0KGgp=",
    "A=", "AA=", "AAA=", "AAAA=", "AB==", "==", "", " "
  ];
  for (let i = 0; i < 400; i += 1) {
    let s = png.toString("base64");
    for (let j = 0; j < 4; j += 1) {
      const pos = Math.floor(rand() * (s.length + 1));
      s = s.slice(0, pos) + pick(wsTokens) + s.slice(pos);
    }
    b64Inputs.push(s);
  }

  const b64Iterations = quick ? 800 : 5000;
  for (let i = 0; i < b64Iterations; i += 1) {
    let value;
    if (i < b64Inputs.length) {
      value = b64Inputs[i];
    } else {
      const len = rand() < 0.3 ? 80 + Math.floor(rand() * 300) : Math.floor(rand() * 50);
      let raw = "";
      for (let j = 0; j < len; j += 1) raw += b64Chars[Math.floor(rand() * b64Chars.length)];
      if (rand() < 0.25) raw = png.toString("base64") + raw;
      if (rand() < 0.2) raw = pick(["DATA:", "data:x;base64,", "data:a,b;base64,", "data:"]) + raw;
      value = raw;
    }
    const field = pick(["b64_json", "image", "data", "url"]);
    const maxOutputBytes = pick([8, 16, 40, 64, png.length, 1024, 1024 * 1024]);
    const json = { data: [{ [field]: value }], output: { image: rand() < 0.1 ? value : undefined } };
    await compareRuns(
      (mod, options) => mod.persistImagesFromResponse(json, { ...options, maxOutputBytes }),
      `persist case ${i}`
    );
    counts.persistImagesFromResponse += 1;
  }

  // 3. Full SSE / JSON stream consumption with random byte-level chunking (including mid-UTF-8 splits).
  const b64Png = png.toString("base64");
  const b64Jpeg = jpeg.toString("base64");
  const makePool = (op) => {
    const prefix = `image_${op}`;
    const other = op === "generation" ? "image_edit" : "image_generation";
    return [
      `event: ${prefix}.queued\ndata: {"type":"${prefix}.queued","status":"queued","usage":{"total_tokens":1}}\n\n`,
      `data: {"type":"${prefix}.in_progress","note":"进度😀"}\n\n`,
      `event: ${prefix}.partial_image\ndata: {"type":"${prefix}.partial_image","b64_json":"${b64Png}"}\n\n`,
      `data: {"type":"${prefix}.partial_image","b64_json":"${b64Png}"}\r\n\r\n`,
      `event: ${prefix}.completed\ndata: {"type":"${prefix}.completed","b64_json":"${b64Jpeg}","usage":{"total_tokens":7}}\n\n`,
      `data: {"type":"${prefix}.completed","image":"data:image/png;base64,${b64Png}"}\n\n`,
      `data: {"upstream_event_type":"${prefix}.completed","data":{"b64_json":"${b64Png}"}}\n\n`,
      `event: ${prefix}.completed\ndata: {"type":"${prefix}.completed","data":{"b64_json":"${b64Png}"}}\n\n`,
      `data: [DONE]\n\n`,
      `data:   [DONE]  \n\n`,
      `: keep-alive\n\n`,
      `data: {"type":"${other}.completed","b64_json":"${b64Png}"}\n\n`,
      `event: ${prefix}.partial_image\ndata: {"type":"${prefix}.completed","b64_json":"${b64Png}"}\n\n`,
      `data: {"type":"response.output_item.done"}\n\n`,
      `event: error\ndata: {"error":{"message":"secret-key failed"}}\n\n`,
      `data: {"type":"${prefix}.completed","b64_json":"${b64Png}"}\n\ndata: {bad json}\n\n`,
      `data: {"type":"${prefix}.completed"}\n\n`,
      `data: {"type":"${prefix}.queued","b64_json":"${b64Png}"}\n\n`,
      `event: ${prefix}.completed\r\ndata: {"type":"${prefix}.completed",\r\ndata: "b64_json":"${b64Png}"}\r\n\r\n`,
      "\r\r\n\n",
      "\n\r\n",
      "\r\n\n",
      `data: {"type":"${prefix}.completed","b64_json":"${b64Png}"}`
    ];
  };

  const streamIterations = quick ? 400 : 3000;
  for (let i = 0; i < streamIterations; i += 1) {
    const op = pick(["generation", "edit"]);
    const pool = makePool(op);
    let body = "";
    const n = Math.floor(rand() * 8);
    for (let j = 0; j < n; j += 1) body += pick(pool);
    const maxChunk = pick([2, 5, 16, 64, 1024, 65536]);
    const bytes = new TextEncoder().encode(body);
    const chunks = [];
    for (let off = 0; off < bytes.length;) {
      const size = 1 + Math.floor(rand() * maxChunk);
      chunks.push(bytes.subarray(off, Math.min(bytes.length, off + size)));
      off += size;
    }
    const contentType = pick(["text/event-stream", "text/event-stream; charset=utf-8", "text/plain", "application/octet-stream", "", "application/json"]);
    const useStreamApi = rand() < 0.5;
    const status = pick([200, 200, 200, 400, 500]);

    await compareRuns((mod, options) => {
      const response = new Response(new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        }
      }), { status, headers: contentType ? { "content-type": contentType } : {} });
      const opts = { ...options, operation: op };
      if (useStreamApi) {
        return mod.consumeImageStream(response, { ...opts, responseContentType: contentType || null, responseStatus: status });
      }
      return mod.consumeImageApiResponse(response, opts);
    }, `stream case ${i} ct=${contentType} op=${op} streamApi=${useStreamApi} status=${status}`);
    counts.streams += 1;
  }

  // 4. Event-limit boundary checks (MAX_STREAM_EVENTS = 1000).
  for (const count of [999, 1000, 1001]) {
    const body = Array.from({ length: count }, () => 'data: {"type":"image_generation.in_progress"}\n\n').join("")
      + `data: {"type":"image_generation.completed","b64_json":"${b64Png}"}\n\n`;
    const bytes = new TextEncoder().encode(body);
    await compareRuns((mod, options) => mod.consumeImageApiResponse(new Response(new ReadableStream({
      start(controller) {
        for (let off = 0; off < bytes.length; off += 7) controller.enqueue(bytes.subarray(off, off + 7));
        controller.close();
      }
    }), { headers: { "content-type": "text/event-stream" } }), { ...options, operation: "generation" }), `event-limit-${count}`);
    counts.streams += 1;
  }

  console.log(JSON.stringify({ status: "PASS", baseline: args["git-ref"] || args.baseline, elapsedMs: Date.now() - startedAt, counts }, null, 2));
} finally {
  fs.rmSync(scratchRoot, { recursive: true, force: true });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function normalizeImageRecord(record) {
  const content = record.path && fs.existsSync(record.path)
    ? fs.readFileSync(record.path).toString("base64")
    : "MISSING";
  return {
    kind: record.kind,
    format: record.format,
    source: record.source,
    bytes: record.bytes,
    ext: record.path ? path.extname(record.path) : null,
    fileContent: content
  };
}

function normalizeSuccess(value, dir) {
  if (Array.isArray(value)) return value.map(normalizeImageRecord);
  if (!value || typeof value !== "object") return value;
  const out = { ...value };
  if (Array.isArray(value.images)) out.images = value.images.map(normalizeImageRecord);
  if (Array.isArray(value.partial_images)) out.partial_images = value.partial_images.map(normalizeImageRecord);
  return out;
}

function dirSummary(dir) {
  const files = fs.readdirSync(dir).sort();
  return {
    nonPartCount: files.filter((f) => !f.endsWith(".part")).length,
    partCount: files.filter((f) => f.endsWith(".part")).length,
    contents: files
      .filter((f) => !f.endsWith(".part"))
      .map((f) => fs.readFileSync(path.join(dir, f)).toString("base64"))
      .sort()
  };
}

async function compareRuns(fn, label) {
  const runOne = async (mod, side) => {
    if (process.env.CASE_TRACE_FILE) {
      fs.writeFileSync(process.env.CASE_TRACE_FILE, JSON.stringify({ side, label }));
    }
    const dir = fs.mkdtempSync(path.join(scratchRoot, "case-"));
    const callbacks = [];
    try {
      const options = {
        outputDir: dir,
        prefix: "case",
        outputFormat: "png",
        baseUrl: "https://provider.example/v1",
        downloadTimeoutMs: 100,
        downloadRetryDelayMs: 1,
        maxOutputBytes: 1024 * 1024,
        requestId: "req_1",
        upstreamRequestId: "up_1",
        clientRequestId: "client_1",
        secret: "secret-key",
        fetchImpl: fakeFetch,
        onPartial: async (partial, all) => {
          callbacks.push({ partial: normalizeImageRecord(partial), count: all.length });
        }
      };
      try {
        let timer;
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Case timed out after 10s: ${label}`)), 10000);
        });
        let result;
        try {
          result = await Promise.race([Promise.resolve().then(() => fn(mod, options)), timeout]);
        } finally {
          clearTimeout(timer);
        }
        return { ok: true, value: normalizeSuccess(result, dir), callbacks, dir: dirSummary(dir) };
      } catch (error) {
        const publicError = mod.toPublicError(error);
        if (publicError.details && typeof publicError.details.directory === "string") {
          publicError.details = { ...publicError.details, directory: "<dir>" };
        }
        return {
          ok: false,
          error: publicError,
          partialImages: Array.isArray(error?.partialImages)
            ? error.partialImages.map(normalizeImageRecord)
            : error?.partialImages ?? null,
          callbacks,
          dir: dirSummary(dir)
        };
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const before = await runOne(baselineModule, "baseline");
  const after = await runOne(currentModule, "current");
  try {
    assert.deepEqual(after, before);
  } catch (error) {
    console.error(`Equivalence mismatch in ${label}`);
    throw error;
  }
}
