// Test hồi quy SEC-2026-12-14-367 / 368 — chạy: node --test tests/
process.env.MODEL_API_KEY = "test-key-not-real";
process.env.MAX_QUERIES_PER_IP = "2";
process.env.MAX_REQUESTS_PER_SESSION = "2";
process.env.MAX_BODY_BYTES = "2048";

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const { server, validatePayload } = require("../server.js");

let base;
let upstreamCalls = 0;
const realFetch = global.fetch;

before(async () => {
  global.fetch = async (url, opts) => {
    if (String(url).startsWith("https://api.meta.ai/")) {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  global.fetch = realFetch;
  server.close();
});

async function startSession(headers = {}) {
  const res = await realFetch(`${base}/api/start-session`, { method: "POST", headers });
  return { status: res.status, body: await res.json() };
}

test("SEC-367: đổi header chuyển tiếp/MAC tự khai không reset quota", async () => {
  const a = await startSession({ "x-forwarded-for": "1.2.3.4", "x-device-mac": "AA:AA:AA:AA:AA:AA" });
  assert.strictEqual(a.status, 200);
  assert.match(a.body.sessionId, /^sess_[0-9a-f]{64}$/); // CSPRNG 32 byte
  const b = await startSession({ "x-forwarded-for": "5.6.7.8", "cf-connecting-ip": "9.9.9.9", "x-device-mac": "BB:BB:BB:BB:BB:BB" });
  assert.strictEqual(b.status, 200);
  assert.strictEqual(b.body.status.used, 2); // cùng IP quan sát được
  const c = await startSession({ "x-forwarded-for": "10.0.0.1", "x-device-mac": "CC:CC:CC:CC:CC:CC" });
  assert.strictEqual(c.status, 429); // hết quota dù header mới
});

test("SEC-367: phiên có trần request, payload ngoài whitelist bị 400", async () => {
  // quota đã hết ở test trên nên cấp phiên trực tiếp qua ledger nội bộ
  const { serverLedger } = require("../server.js");
  serverLedger.activeSessions.set("sess_test", {
    ip: "127.0.0.1", expiresAt: Date.now() + 60000, requestCount: 0, totalBytes: 0,
  });
  const call = payload => realFetch(`${base}/api/meta-proxy`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-hunter-session": "sess_test" },
    body: JSON.stringify(payload),
  });
  const bad = await call({ endpoint: "responses", payload: { model: "model-la", input: "hi" } });
  assert.strictEqual(bad.status, 400);
  const good = await call({ endpoint: "responses", payload: { model: "muse-spark-1.3", input: "hi" } });
  assert.strictEqual(good.status, 200);
  const over = await call({ endpoint: "responses", payload: { model: "muse-spark-1.3", input: "hi" } });
  assert.strictEqual(over.status, 429); // trần 2 request/phiên
  assert.strictEqual(upstreamCalls, 1);
});

test("SEC-367: body vượt trần bị 413", async () => {
  const { serverLedger } = require("../server.js");
  serverLedger.activeSessions.set("sess_big", {
    ip: "127.0.0.1", expiresAt: Date.now() + 60000, requestCount: 0, totalBytes: 0,
  });
  const res = await realFetch(`${base}/api/meta-proxy`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-hunter-session": "sess_big" },
    body: JSON.stringify({ endpoint: "responses", payload: { model: "muse-spark-1.3", input: "x".repeat(5000) } }),
  });
  assert.strictEqual(res.status, 413);
});

test("SEC-367: validatePayload clamp max token, chặn trường lạ/stream", () => {
  assert.strictEqual(validatePayload("responses", { model: "muse-spark-1.3", input: "x", evil: 1 }).ok, false);
  assert.strictEqual(validatePayload("responses", { model: "muse-spark-1.3", input: "x", stream: true }).ok, false);
  const ok = validatePayload("chat/completions", {
    model: "muse-wonder-1.0", messages: [], max_tokens: 999999,
  });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.payload.max_tokens, 4000);
  assert.strictEqual(validatePayload("admin/keys", { model: "muse-spark-1.3", input: "x" }).ok, false);
});

function loadVerifier() {
  const src = fs.readFileSync(path.join(__dirname, "..", "js", "meta.js"), "utf8");
  const ctx = vm.createContext({ console, URL, setTimeout, clearTimeout });
  vm.runInContext(src + "\n;globalThis.__v = VerifierEngine;", ctx);
  return ctx.__v;
}

test("SEC-368: scheme nguy hiểm bị loại, không validUrl", () => {
  const v = loadVerifier();
  for (const link of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
  ]) {
    const r = v.verifyUrl(link);
    assert.strictEqual(r.validUrl, false, link);
    assert.strictEqual(r.tier, "fake", link);
  }
});

test("SEC-368: host giả mạo chứa hậu tố chính thức không đạt official", () => {
  const v = loadVerifier();
  for (const link of [
    "https://x.edu.vn.evil.com/hoc-bong",
    "https://daad.de.evil.com/",
    "https://evilgov.com/",
    "https://fulbright.evil.com/",
    "https://vnexpress.net.evil.com/",
  ]) {
    const r = v.verifyUrl(link);
    assert.notStrictEqual(r.tier, "official", link);
    assert.notStrictEqual(r.tier, "secondary", link);
  }
});

test("SEC-368: domain chính thức thật và miền con hợp lệ vẫn đạt", () => {
  const v = loadVerifier();
  assert.strictEqual(v.verifyUrl("https://www.daad.de/en/").tier, "official");
  assert.strictEqual(v.verifyUrl("https://dthu.edu.vn/").tier, "official");
  assert.strictEqual(v.verifyUrl("https://hocbong.dthu.edu.vn/x").tier, "official");
  assert.strictEqual(v.verifyUrl("https://vnexpress.net/giao-duc").tier, "secondary");
  assert.strictEqual(v.verifyUrl("https://example.org/hoc-bong").tier, "standard");
});

test("SEC-368: render href kiểm lại scheme qua safeHttpUrl", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8");
  assert.ok(app.includes("function safeHttpUrl"));
  assert.ok(!app.includes('href="${esc(s.link)}"'));
});
