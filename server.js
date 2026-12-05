// Clipal server: serves the site and imports videos from links with yt-dlp.
// No npm dependencies. Requires Node 18+, yt-dlp and ffmpeg on PATH.
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

// ---------- configuration (all optional) ----------
const env = process.env;
const ROOT = __dirname;
const MEDIA = env.MEDIA_DIR || path.join(ROOT, "media");
const PORT = +env.PORT || 8080;
const YTDLP = env.YTDLP || "yt-dlp";
const PASSWORD = env.APP_PASSWORD || "";                // site password (HTTP Basic, any user name)
const MAX_DURATION = +env.MAX_DURATION || 3 * 3600;    // longest source video, seconds
const RETAIN_HOURS = +env.RETAIN_HOURS || 24;          // delete downloads after this many hours
const MAX_MEDIA_GB = +env.MAX_MEDIA_GB || 20;          // delete oldest downloads above this total
const MAX_FILESIZE = env.MAX_FILESIZE || "2G";         // per download
const MAX_PARALLEL = +env.MAX_PARALLEL || 2;           // downloads running at once
const MAX_QUEUE = +env.MAX_QUEUE || 20;                // downloads waiting
const IMPORTS_PER_HOUR = +env.IMPORTS_PER_HOUR || 30;  // per visitor IP
const TRUST_PROXY = env.TRUST_PROXY ? env.TRUST_PROXY === "1" : !!(env.RAILWAY_ENVIRONMENT || env.RENDER || env.FLY_APP_NAME);
const ALLOWED_HOSTS = (env.ALLOWED_HOSTS ||
  "youtube.com,youtu.be,twitch.tv,kick.com,vimeo.com,tiktok.com,instagram.com,facebook.com,fb.watch,x.com,twitter.com,dailymotion.com,archive.org,rumble.com,reddit.com,streamable.com")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const BASE = ["--js-runtimes", "node", "--no-playlist", "--no-warnings", "--playlist-items", "1"];
// YouTube often asks data-center servers to sign in. Either pass a residential proxy,
// or cookies from a logged-in browser: a file path in COOKIES, or the file's content base64-encoded in COOKIES_B64.
if (env.PROXY) BASE.push("--proxy", env.PROXY);
if (env.COOKIES_B64) {
  const f = path.join(os.tmpdir(), "clipal-cookies.txt");
  fs.writeFileSync(f, Buffer.from(env.COOKIES_B64, "base64"), { mode: 0o600 });
  BASE.push("--cookies", f);
} else if (env.COOKIES) BASE.push("--cookies", env.COOKIES);
const SUB_LANGS = "he,iw,ar,he-orig,iw-orig,ar-orig";

fs.mkdirSync(MEDIA, { recursive: true });

// ---------- yt-dlp ----------
function run(args, timeout = 120e3) {
  return new Promise((resolve, reject) =>
    execFile(YTDLP, args, { maxBuffer: 256 << 20, timeout }, (err, out, stderr) => {
      if (err) return reject(new Error(lastLine(stderr) || (err.killed ? "Timed out" : "yt-dlp failed")));
      resolve(out);
    })
  );
}
function lastLine(s) {
  return String(s || "").trim().split("\n").filter((l) => /ERROR|error/.test(l)).pop()?.replace(/^ERROR:\s*/, "").slice(0, 300) || "";
}
// Download with live progress (0..100) reported through onProgress.
function download(args, onProgress, timeout = 60 * 60e3) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, ["--newline", "--progress-template", "download:PCT %(progress._percent_str)s", ...args]);
    let err = "", stream = 0, prev = 0;
    const kill = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.stdout.on("data", (d) => {
      for (const m of String(d).matchAll(/PCT\s+([\d.]+)%/g)) {
        const pct = +m[1];
        if (pct + 20 < prev) stream++;                    // next stream (usually audio) started
        prev = pct;
        onProgress(Math.min(99, stream ? 90 + pct / 10 : pct * 0.9));
      }
    });
    p.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    p.on("close", (code) => { clearTimeout(kill); code === 0 ? resolve() : reject(new Error(lastLine(err) || "Download failed")); });
    p.on("error", (e) => { clearTimeout(kill); reject(e); });
  });
}

// Peaks of YouTube's "most replayed" heatmap, at least 60 s apart.
function moments(heatmap) {
  if (!Array.isArray(heatmap) || !heatmap.length) return [];
  const picked = [];
  for (const h of [...heatmap].sort((a, b) => b.value - a.value)) {
    if (picked.every((p) => Math.abs(p - h.start_time) >= 60)) picked.push(h.start_time);
    if (picked.length === 3) break;
  }
  return picked.map((t) => Math.max(0, Math.round(t - 3)));
}

