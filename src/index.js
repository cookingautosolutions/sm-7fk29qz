// repressurizer Worker entry.
// Static pages in ./public are served by the ASSETS binding; /api/* is handled here.
import { PRODUCT, COMMISSION_PER_ORDER, influencerFor, priceFor } from "./config.js";
import { newebpayConfig, encryptTradeInfo, tradeSha, readNewebpayPost } from "./newebpay.js";
import { lgsBase, lgsFields, lgsDecode, lgsCall, unixNow, LGS_TYPE, SHIP_TYPE_711, TRADE_TYPE_NO_PAYMENT, RET_LABELS } from "./logistics.js";
import { requireAdmin } from "./admin-auth.js";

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
// 7-11 store chosen on the NewebPay store map, before checkout.
const PICKS_SCHEMA = `CREATE TABLE IF NOT EXISTS store_picks (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
  store_id TEXT, store_name TEXT, store_addr TEXT, store_tel TEXT
)`;
// Shipment columns added to orders after launch (ALTER fails harmlessly if they already exist).
const ORDER_COLUMNS = [
  "store_addr TEXT", "lgs_status TEXT", "lgs_trade_no TEXT", "lgs_no TEXT", "store_print_no TEXT",
  "lgs_ret_id TEXT", "lgs_ret_string TEXT", "lgs_event_time TEXT", "lgs_message TEXT",
  "lgs_updated_at TEXT", "picked_up_at TEXT",
];
const EVENTS_SCHEMA = `CREATE TABLE IF NOT EXISTS payment_events (at TEXT NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT)`;

let schemaReady = false;
async function db(env) {
  if (!schemaReady) {
    await env.DB.prepare(SCHEMA).run();
    await env.DB.prepare(RATE_SCHEMA).run();
    await env.DB.prepare(RATE_INDEX).run();
    await env.DB.prepare(EVENTS_SCHEMA).run();
    await env.DB.prepare(PICKS_SCHEMA).run();
    const cols = await env.DB.prepare("PRAGMA table_info(orders)").all();
    const have = new Set((cols.results || []).map((c) => c.name));
    for (const def of ORDER_COLUMNS) {
      if (!have.has(def.split(" ")[0])) await env.DB.prepare(`ALTER TABLE orders ADD COLUMN ${def}`).run();
    }
    schemaReady = true;
  }
  return env.DB;
}

const json = (data, status = 200) => Response.json(data, { status });
const nowIso = () => new Date().toISOString();

function newOrderId(prefix = "RP") {
  // e.g. RP20261210T1530X7K2 (letters/digits only, <= 30 chars as NewebPay requires)
  const d = new Date(Date.now() + 8 * 3600e3).toISOString(); // Taiwan time
  const stamp = d.slice(0, 10).replace(/-/g, "") + "T" + d.slice(11, 16).replace(":", "");
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)))
    .map((b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32])
    .join("");
  return `${prefix}${stamp}${rand}`;
}

function clean(v, max) {
  return String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);
}

