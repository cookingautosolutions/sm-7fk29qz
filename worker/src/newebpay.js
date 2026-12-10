// NewebPay (藍新金流) MPG helpers: AES-256-CBC TradeInfo + SHA-256 TradeSha.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function newebpayConfig(env) {
  const test = env.NEWEBPAY_ENV !== "production";
  const cfg = test
    ? {
        test: true,
        gateway: "https://ccore.newebpay.com/MPG/mpg_gateway",
        merchantId: env.NEWEBPAY_TEST_MERCHANT_ID,
        hashKey: env.NEWEBPAY_TEST_HASH_KEY,
        hashIv: env.NEWEBPAY_TEST_HASH_IV,
      }
    : {
        test: false,
        gateway: "https://core.newebpay.com/MPG/mpg_gateway",
        merchantId: env.NEWEBPAY_MERCHANT_ID,
        hashKey: env.NEWEBPAY_HASH_KEY,
        hashIv: env.NEWEBPAY_HASH_IV,
      };
  cfg.ready =
    Boolean(cfg.merchantId) && cfg.hashKey?.length === 32 && cfg.hashIv?.length === 16;
  return cfg;
}

const toHex = (buf) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

function fromHex(hex) {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2) throw new Error("bad hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

async function aesKey(cfg, usage) {
  return crypto.subtle.importKey("raw", enc.encode(cfg.hashKey), "AES-CBC", false, [usage]);
}

export async function encryptTradeInfo(cfg, params) {
  const plain = new URLSearchParams(params).toString();
  const key = await aesKey(cfg, "encrypt");
  const ct = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: enc.encode(cfg.hashIv) },
    key,
    enc.encode(plain)
  );
  return toHex(ct);
}

export async function tradeSha(cfg, tradeInfoHex) {
  const s = `HashKey=${cfg.hashKey}&${tradeInfoHex}&HashIV=${cfg.hashIv}`;
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(s))).toUpperCase();
}

export async function decryptTradeInfo(cfg, tradeInfoHex) {
  const key = await aesKey(cfg, "decrypt");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: enc.encode(cfg.hashIv) },
    key,
    fromHex(tradeInfoHex)
  );
  return dec.decode(pt).replace(/[\x00-\x1f]+$/g, "");
}

// Verify and decode a NewebPay POST (NotifyURL / ReturnURL).
export async function readNewebpayPost(cfg, form) {
  const tradeInfo = String(form.get("TradeInfo") || "");
  const sha = String(form.get("TradeSha") || "");
  if (!tradeInfo || !sha) throw new Error("missing fields");
  const expected = await tradeSha(cfg, tradeInfo);
  if (expected !== sha.toUpperCase()) throw new Error("TradeSha mismatch");
  const text = await decryptTradeInfo(cfg, tradeInfo);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = Object.fromEntries(new URLSearchParams(text));
  }
  const result = typeof data.Result === "string" ? JSON.parse(data.Result) : data.Result || data;
  return { status: data.Status, message: data.Message, result };
}