async function importUrl(url, job) {
  let info = JSON.parse(await run([...BASE, "-J", "--", url]));
  if (info._type === "playlist") {
    if (!info.entries || !info.entries.length) throw new Error("No video found at this link");
    info = info.entries[0];
  }
  if (info.is_live) throw new Error("Live streams can be imported after they end");
  if (info.duration && info.duration > MAX_DURATION) throw new Error(`Video is longer than ${MAX_DURATION / 3600} hours`);
  job.title = info.title || "";

  const id = `${info.extractor_key || "v"}-${info.id}`.replace(/[^\w-]/g, "_").slice(0, 120);
  const out = path.join(MEDIA, id);
  if (!fs.existsSync(out + ".mp4")) {
    job.status = "downloading";
    await download([...BASE,
      "-f", "bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/b",
      "--merge-output-format", "mp4", "--remux-video", "mp4",
      "--max-filesize", MAX_FILESIZE, "--concurrent-fragments", "4",
      "-o", out + ".%(ext)s", "--", url], (p) => { job.progress = Math.round(p); });
  }
  if (!fs.existsSync(out + ".mp4")) throw new Error("The video is too large or no MP4 could be produced");
  fs.utimesSync(out + ".mp4", new Date(), new Date()); // keep recently used files longer

  // Subtitles are best effort: a missing or rate-limited track must not fail the import.
  job.status = "subtitles";
  if (!fs.readdirSync(MEDIA).some((f) => f.startsWith(id + ".") && f.endsWith(".vtt"))) {
    try {
      await run([...BASE, "--skip-download", "--write-subs", "--write-auto-subs",
        "--sub-langs", SUB_LANGS, "--sub-format", "vtt", "-o", out + ".%(ext)s", "--", url], 180e3);
    } catch (e) { console.warn("subtitles:", e.message); }
  }
  const subs = {}, manual = info.subtitles || {};
  for (const f of fs.readdirSync(MEDIA)) {
    const m = f.startsWith(id + ".") && f.match(/\.([\w-]+)\.vtt$/);
    if (!m) continue;
    const raw = m[1], lang = raw.replace(/-orig$/, "").replace(/^iw$/, "he");
    if (lang !== "he" && lang !== "ar") continue;
    const kind = manual[raw] ? "manual" : raw.endsWith("-orig") ? "auto" : "translated";
    const rank = { manual: 0, auto: 1, translated: 2 }[kind];
    if (!subs[lang] || rank < subs[lang].rank) subs[lang] = { rank, kind, vtt: fs.readFileSync(path.join(MEDIA, f), "utf8") };
  }
  for (const k in subs) delete subs[k].rank;
  return { id, title: info.title || "", uploader: info.uploader || info.channel || "", duration: info.duration || null,
    video: `/media/${id}.mp4`, subs, moments: moments(info.heatmap) };
}

// ---------- jobs, queue, limits ----------
const jobs = new Map();      // job id -> job
const byUrl = new Map();     // url -> job id (dedupe identical imports)
let active = 0;
const waiting = [];

function startJob(url) {
  const existing = byUrl.get(url) && jobs.get(byUrl.get(url));
  if (existing && existing.status !== "error") return existing;
  if (waiting.length >= MAX_QUEUE) throw Object.assign(new Error("The server is busy, try again in a few minutes"), { code: 503 });
  const job = { id: crypto.randomUUID(), status: "queued", progress: 0, title: "", result: null, error: null, at: Date.now() };
  jobs.set(job.id, job); byUrl.set(url, job.id);
  const go = async () => {
    active++; job.status = "starting";
    try { job.result = await importUrl(url, job); job.status = "done"; job.progress = 100; }
    catch (e) { job.status = "error"; job.error = e.message; byUrl.delete(url); }
    finally { active--; job.at = Date.now(); cleanup(); const next = waiting.shift(); if (next) next(); }
  };
  if (active < MAX_PARALLEL) go(); else waiting.push(go);
  return job;
}
const publicJob = (j) => ({ id: j.id, status: j.status, progress: j.progress, title: j.title, queued: j.status === "queued" ? waiting.length : 0, result: j.result, error: j.error });

const hits = new Map();      // ip -> timestamps of imports
const fails = new Map();     // ip -> timestamps of wrong passwords
function tooMany(map, ip, limit, windowMs) {
  const now = Date.now(), list = (map.get(ip) || []).filter((t) => now - t < windowMs);
  map.set(ip, list);
  return list.length >= limit;
}
function clientIp(req) {
  const fwd = TRUST_PROXY && req.headers["x-forwarded-for"];
  return (fwd ? fwd.split(",")[0] : req.socket.remoteAddress || "").trim();
}
function hostAllowed(h) {
  h = h.toLowerCase().replace(/\.$/, "");
  return ALLOWED_HOSTS.includes("*") || ALLOWED_HOSTS.some((a) => h === a || h.endsWith("." + a));
}

