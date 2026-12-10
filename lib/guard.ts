import { NextResponse } from "next/server";

// The Builder's routes that spend a server-side key (the Soroswap API key, the
// quant service's key for withdraw reports) serve the Builder's own pages and
// limit each client (hardening S30; read 15, M2 and M4).
//
// Same origin: a browser sends Origin on every POST and on a cross-origin GET.
// Its host is compared with the host the request was made to, after lower-casing,
// dropping a trailing dot and the scheme's default port, and splitting a
// comma-separated list: Railway's edge sends X-Forwarded-Host "for identifying the
// original host header" (docs.railway.com, Public Networking, "Specs and limits").
//
// The client: Railway's edge sends X-Real-IP "for identifying client's remote IP"
// (same page). The docs do not say whether a client-sent X-Real-IP is replaced, nor
// how X-Forwarded-For is built, so X-Forwarded-For is not read. Without X-Real-IP
// every caller shares one bucket ("shared"), which is then the whole site's limit.
// The limit is held per server instance.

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

export function limiter(limit: number, windowMs: number) {
  const seen = new Map<string, { start: number; count: number }>();
  return (client: string, now = Date.now()): number | null => {
    if (seen.size > 10000) for (const [key, entry] of seen) if (now - entry.start >= windowMs) seen.delete(key);
    const entry = seen.get(client);
    if (!entry || now - entry.start >= windowMs) { seen.set(client, { start: now, count: 1 }); return null; }
    if (++entry.count <= limit) return null;
    return Math.ceil((entry.start + windowMs - now) / 1000);
  };
}

// The refusal a route returns, or null: 403 off the Builder's own pages, 429 with Retry-After over the client's limit.
export function refuse(headers: Headers, limit: ReturnType<typeof limiter>, words: { origin: string; limited: string }): NextResponse | null {
  if (!sameOrigin(headers)) return NextResponse.json({ error: words.origin }, { status: 403 });
  const wait = limit(clientOf(headers));
  if (wait == null) return null;
  return NextResponse.json({ error: words.limited.replace("{seconds}", String(wait)), retryAfter: wait }, { status: 429, headers: { "Retry-After": String(wait) } });
}
