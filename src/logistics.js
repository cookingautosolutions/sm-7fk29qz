// NewebPay (藍新) logistics helpers: 7-11 C2C store map, shipments, label printing, status notify.
// Spec: 物流服務技術串接手冊 NDNSv1.0.0. Uses the same store keys as payment (HashKey / HashIV).
// Request:  POST UID_, EncryptData_ (AES-256-CBC hex of JSON), HashData_, Version_=1.0, RespondType_=JSON
// Response: JSON { Status, Message, EncryptData, HashData, UID, Version }

import { decryptAesRaw, tradeSha } from "./newebpay.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const LGS_TYPE = "C2C"; // 店到店
export const SHIP_TYPE_711 = "1"; // 7-ELEVEN
export const TRADE_TYPE_NO_PAYMENT = "3"; // 超商取貨不付款

export function lgsBase(cfg, env) {
  if (env && env.LGS_API_BASE) return env.LGS_API_BASE; // local testing only
  return cfg.test
    ? "https://ccore.newebpay.com/API/Logistic/"
    : "https://core.newebpay.com/API/Logistic/";
}

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

function fromHex(hex) {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2) throw new Error("bad hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export const unixNow = () => String(Math.floor(Date.now() / 1000));

// Build the POST fields for a logistics request.
export async function lgsFields(cfg, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(cfg.hashKey), "AES-CBC", false, ["encrypt"]);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: enc.encode(cfg.hashIv) },
    key,
    enc.encode(JSON.stringify(data))
  );
  const encrypted = toHex(ct);
  return {
    UID_: cfg.merchantId,
    EncryptData_: encrypted,
    HashData_: await tradeSha(cfg, encrypted),
    Version_: "1.0",
    RespondType_: "JSON",
  };
}

// Verify HashData and decrypt EncryptData (both with or without the trailing "_").
export async function lgsDecode(cfg, get) {
  const encrypted = String(get("EncryptData") || get("EncryptData_") || "");
  const hash = String(get("HashData") || get("HashData_") || "");
  if (!encrypted) return null;
  if (!hash || (await tradeSha(cfg, encrypted)) !== hash.toUpperCase()) throw new Error("HashData mismatch");
  const text = dec.decode(await decryptAesRaw(cfg.hashKey, cfg.hashIv, fromHex(encrypted)));
  try {
    return JSON.parse(text.replace(/[\x00-\x1f]+$/g, ""));
  } catch {
    return Object.fromEntries(new URLSearchParams(text));
  }
}

// Server-to-server call. Returns { status, message, data, raw }.
export async function lgsCall(cfg, env, api, data) {
  const fields = await lgsFields(cfg, data);
  const res = await fetch(lgsBase(cfg, env) + api, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { status: `HTTP_${res.status}`, message: text.slice(0, 200), data: null, raw: text.slice(0, 500) };
  }
  let decoded = null;
  let decodeError = null;
  try {
    decoded = await lgsDecode(cfg, (k) => body[k]);
  } catch (e) {
    decodeError = String(e.message || e);
  }
  return {
    status: String(body.Status || ""),
    message: String(body.Message || decodeError || ""),
    data: decoded,
    raw: { Status: body.Status, Message: body.Message, decodeError },
  };
}

// 貨態代碼 → short Chinese label (from the manual's appendix).
export const RET_LABELS = {
  "0_1": "訂單未處理",
  "0_2": "寄件代碼已過期，請重新取號",
  "0_3": "取消出貨",
  "1": "訂單處理中",
  "2": "超商已收件",
  "3": "已重選門市，等待重新出貨",
  "4": "已進物流中心",
  "11": "取貨門市關店，請重新選取",
  "5": "已送達取貨門市",
  "6": "買家取貨完成",
  "-1": "商品已退回廠商",
  "-2": "送達原寄件（退貨）門市",
  "-4": "買家未取，退往物流中心",
  "-5": "買家未取，即將退回",
  "14": "請申請宅配退貨",
};
