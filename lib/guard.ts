import { NextResponse } from "next/server";

// The Builder's routes that spend a server-side key (the Soroswap API key, the
// quant service's key for withdraw reports) serve the Builder's own pages and
// limit each client (hardening S30; read 15, M2 and M4).
//
// Same origin: a browser sends Origin on every POST and on a cross-origin GET.
// Its host is compared with the host the request was made to, after lower-casing,
// dropping a trailing dot and the scheme's default port, and splitting a
// comma-separated list; X-Forwarded-Host is read before Host.
//
// The client is X-Real-IP. The Builder is served by Vercel with a Cloudflare proxy in
// front (observed: `server: cloudflare` beside `x-vercel-id`; doc/t3-sessions/handoff-24.md,
// 4d, in the workspace). Vercel documents x-real-ip as identical to X-Forwarded-For, which
// it overwrites and which carries no external address behind a proxy (vercel.com/docs/headers/request-headers),
// so a client cannot choose its key, but the key is most likely the proxy's address: the
// per-client bound may group unrelated clients, and one client may arrive under several
// keys (a known limit). X-Forwarded-For is not read. Without X-Real-IP every caller
// shares one bucket ("shared"), which is then the whole site's limit. The limit is held
// per server instance.

function hosts(value: string | null, protocol: string): string[] {
  const port = protocol === "https:" ? ":443" : protocol === "http:" ? ":80" : null;
  return (value ?? "").split(",").map((entry) => {
    let host = entry.trim().toLowerCase().replace(/\.$/, "").replace(/\.:/, ":");
    if (port && host.endsWith(port)) host = host.slice(0, -port.length);
    return host;
  }).filter(Boolean);
}

export function sameOrigin(headers: Headers): boolean {
  let origin: URL;
  try { origin = new URL(headers.get("origin") ?? ""); } catch { return false; }
  const from = hosts(origin.host, origin.protocol)[0];
  return !!from && [...hosts(headers.get("x-forwarded-host"), origin.protocol), ...hosts(headers.get("host"), origin.protocol)].includes(from);
}

export const clientOf = (headers: Headers) => headers.get("x-real-ip")?.trim() || "shared";

// A request from another site says so: an Origin that is not the Builder's, or a
// Sec-Fetch-Site of cross-site. A browser sends no Origin on a same-origin GET
// (Fetch standard, "append a request `Origin` header"), so a read without one passes.
export const crossSite = (headers: Headers) => headers.get("sec-fetch-site") === "cross-site" || (headers.has("origin") && !sameOrigin(headers));

// A fixed window per client. The windows are kept in the order they started, so the
// ended ones are dropped from the front, one step each: a request costs the same however
// many clients were seen. Past `max` clients with an open window, a new client shares
// one bucket ("overflow"), so the memory is bounded whatever key a request carries.
export const OVERFLOW = "overflow";
export function limiter(limit: number, windowMs: number, max = 10000) {
  const seen = new Map<string, { start: number; count: number }>();
  const check = (client: string, now = Date.now()): number | null => {
    for (const [key, entry] of seen) {
      if (now - entry.start < windowMs) break;
      seen.delete(key);
    }
    const key = seen.has(client) || seen.size < max ? client : OVERFLOW;
    const entry = seen.get(key);
    if (!entry) { seen.set(key, { start: now, count: 1 }); return null; }
    if (++entry.count <= limit) return null;
    return Math.ceil((entry.start + windowMs - now) / 1000);
  };
  return Object.assign(check, { size: () => seen.size });
}

// The refusal a route returns, or null: 403 off the Builder's own pages, 429 with Retry-After over the client's limit.
// A call (POST) must carry the Builder's Origin; a read (GET) is refused only when it says it comes from another site.
export function refuse(headers: Headers, limit: ReturnType<typeof limiter>, words: { origin: string; limited: string }, read = false): NextResponse | null {
  if (read ? crossSite(headers) : !sameOrigin(headers)) return NextResponse.json({ error: words.origin }, { status: 403 });
  const wait = limit(clientOf(headers));
  if (wait == null) return null;
  return NextResponse.json({ error: words.limited.replace("{seconds}", String(wait)), retryAfter: wait }, { status: 429, headers: { "Retry-After": String(wait) } });
}
