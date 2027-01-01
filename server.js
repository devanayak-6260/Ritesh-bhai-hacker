const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const pino = require("pino");
const {
  default: makeWASocket, useMultiFileAuthState,
  DisconnectReason, fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const PASSWORD = process.env.SITE_PASSWORD || "";
if (PASSWORD.length < 8) {
  console.error("SITE_PASSWORD set karein (kam se kam 8 characters).");
  process.exit(1);
}
const PAGE = fs.readFileSync(path.join(__dirname, "index.html"));
const jobs = new Map(); // number -> job
const hits = new Map(); // ip -> request times

async function pair(number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deva-pair-"));
  const job = { status: "starting", done: false };
  jobs.set(number, job);
  let sock, timer, sendCode, failCode;
  const codePromise = new Promise((res, rej) => { sendCode = res; failCode = rej; });

  function finish(status) {
    if (job.done) return;
    job.done = true;
    job.status = status;
    clearTimeout(timer);
    try { sock?.end(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    failCode(new Error("Code nahi ban paya. Dobara try karein."));
    setTimeout(() => jobs.delete(number), 30000);
  }
  timer = setTimeout(() => finish("expired"), 3 * 60 * 1000);

  let asked = false;
  async function connect() {
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    let version;
    try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
    sock = makeWASocket({
      auth: state, ...(version ? { version } : {}),
      logger: pino({ level: "silent" }), syncFullHistory: false
    });
    let saving = Promise.resolve();
    sock.ev.on("creds.update", () => { saving = saving.then(saveCreds).catch(() => {}); });

    sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
      if (connection === "open") {
        try {
          await new Promise(r => setTimeout(r, 5000));
          await saving;
          await saveCreds();
          const creds = fs.readFileSync(path.join(dir, "creds.json"));
          const id = "DEVA~" + zlib.gzipSync(creds).toString("base64");
          const me = sock.user.id.split(":")[0].split("@")[0] + "@s.whatsapp.net";
          await sock.sendMessage(me, { text: id });
          await sock.sendMessage(me, { text: "Upar wala SESSION_ID kisi ko na bhejein. Ise bot ki .env file mein daalein." });
          await new Promise(r => setTimeout(r, 4000));
          finish("sent");
        } catch (e) {
          console.error("SESSION SEND ERROR:", e.message);
          finish("failed");
        }
      } else if (connection === "close" && !job.done) {
        const reason = lastDisconnect?.error?.output?.statusCode;
        // pairing ke baad WhatsApp ek restart maangta hai
        if (reason === DisconnectReason.restartRequired) {
          await saving;
          connect().catch(() => finish("failed"));
        } else finish("failed");
      }
    });

    if (!asked && !state.creds.registered) {
      asked = true;
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(number);
          job.status = "waiting";
          sendCode(code);
        } catch (e) {
          console.error("PAIRING ERROR:", e.message);
          finish("failed");
        }
      }, 3000);
    }
  }
  connect().catch(() => finish("failed"));
  job.token = crypto.randomBytes(16).toString("hex");
  return { code: await codePromise, token: job.token };
}

const hash = v => crypto.createHash("sha256").update(String(v)).digest();

function reply(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PAGE);
  }
  if (req.method === "GET" && url.pathname === "/status") {
    const job = [...jobs.values()].find(j => j.token && j.token === url.searchParams.get("token"));
    return reply(res, 200, { status: job ? job.status : "expired" });
  }
  if (req.method !== "POST" || url.pathname !== "/pair") return reply(res, 404, { error: "Not found" });

  let body = "";
  req.on("data", c => { body += c; if (body.length > 1000) req.destroy(); });
  req.on("end", async () => {
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").pop().trim();
    const recent = (hits.get(ip) || []).filter(t => Date.now() - t < 60000);
    if (recent.length >= 5) return reply(res, 429, { error: "1 minute baad try karein." });
    hits.set(ip, [...recent, Date.now()]);
    let data;
    try { data = JSON.parse(body); } catch { return reply(res, 400, { error: "Galat request." }); }
    if (!crypto.timingSafeEqual(hash(data?.password), hash(PASSWORD)))
      return reply(res, 401, { error: "Password galat hai." });
    const number = String(data.number || "").replace(/\D/g, "");
    if (!/^\d{10,15}$/.test(number)) return reply(res, 400, { error: "Country code ke saath number daalein." });
    if (jobs.has(number)) return reply(res, 409, { error: "Is number ka request chal raha hai. Thoda rukein." });
    try { reply(res, 200, await pair(number)); }
    catch (e) { reply(res, 500, { error: e.message }); }
  });
}).listen(process.env.PORT || 3000, () => console.log("Pair site chalu hai"));
