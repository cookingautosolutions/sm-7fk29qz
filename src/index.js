// repressurizer Worker entry.
// Static pages in ./public are served by the ASSETS binding; /api/* is handled here.
import { PRODUCT, COMMISSION_PER_ORDER, influencerFor, priceFor } from "./config.js";
import { newebpayConfig, encryptTradeInfo, tradeSha, readNewebpayPost } from "./newebpay.js";

const SCHEMA = `CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  env TEXT NOT NULL,
  status TEXT NOT NULL,
  amount INTEGER NOT NULL,
  ref_code TEXT,
  commission INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  store_name TEXT NOT NULL,
  store_id TEXT,
  note TEXT,
  trade_no TEXT,
  paid_at TEXT,
  pay_message TEXT,
  updated_at TEXT
)`;

const RATE_SCHEMA = `CREATE TABLE IF NOT EXISTS rate_events (key TEXT NOT NULL, at INTEGER NOT NULL)`;
const RATE_INDEX = `CREATE INDEX IF NOT EXISTS rate_events_key_at ON rate_events (key, at)`;
// Payment callback log (NewebPay notify/return), for troubleshooting. No card data is ever stored.
const EVENTS_SCHEMA = `CREATE TABLE IF NOT EXISTS payment_events (at TEXT NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT)`;

let schemaReady = false;
async function db(env) {
  if (!schemaReady) {
    await env.DB.prepare(SCHEMA).run();
    await env.DB.prepare(RATE_SCHEMA).run();
    await env.DB.prepare(RATE_INDEX).run();
    await env.DB.prepare(EVENTS_SCHEMA).run();
    schemaReady = true;
  }
  return env.DB;
}

const json = (data, status = 200) => Response.json(data, { status });
const nowIso = () => new Date().toISOString();

function newOrderId() {
  // e.g. RP20261210T1530X7K2 (letters/digits only, <= 30 chars as NewebPay requires)
  const d = new Date(Date.now() + 8 * 3600e3).toISOString(); // Taiwan time
  const stamp = d.slice(0, 10).replace(/-/g, "") + "T" + d.slice(11, 16).replace(":", "");
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)))
    .map((b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32])
    .join("");
  return `RP${stamp}${rand}`;
}

function clean(v, max) {
  return String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);
}

// Checkout rate limit: at most RATE_MAX attempts per visitor IP within RATE_WINDOW seconds.
// The IP is stored only as a one-way hash and old rows are deleted after a day.
const RATE_MAX = 5;
const RATE_WINDOW = 600;
async function rateLimited(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("rp-checkout:" + ip));
  const key = [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = Math.floor(Date.now() / 1000);
  const d = await db(env);
  const row = await d
    .prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND at > ?")
    .bind(key, now - RATE_WINDOW)
    .first();
  if ((row?.n ?? 0) >= RATE_MAX) return true;
  await d.batch([
    d.prepare("INSERT INTO rate_events (key, at) VALUES (?, ?)").bind(key, now),
    d.prepare("DELETE FROM rate_events WHERE at < ?").bind(now - 86400),
  ]);
  return false;
}

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET_KEY) return true; // not configured yet: skip
  if (!token) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET_KEY);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const j = await r.json();
    return j.success === true;
  } catch (e) {
    console.error("turnstile verify error", e.message);
    return false;
  }
}

