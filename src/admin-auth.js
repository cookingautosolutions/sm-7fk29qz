// Admin pages are protected by Cloudflare Access on shop.cooking-group.com (/admin*, /api/admin*).
// Access adds a signed token (Cf-Access-Jwt-Assertion) to each request; we verify it here too,
// so the admin API stays closed even on addresses Access does not cover (e.g. workers.dev).
// Settings (Worker variables): ACCESS_TEAM_DOMAIN (e.g. xxx.cloudflareaccess.com), ACCESS_AUD,
// optional ADMIN_EMAILS (comma separated). ACCESS_CERTS_URL is for local testing only.

let certCache = { team: "", at: 0, keys: [] };

function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function accessKeys(team, override) {
  if (certCache.team === team && Date.now() - certCache.at < 10 * 60e3) return certCache.keys;
  const res = await fetch(override || `https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`certs ${res.status}`);
  const body = await res.json();
  certCache = { team, at: Date.now(), keys: body.keys || [] };
  return certCache.keys;
}

export async function requireAdmin(request, env) {
  const team = String(env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
  const aud = String(env.ACCESS_AUD || "");
  if (!team || !aud) return { ok: false, status: 503, error: "admin_not_configured" };
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return { ok: false, status: 401, error: "unauthorized" };
  try {
    const [h, p, sig] = token.split(".");
    const header = b64urlJson(h);
    const payload = b64urlJson(p);
    const jwk = (await accessKeys(team, env.ACCESS_CERTS_URL)).find((k) => k.kid === header.kid);
    if (!jwk || header.alg !== "RS256") throw new Error("unknown key");
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlToBytes(sig),
      new TextEncoder().encode(`${h}.${p}`)
    );
    if (!valid) throw new Error("bad signature");
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) throw new Error("wrong audience");
    if (payload.iss !== `https://${team}`) throw new Error("wrong issuer");
    const now = Date.now() / 1000;
    if (!payload.exp || payload.exp < now) throw new Error("expired");
    const allow = String(env.ADMIN_EMAILS || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
    if (allow.length && !allow.includes(String(payload.email || "").toLowerCase())) throw new Error("email not allowed");
    return { ok: true, email: payload.email };
  } catch (e) {
    console.error("admin auth failed", String(e.message || e));
    return { ok: false, status: 403, error: "forbidden" };
  }
}
