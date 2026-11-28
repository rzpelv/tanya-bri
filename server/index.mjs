import http from "node:http";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve, extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, sha256 } from "./store.mjs";
import { Rag } from "./rag.mjs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { embed, embedModel, generate, listModels, setModel, DEFAULT_MODEL, chatModel, provider, configKey, baseUrl, setBaseUrl, normalizeBaseUrl, ENV_BASE_URL, ENV_KEY } from "./ai.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const staticRoot = resolve(process.env.STATIC_DIR || join(here, "..", "dist"));
const dataDir = resolve(process.env.DATA_DIR || join(here, "..", "data"));
const MAX_UPLOAD = 50 * 1024 * 1024;

const store = await new Store(dataDir).load();
const envKey = ENV_KEY;
const DAILY_AI_LIMIT = process.env.AI_DAILY_LIMIT ? Number(process.env.AI_DAILY_LIMIT) : Infinity;
setBaseUrl(store.config.aiBaseUrl);
setModel(store.config.aiModel);
// The server key only ever goes to the server's own address.
const getKey = () => store.config[configKey()] || (baseUrl() === ENV_BASE_URL ? envKey : null) || null;
const canEmbed = () => store.config.noEmbed !== embedModel();
const rag = new Rag(store, { getKey, canEmbed });
rag.embedMissing();

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".webmanifest": "application/manifest+json",
};

function send(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("Ukuran file melebihi 50 MB.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try {
    return JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8") || "{}");
  } catch (error) {
    if (error.status) throw error;
    throw Object.assign(new Error("Permintaan tidak valid."), { status: 400 });
  }
}

const publicDoc = ({ embedding, ...doc }) => ({ ...doc, embedding: Boolean(embedding) });

function status() {
  return {
    ai: Boolean(getKey()),
    keySource: store.config[configKey()] ? "app" : getKey() ? "env" : null,
    embeddings: canEmbed(),
    keyHint: getKey() ? `…${getKey().slice(-4)}` : null,
    hasEnvKey: Boolean(envKey),
    baseUrl: baseUrl() || null,
    baseSource: store.config.aiBaseUrl ? "app" : baseUrl() ? "env" : null,
    custom: Boolean(store.config.aiBaseUrl || store.config[configKey()]),
    model: chatModel(),
    customModel: store.config.aiModel || null,
    defaultModel: DEFAULT_MODEL,
    provider: provider(),
  };
}

// Access code gate: one shared code, remembered by the browser for a year.
const accessCode = () => process.env.ACCESS_CODE?.trim() || store.config.accessCode || null;
const sessionToken = (code) => createHmac("sha256", code).update("tanya-bri-session").digest("hex");
const COOKIE = "tb_session";

