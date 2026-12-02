// Rakshak Firewall Edge Middleware (auto-installed)
// Set RAKSHAK_INGEST_SECRET in Vercel Project Environment Variables.

export const config = {
  matcher: "/:path*",
};

const RAKSHAK_URL = "https://www.rakshakfirewall.com";
const SITE_ID = "c7032601-2ff6-4fff-a0d9-43f893303085";
const REQUEST_TIMEOUT_MS = 4000;
const STATIC_ASSET_RE =
  /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|txt)$/i;
const CF_IPV4_CIDRS = [
  [0xadf53000, 20],
  [0x6715f400, 22],
  [0x6716c800, 22],
  [0x671f0400, 22],
  [0x8d654000, 18],
  [0x6ca2c000, 18],
  [0xbe5df000, 20],
  [0xbc726000, 20],
  [0xc5eaf000, 22],
  [0xc6298000, 17],
  [0xa29e0000, 15],
  [0x68100000, 13],
  [0x68180000, 14],
  [0xac400000, 13],
  [0x83004800, 22],
];
const CF_V6_PREFIXES = ["2400:cb00:", "2606:4700:", "2803:f800:", "2405:b500:", "2405:8100:", "2a06:98c0:", "2c0f:f248:"];

function isCloudflarePeer(ip) {
  if (!ip) return false;
  const p = ip.split(".");
  if (p.length === 4) {
    let n = 0;
    for (let i = 0; i < 4; i++) {
      const v = Number(p[i]);
      if (!Number.isInteger(v) || v < 0 || v > 255) return false;
      n = ((n << 8) | v) >>> 0;
    }
    for (let j = 0; j < CF_IPV4_CIDRS.length; j++) {
      const [net, bits] = CF_IPV4_CIDRS[j];
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      if ((n & mask) === (net & mask)) return true;
    }
    return false;
  }
  const lower = ip.toLowerCase();
  return CF_V6_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function hasTrustedCloudflareEdge(req) {
  if (!req.headers.get("cf-ray")) return false;
  const fwdFirst = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "";
  const peerIp =
    req.headers.get("x-real-ip")?.trim() ||
    req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
    fwdFirst;
  if (req.headers.get("x-vercel-id") || peerIp) {
    return isCloudflarePeer(peerIp);
  }
  return true;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function extractVisitorIp(req) {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (hasTrustedCloudflareEdge(req) && cfIp) {
    return cfIp;
  }
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || cfIp || "";
}

function createTimeoutSignal(ms) {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(ms)
    : undefined;
}

export default async function middleware(req, ctx) {
  const url = new URL(req.url);
  if (
    url.pathname.startsWith("/_next/static") ||
    url.pathname.startsWith("/_next/image") ||
    url.pathname.startsWith("/assets/") ||
    STATIC_ASSET_RE.test(url.pathname)
  ) {
    return new Response(null, { headers: { "x-middleware-next": "1" } });
  }

  const secret = (
    typeof process !== "undefined" && process.env
      ? process.env.RAKSHAK_INGEST_SECRET || ""
      : ""
  ).trim();
  if (!secret) return new Response(null, { headers: { "x-middleware-next": "1" } });

  const visitorIp = extractVisitorIp(req);
  if (!visitorIp) return new Response(null, { headers: { "x-middleware-next": "1" } });

  const hasCfEdge = hasTrustedCloudflareEdge(req);
  const visitorCountry =
    (hasCfEdge ? req.headers.get("cf-ipcountry") : "") ||
    req.headers.get("x-vercel-ip-country") ||
    "";
  const visitorCity =
    (hasCfEdge ? req.headers.get("cf-ipcity") : "") ||
    req.headers.get("x-vercel-ip-city") ||
    "";

  let verdict = { blocked: false, message: "" };
  try {
    const checkInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-ingest-secret": secret,
      },
      body: JSON.stringify({
        site_id: SITE_ID,
        ip: visitorIp,
        country: visitorCountry,
        path: url.pathname + url.search,
        method: req.method,
      }),
      cache: "no-store",
    };
    const checkSignal = createTimeoutSignal(REQUEST_TIMEOUT_MS);
    if (checkSignal) checkInit.signal = checkSignal;
    const res = await fetch(`${RAKSHAK_URL}/api/public/check-ip`, checkInit);
    if (res.ok) {
      verdict = await res.json();
    }
  } catch {
    // Fail open if check-ip times out or is unreachable, and still forward telemetry/heartbeat to /api/ingest.
    verdict = { blocked: false, message: "" };
  }

  if (verdict?.blocked === true) {
    const customMessage = verdict.message ? escapeHtml(String(verdict.message).slice(0, 300)) : "";
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Access Restricted</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #09090b; color: #fafafa; display: grid; place-items: center; min-height: 100vh; padding: 1.5rem; }
    main { max-width: 28rem; width: 100%; border: 1px solid #27272a; background: #18181b; border-radius: 0.75rem; padding: 2rem; text-align: center; }
    h1 { font-size: 1.25rem; margin: 0.5rem 0; }
    p { color: #a1a1aa; font-size: 0.9rem; line-height: 1.5; }
    .msg { margin-top: 1rem; padding: 0.75rem; border-radius: 0.5rem; background: #27272a; color: #e4e4e7; font-size: 0.85rem; }
    .brand { margin-top: 1.5rem; font-size: 0.75rem; color: #71717a; }
  </style>
</head>
<body>
  <main>
    <h1>Access Restricted</h1>
    <p>Your request has been blocked by the website security system.</p>
    ${customMessage ? `<div class="msg">${customMessage}</div>` : ""}
    <div class="brand">HTTP 403 &middot; Protected by Rakshak Firewall</div>
  </main>
</body>
</html>`;
    return new Response(html, {
      status: 403,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    });
  }

  const ingestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-ingest-secret": secret,
      "x-visitor-ip": visitorIp,
      "x-visitor-country": visitorCountry,
      "x-visitor-city": visitorCity,
    },
    body: JSON.stringify({
      site_id: SITE_ID,
      url: url.pathname + url.search,
      method: req.method,
      user_agent: req.headers.get("user-agent") || "",
    }),
  };
  const ingestSignal = createTimeoutSignal(REQUEST_TIMEOUT_MS);
  if (ingestSignal) ingestInit.signal = ingestSignal;
  const ingestPromise = fetch(`${RAKSHAK_URL}/api/ingest`, ingestInit).catch(() => {});

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(ingestPromise);
  } else {
    await ingestPromise;
  }
  return new Response(null, { headers: { "x-middleware-next": "1" } });
}