async function handleCheckout(request, env) {
  const cfg = newebpayConfig(env);
  if (!cfg.ready) return json({ error: "payment_not_configured" }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  const name = clean(body.name, 30);
  const phone = clean(body.phone, 20).replace(/[\s-]/g, "");
  const email = clean(body.email, 100);
  const storeName = clean(body.storeName, 40);
  const storeId = clean(body.storeId, 10);
  const note = clean(body.note, 200);
  const errors = [];
  if (!name) errors.push("name");
  if (!/^09\d{8}$/.test(phone)) errors.push("phone");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("email");
  if (!storeName) errors.push("storeName");
  if (storeId && !/^\d{6}$/.test(storeId)) errors.push("storeId");
  if (!body.agree) errors.push("agree");
  if (errors.length) return json({ error: "invalid", fields: errors }, 400);
  if (await rateLimited(env, request)) return json({ error: "rate_limited" }, 429);
  if (!(await verifyTurnstile(env, body.turnstile, request.headers.get("CF-Connecting-IP")))) {
    return json({ error: "turnstile" }, 403);
  }

  const influencer = influencerFor(body.ref, env);
  const amount = priceFor(influencer);
  const id = newOrderId();
  const origin = new URL(request.url).origin;

  const d = await db(env);
  await d
    .prepare(
      `INSERT INTO orders (id, created_at, env, status, amount, ref_code, commission, name, phone, email, store_name, store_id, note)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      nowIso(),
      cfg.test ? "test" : "production",
      amount,
      influencer?.code ?? null,
      influencer ? COMMISSION_PER_ORDER : 0,
      name,
      phone,
      email,
      storeName,
      storeId || null,
      note || null
    )
    .run();

  const tradeInfo = await encryptTradeInfo(cfg, {
    MerchantID: cfg.merchantId,
    RespondType: "JSON",
    TimeStamp: String(Math.floor(Date.now() / 1000)),
    Version: "2.0",
    LangType: "zh-tw",
    MerchantOrderNo: id,
    Amt: String(amount),
    ItemDesc: `${PRODUCT.name} x1`,
    TradeLimit: "900",
    Email: email,
    EmailModify: "0",
    LoginType: "0",
    CREDIT: "1",
    ReturnURL: `${origin}/api/newebpay/return`,
    NotifyURL: `${origin}/api/newebpay/notify`,
    ClientBackURL: `${origin}/checkout.html`,
  });

  return json({
    orderId: id,
    amount,
    influencer: influencer?.name ?? null,
    test: cfg.test,
    gateway: cfg.gateway,
    fields: {
      MerchantID: cfg.merchantId,
      TradeInfo: tradeInfo,
      TradeSha: await tradeSha(cfg, tradeInfo),
      Version: "2.0",
    },
  });
}

// Record a verified NewebPay result. Safe to call more than once for the same order.
async function applyResult(env, cfg, parsed) {
  const r = parsed.result || {};
  const id = String(r.MerchantOrderNo || "");
  if (!id) return null;
  const d = await db(env);
  const order = await d.prepare("SELECT * FROM orders WHERE id = ?").bind(id).first();
  if (!order) return null;
  if (r.MerchantID && r.MerchantID !== cfg.merchantId) throw new Error("merchant mismatch");

  if (parsed.status === "SUCCESS") {
    if (Number(r.Amt) !== order.amount) throw new Error("amount mismatch");
    if (order.status !== "paid") {
      await d
        .prepare(
          "UPDATE orders SET status='paid', trade_no=?, paid_at=?, pay_message=?, updated_at=? WHERE id=?"
        )
        .bind(String(r.TradeNo || ""), String(r.PayTime || nowIso()), String(parsed.message || ""), nowIso(), id)
        .run();
    }
  } else if (order.status === "pending") {
    await d
      .prepare("UPDATE orders SET status='failed', pay_message=?, updated_at=? WHERE id=?")
      .bind(`${parsed.status || ""} ${parsed.message || ""}`.trim(), nowIso(), id)
      .run();
  }
  return id;
}

// Read a NewebPay callback body. Works even if the Content-Type header is missing or unusual.
async function readCallbackForm(request) {
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("multipart/form-data")) return { form: await request.formData(), ct, size: -1 };
  const text = await request.text();
  return { form: new URLSearchParams(text), ct, size: text.length };
}

// Short description of a callback for the logs. Never logs TradeInfo/TradeSha values.
function callbackSummary(request, info) {
  const keys = info && info.form ? [...info.form.keys()].join(",") : "";
  return {
    host: new URL(request.url).host,
    contentType: info ? info.ct : request.headers.get("content-type") || "",
    bodyLength: info ? info.size : -1,
    fields: keys,
    ip: request.headers.get("cf-connecting-ip") || "",
    ua: (request.headers.get("user-agent") || "").slice(0, 80),
  };
}

async function logPaymentEvent(env, kind, ok, detail) {
  try {
    const d = await db(env);
    await d
      .prepare("INSERT INTO payment_events (at, kind, ok, detail) VALUES (?, ?, ?, ?)")
      .bind(nowIso(), kind, ok ? 1 : 0, JSON.stringify(detail).slice(0, 1000))
      .run();
  } catch (e) {
    console.error("payment_events insert failed", e.message);
  }
}

async function handleNotify(request, env) {
  const cfg = newebpayConfig(env);
  let info = null;
  try {
    info = await readCallbackForm(request);
    const parsed = await readNewebpayPost(cfg, info.form);
    const id = await applyResult(env, cfg, parsed);
    const detail = { ...callbackSummary(request, info), order: id, status: parsed.status };
    console.log("notify ok", JSON.stringify(detail));
    await logPaymentEvent(env, "notify", true, detail);
    return new Response("OK");
  } catch (e) {
    const detail = { ...callbackSummary(request, info), error: String((e && e.message) || e) };
    console.error("notify error", JSON.stringify(detail));
    await logPaymentEvent(env, "notify", false, detail);
    return new Response("ERROR", { status: 400 });
  }
}

async function handleReturn(request, env) {
  const cfg = newebpayConfig(env);
  const origin = new URL(request.url).origin;
  let id = null;
  let info = null;
  try {
    info = await readCallbackForm(request);
    const parsed = await readNewebpayPost(cfg, info.form);
    id = await applyResult(env, cfg, parsed);
    await logPaymentEvent(env, "return", true, { ...callbackSummary(request, info), ip: "", ua: "", order: id, status: parsed.status });
  } catch (e) {
    const detail = { ...callbackSummary(request, info), error: String((e && e.message) || e) };
    detail.ip = "";
    detail.ua = "";
    console.error("return error", JSON.stringify(detail));
    await logPaymentEvent(env, "return", false, detail);
  }
  const to = id ? `${origin}/thanks.html?order=${encodeURIComponent(id)}` : `${origin}/thanks.html`;
  return Response.redirect(to, 303);
}

async function handleOrderStatus(url, env) {
  const id = clean(url.searchParams.get("id"), 40);
  if (!id) return json({ error: "missing_id" }, 400);
  const d = await db(env);
  const o = await d
    .prepare("SELECT id, status, amount, store_name, created_at, paid_at, env FROM orders WHERE id = ?")
    .bind(id)
    .first();
  if (!o) return json({ error: "not_found" }, 404);
  return json(o);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p === "/api/health") {
      // Reports only whether settings look right, never their values.
      const cfg = newebpayConfig(env);
      return json({
        ok: true,
        mode: cfg.test ? "test" : "production",
        paymentReady: cfg.ready,
        hashKeyLength32: cfg.hashKey?.length === 32,
        hashIvLength16: cfg.hashIv?.length === 16,
        database: Boolean(env.DB),
        turnstile: Boolean(env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY),
      });
    }
    if (p === "/api/price") {
      const inf = influencerFor(url.searchParams.get("ref"), env);
      return json({ price: priceFor(inf), listPrice: PRODUCT.price, influencer: inf?.name ?? null, test: newebpayConfig(env).test, turnstileSiteKey: env.TURNSTILE_SECRET_KEY ? env.TURNSTILE_SITE_KEY : null });
    }
    if (p === "/api/checkout" && request.method === "POST") return handleCheckout(request, env);
    if (p === "/api/newebpay/notify" && request.method === "POST") return handleNotify(request, env);
    if (p === "/api/newebpay/return" && request.method === "POST") return handleReturn(request, env);
    if (p === "/api/order" && request.method === "GET") return handleOrderStatus(url, env);

    if (p.startsWith("/api/")) return json({ error: "not_found" }, 404);
    return env.ASSETS.fetch(request);
  },
};
