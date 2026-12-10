// Shop rules. Change prices or influencer codes here, then open a PR.

export const PRODUCT = {
  name: "網球回壓罐 rePressurizer",
  price: 2950, // NT$, list price
};

// Influencer link (?ref=CODE): 10% off, rounded down. 2950 -> 2655.
export const INFLUENCER_DISCOUNT = 0.9;
// Fixed commission per paid order from an influencer link (NT$).
export const COMMISSION_PER_ORDER = 200;
// Commission is confirmed this many days after the order is paid
// (7-day 鑑賞期 + shipping time). Returned orders get no commission.
export const COMMISSION_CONFIRM_DAYS = 21;

// Influencer codes. Key = code used in the link (?ref=CODE), letters/digits only.
// testOnly codes work only while NEWEBPAY_ENV is "test".
export const INFLUENCERS = {
  TEST: { name: "測試網紅", testOnly: true },
};

export function influencerFor(code, env) {
  if (!code) return null;
  const key = String(code).trim().toUpperCase();
  const inf = INFLUENCERS[key];
  if (!inf) return null;
  if (inf.testOnly && env.NEWEBPAY_ENV !== "test") return null;
  return { code: key, name: inf.name };
}

export function priceFor(influencer) {
  return influencer ? Math.floor(PRODUCT.price * INFLUENCER_DISCOUNT) : PRODUCT.price;
}