function cookies(req) {
  return Object.fromEntries(
    (req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter(([k, v]) => k && v),
  );
}

function authed(req) {
  const code = accessCode();
  if (!code) return true;
  const given = Buffer.from(cookies(req)[COOKIE] || "");
  const want = Buffer.from(sessionToken(code));
  return given.length === want.length && timingSafeEqual(given, want);
}

// One shared bucket: forwarded IPs can be spoofed, and the app has a single shared code.
const failures = new Map();

async function login(req, res) {
  const ip = "all";
  const now = Date.now();
  const entry = failures.get(ip);
  if (entry && entry.until > now && entry.count >= 30)
    return send(res, 429, { error: "Terlalu banyak percobaan. Coba lagi dalam 15 menit." });
  const { code } = await readJson(req);
  const expected = accessCode();
  const given = Buffer.from(String(code || "").trim().toLowerCase());
  const want = Buffer.from(String(expected || "").toLowerCase());
  if (!expected || given.length !== want.length || !timingSafeEqual(given, want)) {
    const next = entry && entry.until > now ? entry : { count: 0, until: now + 15 * 60_000 };
    next.count += 1;
    failures.set(ip, next);
    return send(res, 401, { error: "Kode akses salah." });
  }
  failures.delete(ip);
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${COOKIE}=${sessionToken(expected)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`,
  );
  return send(res, 200, { ok: true });
}

const usage = { day: "", count: 0 };
function takeAiAnswer() {
  const day = new Date().toISOString().slice(0, 10);
  if (usage.day !== day) Object.assign(usage, { day, count: 0 });
  if (usage.count >= DAILY_AI_LIMIT) return false;
  usage.count += 1;
  return true;
}

async function api(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (pathname === "/api/session" && method === "GET")
    return send(res, 200, { required: Boolean(accessCode()), authed: authed(req) });
  if (pathname === "/api/login" && method === "POST") return login(req, res);
  if (!authed(req)) {
    if (method === "GET" && /\/file$/.test(pathname)) {
      res.writeHead(302, { Location: "/" });
      return res.end();
    }
    return send(res, 401, { error: "Masukkan kode akses dulu.", auth: true });
  }

  if (pathname === "/api/status" && method === "GET") return send(res, 200, status());

  if (pathname === "/api/documents" && method === "GET")
    return send(res, 200, { documents: store.documents.map(publicDoc) });

  if (pathname === "/api/documents" && method === "POST") {
    const name = decodeURIComponent(req.headers["x-filename"] || "dokumen.pdf").slice(0, 200);
    const buffer = await readBody(req, MAX_UPLOAD);
    if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-")
      return send(res, 400, { error: "File ini bukan PDF." });
    const replaces = url.searchParams.get("replace") || undefined;
    if (replaces && !store.get(replaces))
      return send(res, 404, { error: "Dokumen yang mau diganti tidak ditemukan." });
    const duplicate = store.findByHash(sha256(buffer));
    if (duplicate && duplicate.id !== replaces)
      return send(res, 409, { error: `File ini sudah ada di pustaka sebagai "${duplicate.name}".` });
    if (duplicate) return send(res, 409, { error: "File pengganti sama persis dengan versi lama." });
    const doc = await store.addFile(name, buffer, { replaces });
    rag.ingest(doc);
    return send(res, 201, { document: publicDoc(doc) });
  }

  const match = pathname.match(/^\/api\/documents\/([\w-]+)(\/file)?$/);
  if (match) {
    const doc = store.get(match[1]);
    if (!doc && match[2] && method === "GET") {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Dokumen sudah dihapus</title><body style="font-family:system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#1c2b3d"><h1 style="font-size:1.4rem">Dokumen sudah dihapus</h1><p>PDF yang dikutip jawaban ini sudah dihapus dari pustaka Tanya BRI. Unggah ulang dokumennya bila masih diperlukan.</p><p><a href="/" style="color:#0a3d7a">Kembali ke Tanya BRI</a></p></body>`,
      );
    }
    if (!doc) return send(res, 404, { error: "Dokumen tidak ditemukan." });
    if (match[2] && method === "GET") {
      const file = store.filePath(doc.id);
      const { size } = await stat(file);
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": size,
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
        "X-Content-Type-Options": "nosniff",
      });
      return createReadStream(file)
        .on("error", () => res.destroy())
        .pipe(res);
    }
    if (!match[2] && method === "DELETE") {
      await store.remove(doc.id);
      rag.invalidate();
      return send(res, 200, { ok: true });
    }
  }

  if (pathname === "/api/chat" && method === "POST") {
    const { question, history, docIds } = await readJson(req);
    const text = String(question || "").trim().slice(0, 2000);
    if (!text) return send(res, 400, { error: "Pertanyaan kosong." });
    const turns = Array.isArray(history)
      ? history
          .filter((m) => m && typeof m.content === "string" && m.content.trim())
          .map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.content }))
      : [];
    const scope = Array.isArray(docIds) ? docIds.filter((id) => typeof id === "string").slice(0, 50) : [];
    const searchOnly = Boolean(getKey()) && !takeAiAnswer();
    const result = await rag.ask(text, turns, { docIds: scope, searchOnly });
    if (searchOnly)
      result.notice = "Batas harian jawaban AI sudah tercapai, jadi sementara ditampilkan hasil pencarian.";
    return send(res, 200, result);
  }

  if (pathname === "/api/settings/key" && method === "PUT") {
    const body = await readJson(req);
    const base = body.baseUrl === undefined ? baseUrl() : normalizeBaseUrl(body.baseUrl) || ENV_BASE_URL;
    if (base && base !== ENV_BASE_URL) {
      let url;
      try {
        url = new URL(base);
      } catch {}
      const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if (!url || url.search || url.hash || !(url.protocol === "https:" || (local && url.protocol === "http:")))
        return send(res, 400, { error: "Alamat API harus diawali https:// (contoh: https://router.classai.id/v1)." });
    }
    const typed = String(body.key || "").trim();
    if (typed && !/^\S{20,300}$/.test(typed)) return send(res, 400, { error: "Format API key tidak valid." });
    // A saved key stays with its address; another address needs its own key (or the server's, for the server's address).
    const value = typed || (base === baseUrl() ? getKey() : base === ENV_BASE_URL ? envKey : null);
    if (!value) return send(res, 400, { error: "Isi API key untuk alamat ini." });
    const chosen = body.model === undefined ? store.config.aiModel || "" : String(body.model).trim();
    if (!/^[\w.:/@+-]{0,120}$/.test(chosen)) return send(res, 400, { error: "Nama model tidak valid." });
    try {
      const reply = await generate(
        value,
        { system: "Balas singkat.", contents: [{ role: "user", parts: [{ text: "tes" }] }], model: chosen || DEFAULT_MODEL },
        base,
      );
      if (!reply) throw new Error("tidak ada jawaban dari layanan ini");
    } catch (error) {
      const hint = error.status === 404 && base && !/\/v\d+$/.test(base) ? ' Alamat API biasanya diakhiri "/v1".' : "";
      const models = (await listModels(value, base).catch(() => [])).slice(0, 300);
      const pick = models.length ? " Pilih salah satu model yang tersedia di kolom Model." : "";
      return send(res, 400, { error: `Gagal terhubung ke ${provider(base)}: ${error.message}.${hint}${pick}`, models });
    }
    // Some services have no embeddings; documents are then found by keyword search only.
    let embedOk = true;
    try {
      await embed(value, ["tes"], "RETRIEVAL_QUERY", base);
    } catch (error) {
      embedOk = error.status !== 404 && error.status !== 405;
    }
    if (base && base !== ENV_BASE_URL) store.config.aiBaseUrl = base;
    else delete store.config.aiBaseUrl;
    if (value !== envKey || base !== ENV_BASE_URL) store.config[configKey(base)] = value;
    else delete store.config[configKey(base)];
    // Remembered per endpoint and model, so a different embedding model is tried again.
    if (embedOk) delete store.config.noEmbed;
    else store.config.noEmbed = embedModel(base);
    if (base && chosen && chosen !== DEFAULT_MODEL) store.config.aiModel = chosen;
    else delete store.config.aiModel;
    setBaseUrl(store.config.aiBaseUrl);
    setModel(store.config.aiModel);
    await store.saveConfig();
    rag.embedMissing();
    return send(res, 200, status());
  }

  if (pathname === "/api/settings/key" && method === "DELETE") {
    delete store.config.aiBaseUrl;
    delete store.config.aiKey;
    delete store.config.geminiKey;
    delete store.config.noEmbed;
    delete store.config.aiModel;
    setBaseUrl(null);
    setModel(null);
    await store.saveConfig();
    rag.embedMissing();
    return send(res, 200, status());
  }

  send(res, 404, { error: "Tidak ditemukan." });
}

async function serveStatic(req, res, url) {
  const pathname = decodeURIComponent(url.pathname);
  let file = resolve(staticRoot, "." + pathname);
  if (!file.startsWith(staticRoot + "/") && file !== staticRoot) {
    res.writeHead(403);
    return res.end();
  }
  let body;
  try {
    body = await readFile(file);
  } catch {
    file = join(staticRoot, "index.html");
    body = await readFile(file).catch(() => null);
    if (!body) {
      res.writeHead(404);
      return res.end("Tidak ditemukan");
    }
  }
  res.writeHead(200, {
    "Content-Type": types[extname(file)] || "application/octet-stream",
    "Cache-Control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      return await serveStatic(req, res, url);
    } catch (error) {
      console.error(error);
      if (!res.headersSent)
        send(res, error.status || 500, { error: error.status ? error.message : "Terjadi kesalahan di server." });
      else res.end();
    }
  })
  .listen(Number(process.env.PORT || 3000), "0.0.0.0", () =>
    console.log(`Tanya BRI is serving on ${process.env.PORT || 3000}`),
  );
