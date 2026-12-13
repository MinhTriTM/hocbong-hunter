/**
 * Học Bổng Hunter — Backend Secure Proxy & Rate-Limiter Server
 * File: server.js
 * Bảo mật API Key:
 *   - Đọc MODEL_API_KEY từ biến môi trường / file .env phía Server (client không bao giờ thấy Key).
 *   - Quota tính theo địa chỉ IP server quan sát được. Header chuyển tiếp
 *     (x-forwarded-for / cf-connecting-ip) CHỈ được tin khi TRUST_PROXY=1
 *     (đứng sau proxy tin cậy đã cấu hình); MAC tự khai không tham gia quota.
 *   - Phiên proxy có trần số request + tổng dung lượng, gắn với IP lúc cấp.
 *   - Mặc định chỉ nghe 127.0.0.1; mở ra mạng phải đặt HOST tường minh.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Đọc file .env cục bộ (nếu có) mà không cần thư viện ngoài
function loadDotEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim();
      if (!process.env[k]) process.env[k] = v;
    }
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "127.0.0.1";
const MAX_TURNS = Number(process.env.MAX_QUERIES_PER_IP || process.env.MAX_QUERIES_PER_IP_MAC || 5);
const SERVER_API_KEY = process.env.MODEL_API_KEY || "";
const TRUST_PROXY = /^(1|true|yes)$/i.test(String(process.env.TRUST_PROXY || ""));
const MAX_REQUESTS_PER_SESSION = Number(process.env.MAX_REQUESTS_PER_SESSION || 40);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 256 * 1024);
const MAX_SESSION_BYTES = Number(process.env.MAX_SESSION_BYTES || 2 * 1024 * 1024);
const MAX_RESPONSE_BYTES = Number(process.env.MAX_RESPONSE_BYTES || 2 * 1024 * 1024);
const MAX_GLOBAL_SESSIONS_PER_HOUR = Number(process.env.MAX_GLOBAL_SESSIONS_PER_HOUR || 100);
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 60000);
const ALLOWED_MODELS = new Set(
  String(process.env.ALLOWED_MODELS ||
    "muse-wonder-1.0,muse-spark-1.3,muse-spark-1.3-contributor,muse-spark-1.2,muse-spark-1.1")
    .split(",").map(s => s.trim()).filter(Boolean)
);

// Bộ nhớ lưu vết Quota phía Server theo IP quan sát được và Session Token
const serverLedger = {
  ipCounts: new Map(),
  activeSessions: new Map(), // sessionId -> { ip, expiresAt, requestCount, totalBytes }
  globalSessionStarts: [], // mốc thời gian cấp phiên trong 1 giờ gần nhất
};

function normalizeIP(ip) {
  const s = String(ip || "").trim();
  return s.startsWith("::ffff:") ? s.slice(7) : s;
}

function getClientIP(req) {
  if (TRUST_PROXY) {
    const cf = req.headers["cf-connecting-ip"];
    if (cf) return normalizeIP(String(cf).split(",")[0]);
    const xff = req.headers["x-forwarded-for"];
    if (xff) return normalizeIP(String(xff).split(",")[0]);
  }
  return normalizeIP(req.socket?.remoteAddress || "127.0.0.1");
}

function getQuotaStatus(ip) {
  const used = serverLedger.ipCounts.get(ip) || 0;
  const remaining = Math.max(0, MAX_TURNS - used);
  return { ip, used, remaining, maxTurns: MAX_TURNS, exhausted: remaining <= 0 };
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS });
  res.end(JSON.stringify(obj));
}

const ALLOWED_FIELDS = {
  "responses": new Set(["model", "input", "stream", "tools", "reasoning", "max_output_tokens", "temperature"]),
  "chat/completions": new Set(["model", "messages", "stream", "max_tokens", "temperature"]),
};

// Kiểm tra payload trước khi chuyển lên upstream bằng khóa của server.
// Trả về { ok:true, payload } đã lọc/clamp hoặc { ok:false, error }.
function validatePayload(endpoint, payload) {
  if (!ALLOWED_FIELDS[endpoint]) return { ok: false, error: "Endpoint không được phép." };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "Payload phải là một object JSON." };
  }
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_FIELDS[endpoint].has(key)) {
      return { ok: false, error: `Trường payload không được phép: ${key}` };
    }
  }
  if (!ALLOWED_MODELS.has(payload.model)) {
    return { ok: false, error: "Model không nằm trong danh sách được phép." };
  }
  if (payload.stream !== undefined && payload.stream !== false) {
    return { ok: false, error: "Chỉ hỗ trợ stream=false." };
  }
  const content = endpoint === "responses" ? payload.input : payload.messages;
  if (typeof content !== "string" && !Array.isArray(content)) {
    return { ok: false, error: endpoint === "responses" ? "Thiếu input." : "Thiếu messages." };
  }
  if (payload.tools !== undefined) {
    const toolsOk = Array.isArray(payload.tools) && payload.tools.length <= 1 &&
      payload.tools.every(t => t && t.type === "web_search" && Object.keys(t).length === 1);
    if (!toolsOk) return { ok: false, error: "Tools không được phép." };
  }
  if (payload.reasoning !== undefined) {
    const effort = payload.reasoning && payload.reasoning.effort;
    if (!["none", "low", "medium", "high"].includes(effort) ||
        Object.keys(payload.reasoning).length !== 1) {
      return { ok: false, error: "reasoning.effort không hợp lệ." };
    }
  }
  const clean = { ...payload, stream: false };
  for (const field of ["max_output_tokens", "max_tokens"]) {
    if (clean[field] !== undefined) {
      const n = Number(clean[field]);
      if (!Number.isFinite(n) || n <= 0) return { ok: false, error: `${field} không hợp lệ.` };
      clean[field] = Math.min(Math.floor(n), 4000);
    }
  }
  if (clean.temperature !== undefined) {
    const t = Number(clean.temperature);
    if (!Number.isFinite(t) || t < 0 || t > 2) return { ok: false, error: "temperature không hợp lệ." };
    clean.temperature = t;
  }
  return { ok: true, payload: clean };
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const ip = getClientIP(req);
  // MAC do client tự khai: không dùng cho bất kỳ quyết định quota/phiên nào.

  // 1. Endpoint kiểm tra trạng thái Quota từ phía Server
  if (urlObj.pathname === "/api/quota-status" && req.method === "GET") {
    sendJson(res, 200, { proxyAvailable: !!SERVER_API_KEY, ...getQuotaStatus(ip) });
    return;
  }

  // 2. Endpoint mở 1 phiên hỏi (tiêu thụ 1 lượt của IP quan sát được)
  if (urlObj.pathname === "/api/start-session" && req.method === "POST") {
    if (!SERVER_API_KEY) {
      sendJson(res, 503, { ok: false, error: "Server chưa cấu hình MODEL_API_KEY trong .env." });
      return;
    }
    const now = Date.now();
    serverLedger.globalSessionStarts = serverLedger.globalSessionStarts.filter(t => now - t < 3600_000);
    if (serverLedger.globalSessionStarts.length >= MAX_GLOBAL_SESSIONS_PER_HOUR) {
      sendJson(res, 429, { ok: false, error: "Server đã đạt trần phiên toàn cục trong giờ này." });
      return;
    }
    const st = getQuotaStatus(ip);
    if (st.exhausted) {
      sendJson(res, 429, {
        ok: false,
        status: st,
        error: `Địa chỉ IP (${ip}) đã sử dụng hết ${MAX_TURNS}/${MAX_TURNS} lượt hỏi miễn phí.`,
      });
      return;
    }

    serverLedger.ipCounts.set(ip, st.used + 1);
    serverLedger.globalSessionStarts.push(now);

    const sessionId = "sess_" + crypto.randomBytes(32).toString("hex");
    serverLedger.activeSessions.set(sessionId, {
      ip,
      expiresAt: now + 10 * 60 * 1000, // Phiên hợp lệ trong 10 phút
      requestCount: 0,
      totalBytes: 0,
    });

    sendJson(res, 200, { ok: true, sessionId, status: getQuotaStatus(ip) });
    return;
  }

  // 3. Endpoint Proxy chuyển tiếp tới Meta Model API (không lộ API Key về trình duyệt)
  if (urlObj.pathname === "/api/meta-proxy" && req.method === "POST") {
    const sessionId = String(req.headers["x-hunter-session"] || "").trim();
    const sess = serverLedger.activeSessions.get(sessionId);
    if (!sess || sess.expiresAt < Date.now()) {
      if (sess) serverLedger.activeSessions.delete(sessionId);
      sendJson(res, 403, { error: "Phiên truy vấn không hợp lệ hoặc đã hết hạn." });
      return;
    }
    if (sess.ip !== ip) {
      sendJson(res, 403, { error: "Phiên truy vấn không thuộc địa chỉ IP này." });
      return;
    }
    if (sess.requestCount >= MAX_REQUESTS_PER_SESSION) {
      serverLedger.activeSessions.delete(sessionId);
      sendJson(res, 429, { error: "Phiên đã đạt trần số request." });
      return;
    }
    sess.requestCount += 1;

    const chunks = [];
    let bodyBytes = 0;
    let rejected = false;
    req.on("data", chunk => {
      if (rejected) return;
      bodyBytes += chunk.length;
      if (bodyBytes > MAX_BODY_BYTES || sess.totalBytes + bodyBytes > MAX_SESSION_BYTES) {
        rejected = true;
        serverLedger.activeSessions.delete(sessionId);
        sendJson(res, 413, { error: "Nội dung request vượt trần dung lượng cho phép." });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", async () => {
      if (rejected) return;
      sess.totalBytes += bodyBytes;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const endpoint = parsed.endpoint;
        const checked = validatePayload(endpoint, parsed.payload);
        if (!checked.ok) {
          sendJson(res, 400, { error: checked.error });
          return;
        }
        const upstreamRes = await fetch(`https://api.meta.ai/v1/${endpoint}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${SERVER_API_KEY}`,
          },
          body: JSON.stringify(checked.payload),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        const respText = await upstreamRes.text();
        if (Buffer.byteLength(respText) > MAX_RESPONSE_BYTES) {
          sendJson(res, 502, { error: "Phản hồi upstream vượt trần dung lượng." });
          return;
        }
        res.writeHead(upstreamRes.status, {
          "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS,
        });
        res.end(respText);
      } catch (e) {
        sendJson(res, 500, { error: "Không gọi được upstream." });
      }
    });
    return;
  }

  // 4. Phục vụ file tĩnh của ứng dụng
  let safePath;
  try {
    safePath = path.normalize(decodeURIComponent(urlObj.pathname)).replace(/^(\.\.[\/\\])+/, "");
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    res.end("400 Bad Request");
    return;
  }
  if (safePath === "/" || safePath === "\\") safePath = "/index.html";

  // Chặn tuyệt đối truy cập vào .env hoặc server.js từ trình duyệt
  if (safePath.includes(".env") || safePath.includes("server.js") || safePath.includes(".git")) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end("403 Forbidden — Zero-Exposure Security Guard");
    return;
  }

  const filePath = path.resolve(__dirname, "." + safePath);
  if (!filePath.startsWith(path.resolve(__dirname) + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end("403 Forbidden");
    return;
  }
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream", ...SECURITY_HEADERS });
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.writeHead(404, SECURITY_HEADERS);
    res.end("404 Not Found");
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`🔒 Học Bổng Hunter — Secure Server đang chạy tại http://${HOST}:${PORT}`);
    console.log(`🛡️ Hạn mức: ${MAX_TURNS} lần hỏi / mỗi IP quan sát được · Trần phiên: ${MAX_REQUESTS_PER_SESSION} request · Trạng thái Key: ${SERVER_API_KEY ? "ĐÃ NẠP AN TOÀN TỪ .ENV" : "CHƯA CẤU HÌNH"}`);
    if (HOST !== "127.0.0.1" && HOST !== "localhost") {
      console.log("⚠️ CẢNH BÁO: server đang mở ra ngoài localhost — quota/phiên vẫn có trần nhưng khóa tài trợ sẽ phục vụ mạng này.");
    }
  });
}

module.exports = { server, getQuotaStatus, getClientIP, validatePayload, serverLedger };
