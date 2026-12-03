// middleware.js
//
// Place this file in the ROOT of your Vercel project.
//
// IMPORTANT:
// This middleware contains your private Rakshak secret.
// Never publish this file to a public repo or expose the secret to the browser.

export const config = {
  matcher: "/:path*",
};

const RAKSHAK_URL = "https://www.rakshakfirewall.com";
const SITE_ID = "c8e773f3-a5df-4263-a586-beecb9351140";
const CHECK_TIMEOUT_MS = 5000;
const STATIC_ASSET_RE =
  /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i;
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

function normalizeIpToken(raw) {
  if (!raw) return "";
  const first = String(raw).split(",")[0]?.trim() || "";
  if (!first) return "";
  if (first.startsWith("[")) {
    const closeIdx = first.indexOf("]");
    if (closeIdx > 1) return first.slice(1, closeIdx).trim();
  }
  const colonCount = (first.match(/:/g) || []).length;
  if (colonCount === 1 && /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(first)) {
    return first.slice(0, first.indexOf(":"));
  }
  return first;
}

function isCloudflarePeer(ip) {
  const clean = normalizeIpToken(ip);
  if (!clean) return false;
  const p = clean.split(".");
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
  const lower = clean.toLowerCase();
  return CF_V6_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function hasTrustedCloudflareEdge(req) {
  if (!req.headers.get("cf-ray")) return false;
  const peerIp = normalizeIpToken(
    req.headers.get("x-real-ip") ||
      req.headers.get("x-vercel-forwarded-for") ||
      req.headers.get("x-forwarded-for"),
  );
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
  const cfIp = normalizeIpToken(req.headers.get("cf-connecting-ip"));
  if (hasTrustedCloudflareEdge(req) && cfIp) {
    return cfIp;
  }
  const vercelFwd = normalizeIpToken(req.headers.get("x-vercel-forwarded-for"));
  if (vercelFwd) return vercelFwd;
  const fwd = normalizeIpToken(req.headers.get("x-forwarded-for"));
  if (fwd) return fwd;
  const realIp = normalizeIpToken(req.headers.get("x-real-ip"));
  if (realIp) return realIp;
  return !req.headers.get("cf-ray") ? cfIp : "";
}

function createTimeoutSignal(ms) {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(ms)
    : undefined;
}

export default async function middleware(req, ctx) {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return;
  }

  const pathname = url.pathname || "/";
  const reqMethod = (req.method || "GET").toUpperCase();
  const hasQuery = Boolean(url.search && url.search.length > 1);
  const isPassiveManifest =
    /\.webmanifest$/i.test(pathname) &&
    !hasQuery &&
    (reqMethod === "GET" || reqMethod === "HEAD") &&
    !pathname.includes("..") &&
    !/%2e/i.test(pathname);
  const isSafeStaticAsset =
    pathname.startsWith("/_next/static") ||
    pathname.startsWith("/_next/image") ||
    isPassiveManifest ||
    (pathname.startsWith("/assets/") &&
      !pathname.includes("..") &&
      !/%2e/i.test(pathname) &&
      STATIC_ASSET_RE.test(pathname)) ||
    STATIC_ASSET_RE.test(pathname);
  if (isSafeStaticAsset) {
    return;
  }

  const INGEST_SECRET = "67f67720094c443e97d349afcdd5c09f271db203e4c54a0fb7d0dfd41a0bc98c";
  if (!INGEST_SECRET) return;

  const visitorIp = extractVisitorIp(req);
  if (!visitorIp) return;

  const hasCfEdge = hasTrustedCloudflareEdge(req);
  const visitorCountry =
    (hasCfEdge ? req.headers.get("cf-ipcountry") : "") ||
    req.headers.get("x-vercel-ip-country") ||
    "";
  const visitorCityRaw =
    (hasCfEdge ? req.headers.get("cf-ipcity") : "") ||
    req.headers.get("x-vercel-ip-city") ||
    "";
  const visitorCityHeader = visitorCityRaw ? encodeURIComponent(visitorCityRaw) : "";
  const requestPath = (pathname + (url.search || "")).slice(0, 2000);

  let check = { blocked: false, message: "" };
  try {
    const checkInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-ingest-secret": INGEST_SECRET,
      },
      body: JSON.stringify({
        site_id: SITE_ID,
        ip: visitorIp,
        country: visitorCountry,
        path: requestPath,
        method: req.method || "GET",
      }),
      cache: "no-store",
    };
    const checkSignal = createTimeoutSignal(CHECK_TIMEOUT_MS);
    if (checkSignal) checkInit.signal = checkSignal;

    const response = await fetch(`${RAKSHAK_URL}/api/check-ip`, checkInit);
    if (response.ok) {
      check = await response.json();
    }
  } catch {
    // Fail open if Rakshak times out or is unreachable, and still forward visit telemetry.
    check = { blocked: false, message: "" };
  }

  if (check && check.blocked === true) {
    const customMessage = check.message ? escapeHtml(String(check.message).slice(0, 300)) : "";
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Access Restricted</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: #0a0a0a; color: #fafafa; display: grid; place-items: center; min-height: 100vh; padding: 1.5rem; }
    main { max-width: 30rem; width: 100%; border: 1px solid #262626; background: #121212; border-radius: 0.75rem; padding: 2.25rem; text-align: center; box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55); }
    h1 { font-size: 1.35rem; margin: 0.5rem 0; color: #fafafa; }
    p { color: #a1a1aa; font-size: 0.9rem; line-height: 1.6; }
    .msg { margin-top: 1rem; padding: 0.85rem 1rem; border-radius: 0.5rem; border: 1px solid #262626; background: #1a1a1a; color: #fafafa; font-size: 0.9rem; font-weight: 600; word-break: break-word; }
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

  const hasWaitUntil = Boolean(ctx && typeof ctx.waitUntil === "function");
  const ingestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-ingest-secret": INGEST_SECRET,
      "x-visitor-ip": visitorIp,
      "x-visitor-country": visitorCountry,
      "x-visitor-city": visitorCityHeader,
    },
    body: JSON.stringify({
      site_id: SITE_ID,
      url: requestPath,
      method: req.method || "GET",
      user_agent: (req.headers.get("user-agent") || "").slice(0, 500),
    }),
  };
  if (!hasWaitUntil) {
    const ingestSignal = createTimeoutSignal(2500);
    if (ingestSignal) ingestInit.signal = ingestSignal;
  }

  const ingestPromise = fetch(`${RAKSHAK_URL}/api/ingest`, ingestInit).catch(() => {});
  if (hasWaitUntil) {
    ctx.waitUntil(ingestPromise);
    let timer;
    await Promise.race([
      ingestPromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 1000);
      }),
    ]);
    if (timer) clearTimeout(timer);
  } else {
    await ingestPromise;
  }

  return;
}
