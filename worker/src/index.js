// repressurizer Worker entry.
// Static pages in ./public are served by the ASSETS binding.
// /api/* is handled here (checkout backend will be added later).
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      // Reports only whether settings exist, never their values.
      return Response.json({
        ok: true,
        newebpayTestKey: Boolean(env.NEWEBPAY_TEST_HASH_KEY),
        newebpayTestIv: Boolean(env.NEWEBPAY_TEST_HASH_IV),
      });
    }

    if (url.pathname.startsWith("/api/")) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    return env.ASSETS.fetch(request);
  },
};