// ---------- disk cleanup ----------
function cleanup() {
  const now = Date.now();
  let files = [];
  for (const f of fs.readdirSync(MEDIA)) {
    try { const st = fs.statSync(path.join(MEDIA, f)); files.push({ f, size: st.size, t: st.mtimeMs }); } catch {}
  }
  const busy = (x) => now - x.t < 10 * 60e3 && /\.part|\.ytdl|\.f\d+\./.test(x.f); // active download fragments
  for (const x of files) if (now - x.t > RETAIN_HOURS * 3600e3 && !busy(x)) { try { fs.unlinkSync(path.join(MEDIA, x.f)); } catch {} x.gone = true; }
  files = files.filter((x) => !x.gone).sort((a, b) => a.t - b.t);
  let total = files.reduce((a, x) => a + x.size, 0);
  for (const x of files) {
    if (total <= MAX_MEDIA_GB * 2 ** 30) break;
    if (busy(x) || now - x.t < 5 * 60e3) continue;
    try { fs.unlinkSync(path.join(MEDIA, x.f)); total -= x.size; } catch {}
  }
  for (const [id, j] of jobs) if (j.status === "done" || j.status === "error") if (now - j.at > 3600e3) jobs.delete(id);
  for (const m of [hits, fails]) for (const [ip, l] of m) if (!l.some((t) => now - t < 3600e3)) m.delete(ip);
}
setInterval(cleanup, 10 * 60e3).unref();

// ---------- HTTP ----------
const TYPES = { ".html": "text/html; charset=utf-8", ".mp4": "video/mp4" };
const SECURITY = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
};

function sendFile(req, res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end("Not found"); }
    const head = { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Accept-Ranges": "bytes", "Cache-Control": cache };
    const range = req.headers.range && req.headers.range.match(/^bytes=(\d*)-(\d*)$/);
    let start = 0, end = st.size - 1, code = 200;
    if (range && (range[1] || range[2])) {
      start = range[1] ? +range[1] : Math.max(0, st.size - +range[2]);
      end = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
      if (start >= st.size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
      code = 206; head["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
    }
    head["Content-Length"] = end - start + 1;
    res.writeHead(code, head);
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file, { start, end }).on("error", () => res.destroy()).pipe(res);
  });
}
function json(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
const digest = (s) => crypto.createHash("sha256").update(String(s)).digest();
function authorized(req) {
  if (!PASSWORD) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!m) return false;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const pass = decoded.slice(decoded.indexOf(":") + 1);
  return crypto.timingSafeEqual(digest(pass), digest(PASSWORD));
}

const server = http.createServer((req, res) => {
  for (const k in SECURITY) res.setHeader(k, SECURITY[k]);
  if (req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  let u;
  try { u = new URL(req.url, "http://x"); } catch { res.writeHead(400); return res.end(); }
  const ip = clientIp(req);

  // Health check stays open for the hosting platform.
  if (u.pathname === "/api/health") {
    return execFile(YTDLP, ["--version"], { timeout: 10e3 }, (err, out) => json(res, err ? 500 : 200, { ok: !err, ytdlp: String(out || "").trim() }));
  }
  if (!authorized(req)) {
    if (tooMany(fails, ip, 20, 15 * 60e3)) return json(res, 429, { error: "Too many attempts, try again later" });
    if (req.headers.authorization) fails.get(ip).push(Date.now());
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Clipal", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Password required");
  }

  if (u.pathname === "/api/import" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on("end", () => {
      let url;
      try { url = new URL(JSON.parse(body).url); } catch { return json(res, 400, { error: "Invalid link" }); }
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return json(res, 400, { error: "Only plain http and https links" });
      if (!hostAllowed(url.hostname)) return json(res, 400, { error: "This site is not supported" });
      if (tooMany(hits, ip, IMPORTS_PER_HOUR, 3600e3)) return json(res, 429, { error: "Too many imports this hour, try again later" });
      try { const job = startJob(url.href); hits.get(ip).push(Date.now()); json(res, 202, publicJob(job)); }
      catch (e) { json(res, e.code || 500, { error: e.message }); }
    });
    return;
  }
  const jm = u.pathname.match(/^\/api\/job\/([\w-]{36})$/);
  if (jm && req.method === "GET") {
    const job = jobs.get(jm[1]);
    return job ? json(res, 200, publicJob(job)) : json(res, 404, { error: "Unknown job" });
  }

  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  if (u.pathname === "/" || u.pathname === "/index.html") return sendFile(req, res, path.join(ROOT, "index.html"), "no-cache");
  const mm = u.pathname.match(/^\/media\/([\w-]+\.mp4)$/);
  if (mm) return sendFile(req, res, path.join(MEDIA, mm[1]), "private, max-age=3600");
  res.writeHead(404); res.end("Not found");
});
server.headersTimeout = 30e3;
server.requestTimeout = 60e3;

// Keep yt-dlp current: sites change often and an old yt-dlp is the usual cause of failed downloads.
// Works with the standalone binary used in the Docker image; harmless elsewhere.
function selfUpdate() {
  if (env.YTDLP_AUTO_UPDATE === "0") return;
  execFile(YTDLP, ["-U"], { timeout: 120e3 }, (err, out) => console.log("yt-dlp update:", err ? err.message.split("\n")[0] : lastLine(out) || String(out).trim().split("\n").pop()));
}
selfUpdate();
setInterval(selfUpdate, 24 * 3600e3).unref();

cleanup();
server.listen(PORT, () => console.log(`Clipal on port ${PORT}${PASSWORD ? " (password protected)" : " (no password: set APP_PASSWORD)"}`));
const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