// Checkout rate limit: at most RATE_MAX attempts per visitor IP within RATE_WINDOW seconds.
// The IP is stored only as a one-way hash and old rows are deleted after a day.
const RATE_MAX = 5;
const RATE_WINDOW = 600;
async function rateLimited(env, request, bucket = "checkout", max = RATE_MAX) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`rp-${bucket}:` + ip));
  const key = [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = Math.floor(Date.now() / 1000);
  const d = await db(env);
  const row = await d
    .prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND at > ?")
    .bind(key, now - RATE_WINDOW)
    .first();
  if ((row?.n ?? 0) >= max) return true;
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
  const pickId = clean(body.pick, 30);
  const note = clean(body.note, 200);
  const errors = [];
  if (!name) errors.push("name");
  if (!/^09\d{8}$/.test(phone)) errors.push("phone");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("email");
  const pick = pickId ? await loadPick(env, pickId) : null;
  if (!pick) errors.push("pick");
  if (!body.agree) errors.push("agree");
  if (errors.length) return json({ error: "invalid", fields: errors }, 400);
  if (await rateLimited(env, request)) return json({ error: "rate_limited" }, 429);
  // One store pick = one payment attempt (NewebPay rejects a reused order number).
  const dExisting = await db(env);
  if (await dExisting.prepare("SELECT 1 FROM orders WHERE id = ?").bind(pick.id).first()) {
    return json({ error: "pick_used" }, 409);
  }
  if (!(await verifyTurnstile(env, body.turnstile, request.headers.get("CF-Connecting-IP")))) {
    return json({ error: "turnstile" }, 403);
  }

  const influencer = influencerFor(body.ref, env);
  const amount = priceFor(influencer);
  const id = pick.id;
  const origin = new URL(request.url).origin;

  const d = await db(env);
  await d
    .prepare(
      `INSERT INTO orders (id, created_at, env, status, amount, ref_code, commission, name, phone, email, store_name, store_id, store_addr, note)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      pick.store_name,
      pick.store_id,
      pick.store_addr || null,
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

// ---------- 7-11 store map (NPA-B51) ----------
// The map's ReturnURL may be at most 50 characters, so it always uses the short shop address.
const shopOrigin = (env) => (env.SHOP_ORIGIN || "https://shop.cooking-group.com").replace(/\/$/, "");

async function loadPick(env, id) {
  const d = await db(env);
  const row = await d.prepare("SELECT * FROM store_picks WHERE id = ?").bind(id).first();
  if (!row || !row.store_id || !row.store_name) return null;
  if (!String(row.id).startsWith("RP")) return null; // old-style map numbers can't be shipped
  if (Date.now() - Date.parse(row.created_at) > 2 * 86400e3) return null; // 2 days
  return row;
}

async function handleMapStart(request, env) {
  const cfg = newebpayConfig(env);
  if (!cfg.ready) return json({ error: "payment_not_configured" }, 503);
  if (await rateLimited(env, request, "map", 20)) return json({ error: "rate_limited" }, 429);
  // NewebPay ties the chosen store to this number, and createShipment must use the same
  // number as the payment order, so the map number becomes the order number.
  const id = newOrderId();
  const returnUrl = `${shopOrigin(env)}/api/lgs/map`;
  if (returnUrl.length > 50) return json({ error: "return_url_too_long" }, 500);
  const d = await db(env);
  await d.batch([
    d.prepare("INSERT INTO store_picks (id, created_at) VALUES (?, ?)").bind(id, nowIso()),
    d.prepare("DELETE FROM store_picks WHERE created_at < ?").bind(new Date(Date.now() - 7 * 86400e3).toISOString()),
  ]);
  const fields = await lgsFields(cfg, {
    MerchantOrderNo: id,
    LgsType: LGS_TYPE,
    ShipType: SHIP_TYPE_711,
    ReturnURL: returnUrl,
    TimeStamp: unixNow(),
    ExtraData: "",
  });
  return json({ action: lgsBase(cfg, env) + "storeMap", fields });
}

// The buyer's browser is posted here by NewebPay after choosing a store.
async function handleMapReturn(request, env) {
  const cfg = newebpayConfig(env);
  const back = `${shopOrigin(env)}/checkout.html`;
  let info = null;
  try {
    info = await readCallbackForm(request);
    const data = await lgsDecode(cfg, (k) => info.form.get(k));
    if (!data) throw new Error(`no data: ${info.form.get("Status") || ""} ${info.form.get("Message") || ""}`);
    const id = clean(data.MerchantOrderNo, 30);
    const storeId = clean(data.StoreID, 10);
    const storeName = clean(data.StoreName, 40);
    if (!id || !storeId || !storeName) throw new Error("missing store fields");
    const d = await db(env);
    const r = await d
      .prepare("UPDATE store_picks SET store_id=?, store_name=?, store_addr=?, store_tel=? WHERE id=?")
      .bind(storeId, storeName, clean(data.StoreAddr, 100), clean(data.StoreTel, 20), id)
      .run();
    if (!r.meta || !r.meta.changes) throw new Error("unknown pick id");
    await logPaymentEvent(env, "storemap", true, { order: id, store: storeId });
    return Response.redirect(`${back}?pick=${encodeURIComponent(id)}`, 303);
  } catch (e) {
    const detail = { ...callbackSummary(request, info), ip: "", ua: "", error: String((e && e.message) || e) };
    console.error("storemap error", JSON.stringify(detail));
    await logPaymentEvent(env, "storemap", false, detail);
    return Response.redirect(`${back}?pick_error=1`, 303);
  }
}

async function handlePickInfo(url, env) {
  const pick = await loadPick(env, clean(url.searchParams.get("id"), 30));
  if (!pick) return json({ error: "not_found" }, 404);
  return json({ id: pick.id, storeId: pick.store_id, storeName: pick.store_name, storeAddr: pick.store_addr });
}

// ---------- Shipment status notify (NPA-B58) ----------
async function handleLgsNotify(request, env) {
  const cfg = newebpayConfig(env);
  let info = null;
  try {
    info = await readCallbackForm(request);
    const data = await lgsDecode(cfg, (k) => info.form.get(k));
    if (!data) throw new Error("no data");
    const id = clean(data.MerchantOrderNo, 30);
    const retId = clean(data.RetId ?? data.Retld, 10);
    const d = await db(env);
    await d
      .prepare(
        `UPDATE orders SET lgs_ret_id=?, lgs_ret_string=?, lgs_event_time=?, lgs_no=COALESCE(NULLIF(?, ''), lgs_no),
         picked_up_at=CASE WHEN ?='6' AND picked_up_at IS NULL THEN ? ELSE picked_up_at END, lgs_updated_at=? WHERE id=?`
      )
      .bind(retId, clean(data.RetString, 60), clean(data.EventTime, 30), clean(data.LgsNo, 30), retId, clean(data.EventTime, 30) || nowIso(), nowIso(), id)
      .run();
    await logPaymentEvent(env, "lgs_notify", true, { order: id, retId, ip: request.headers.get("cf-connecting-ip") || "" });
    return new Response("SUCCESS");
  } catch (e) {
    const detail = { ...callbackSummary(request, info), error: String((e && e.message) || e) };
    console.error("lgs notify error", JSON.stringify(detail));
    await logPaymentEvent(env, "lgs_notify", false, detail);
    return new Response("ERROR", { status: 400 });
  }
}

// ---------- Admin (protected by Cloudflare Access) ----------
const ADMIN_ORDER_COLUMNS =
  "id, created_at, env, status, amount, ref_code, commission, name, phone, email, store_name, store_id, store_addr, note, trade_no, paid_at, lgs_status, lgs_no, store_print_no, lgs_ret_id, lgs_ret_string, lgs_event_time, lgs_message, lgs_updated_at, picked_up_at";

async function adminOrders(env) {
  const d = await db(env);
  const r = await d.prepare(`SELECT ${ADMIN_ORDER_COLUMNS} FROM orders ORDER BY created_at DESC LIMIT 200`).all();
  return json({ mode: newebpayConfig(env).test ? "test" : "production", orders: r.results || [], retLabels: RET_LABELS });
}

async function getOrder(env, id) {
  const d = await db(env);
  return d.prepare(`SELECT * FROM orders WHERE id = ?`).bind(clean(id, 30)).first();
}

async function setLgs(env, id, fields) {
  const keys = Object.keys(fields);
  const d = await db(env);
  await d
    .prepare(`UPDATE orders SET ${keys.map((k) => `${k}=?`).join(", ")}, lgs_updated_at=? WHERE id=?`)
    .bind(...keys.map((k) => fields[k]), nowIso(), id)
    .run();
}

// Step 2+3: create the 7-11 shipment, then fetch the drop-off code.
async function adminShip(env, body) {
  const cfg = newebpayConfig(env);
  const o = await getOrder(env, body.id);
  if (!o) return json({ error: "not_found" }, 404);
  if (o.status !== "paid") return json({ error: "not_paid" }, 400);
  if (!o.store_id) return json({ error: "no_store_id" }, 400);
  const steps = [];
  if (!o.lgs_status) {
    const r = await lgsCall(cfg, env, "createShipment", {
      MerchantOrderNo: o.id,
      TradeType: TRADE_TYPE_NO_PAYMENT,
      UserName: String(o.name).slice(0, 20),
      UserTel: String(o.phone).replace(/\D/g, "").slice(0, 10),
      UserEmail: String(o.email).slice(0, 50),
      StoreID: o.store_id,
      Amt: String(o.amount),
      NotifyURL: `${shopOrigin(env)}/api/lgs/notify`,
      ItemDesc: PRODUCT.name,
      LgsType: LGS_TYPE,
      ShipType: SHIP_TYPE_711,
      TimeStamp: unixNow(),
    });
    steps.push({ step: "createShipment", ...r });
    if (r.status === "SUCCESS" || r.status === "1116") {
      await setLgs(env, o.id, { lgs_status: "created", lgs_message: `${r.status} ${r.message}`.trim() });
    } else {
      await setLgs(env, o.id, { lgs_message: `建立寄貨單失敗 ${r.status} ${r.message}`.trim() });
      return json({ ok: false, steps });
    }
  }
  const n = await adminShipNoCall(env, cfg, o.id);
  steps.push({ step: "getShipmentNo", ...n.result });
  return json({ ok: n.ok, steps });
}

async function adminShipNoCall(env, cfg, id) {
  const r = await lgsCall(cfg, env, "getShipmentNo", { MerchantOrderNo: [id], TimeStamp: unixNow() });
  const row = ((r.data && r.data.SUCCESS) || []).find((x) => x.MerchantOrderNo === id);
  if (r.status === "SUCCESS" && row) {
    await setLgs(env, id, {
      lgs_status: "numbered",
      lgs_no: String(row.LgsNo || ""),
      store_print_no: String(row.StorePrintNo || ""),
      lgs_message: "已取得寄件代碼",
    });
    return { ok: true, result: r };
  }
  const err = ((r.data && r.data.ERROR) || []).find((x) => x.MerchantOrderNo === id);
  await setLgs(env, id, { lgs_message: `取號失敗 ${err ? err.ErrorCode : r.status} ${r.message}`.trim() });
  return { ok: false, result: r };
}

async function adminShipNo(env, body) {
  const o = await getOrder(env, body.id);
  if (!o) return json({ error: "not_found" }, 404);
  const n = await adminShipNoCall(env, newebpayConfig(env), o.id);
  return json({ ok: n.ok, steps: [{ step: "getShipmentNo", ...n.result }] });
}

async function adminQuery(env, body) {
  const cfg = newebpayConfig(env);
  const o = await getOrder(env, body.id);
  if (!o) return json({ error: "not_found" }, 404);
  const q = await lgsCall(cfg, env, "queryShipment", { MerchantOrderNo: o.id, TimeStamp: unixNow() });
  const t = await lgsCall(cfg, env, "trace", { MerchantOrderNo: o.id, TimeStamp: unixNow() });
  const data = q.data || {};
  const retId = data.RetId ?? data.Retld;
  if (q.status === "SUCCESS" && retId !== undefined) {
    const fields = { lgs_ret_id: String(retId), lgs_ret_string: String(data.RetString || "") };
    if (data.LgsNo) fields.lgs_no = String(data.LgsNo);
    if (data.StorePrintNo) fields.store_print_no = String(data.StorePrintNo);
    if (String(retId) === "6" && !o.picked_up_at) fields.picked_up_at = nowIso();
    await setLgs(env, o.id, fields);
  }
  return json({ ok: q.status === "SUCCESS", steps: [{ step: "queryShipment", ...q }, { step: "trace", ...t }] });
}

// Label printing opens NewebPay's page in the browser, so return the form to post.
async function adminLabel(env, body) {
  const cfg = newebpayConfig(env);
  const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map((x) => clean(x, 30)).filter(Boolean).slice(0, 18);
  if (!ids.length) return json({ error: "no_ids" }, 400);
  const fields = await lgsFields(cfg, { LgsType: LGS_TYPE, ShipType: SHIP_TYPE_711, MerchantOrderNo: ids, TimeStamp: unixNow() });
  return json({ action: lgsBase(cfg, env) + "printLabel", fields });
}

async function handleAdmin(request, env, p) {
  const auth = await requireAdmin(request, env);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  if (p === "/api/admin/orders" && request.method === "GET") return adminOrders(env);
  if (request.method !== "POST") return json({ error: "not_found" }, 404);
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  if (p === "/api/admin/ship") return adminShip(env, body);
  if (p === "/api/admin/shipno") return adminShipNo(env, body);
  if (p === "/api/admin/query") return adminQuery(env, body);
  if (p === "/api/admin/label") return adminLabel(env, body);
  return json({ error: "not_found" }, 404);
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
        admin: Boolean(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD),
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
    if (p === "/api/lgs/map-start" && request.method === "POST") return handleMapStart(request, env);
    if (p === "/api/lgs/map" && request.method === "POST") return handleMapReturn(request, env);
    if (p === "/api/lgs/pick" && request.method === "GET") return handlePickInfo(url, env);
    if (p === "/api/lgs/notify" && request.method === "POST") return handleLgsNotify(request, env);
    if (p.startsWith("/api/admin/")) return handleAdmin(request, env, p);

    if (p.startsWith("/api/")) return json({ error: "not_found" }, 404);
    return env.ASSETS.fetch(request);
  },
};
