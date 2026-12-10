import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
const TOKEN = "(?:xlm|aqua|eth|btc|shx|usdc|eurc|ustry|etesia-tf)";
const GET_PATH = new RegExp(`^(tokens|market-caps|tokens/${TOKEN}/(?:last-close|sharpe))$`);
const POST_PATH = /^(correlations|basket\/analytics|builder\/(?:targets|simulation)|quotes|testnet\/liquidity)$/;

const REPORT_PATH = /^vault\/backtests\/([a-f0-9]{20})\/files\/(pdf|xlsx)$/;
// D5-05 indexed vault metrics; their query string (kind, limit) is forwarded.
const VAULT_PATH = /^vaults\/flagship\/(summary|history|allocations|performance|events|positions\/[GC][A-Z2-7]{55})$/;
// T3-Q30 failed-withdraw reports (doc/t3-sessions/handoff-12/design.md, section 2):
// POST a report, GET one by its id. The service's refusals reach the page in the
// Builder's words; its own text never does.
const WITHDRAW_REPORT = /^vaults\/flagship\/withdraw-reports(\/[1-9]\d{0,11})?$/;
const REPORT_REFUSALS: Record<string, string> = {
  "not-a-holder": "This account holds no shares of the vault.",
  "above-claim": "The amount is above the value of this account's shares.",
  "defindex": "A DeFindex position is paid from the vault's USDC buffer, not on request.",
  "invalid": "The report was not accepted as sent.",
  "vault-not-ready": "The keeper is not serving the vault right now. Retry later.",
  "unavailable": "The keeper cannot be reached right now. Retry later.",
};

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const endpoint = path.join("/");
  const report = request.method === "GET" ? REPORT_PATH.exec(endpoint) : null;
  const vault = request.method === "GET" && VAULT_PATH.test(endpoint);
  const withdrawReport = WITHDRAW_REPORT.exec(endpoint);
  const reporting = !!withdrawReport && (request.method === "GET") === !!withdrawReport[1];
  if (!report && !vault && !reporting && !(request.method === "GET" ? GET_PATH : POST_PATH).test(endpoint)) {
    return NextResponse.json({ error: "Unknown quant endpoint" }, { status: 404 });
  }
  // A98 testnet liquidity top-up: its own bearer key, and the client's first
  // forwarded hop for the quant service's per-client limits.
  const liquidity = endpoint === "testnet/liquidity";
  const configured = process.env.ETESIA_API_URL?.trim();
  const key = liquidity ? process.env.ETESIA_LIQUIDITY_API_KEY : process.env.ETESIA_API_KEY;
  if (!configured || !key) {
    return NextResponse.json({ error: liquidity ? "Testnet liquidity is not configured" : "Quant API is not configured" }, { status: 503 });
  }
  const client = liquidity ? request.headers.get("x-forwarded-for")?.split(",")[0].trim() : undefined;
  let body: string | undefined;
  if (request.method === "POST") {
    try {
      body = JSON.stringify(await request.json());
      if (body.length > 4096) return NextResponse.json({ error: "Request too large" }, { status: 413 });
    } catch {
      return NextResponse.json({ error: "Invalid JSON request" }, { status: 400 });
    }
  }
  try {
    const base = new URL(configured.includes("://") ? configured : `https://${configured}`);
    const response = await fetch(new URL(`/v1/${endpoint}${vault ? request.nextUrl.search : ""}`, base), {
      method: request.method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(client ? { "X-Etesia-Client": client } : {}) },
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(35000),
    });
    if (!response.ok && reporting) {
      const detail = await response.json().then((b) => b?.detail, () => null);
      const retry = /^\d{1,5}$/.test(response.headers.get("Retry-After") ?? "") ? response.headers.get("Retry-After") : null;
      const error = response.status === 429 ? `Too many withdraw reports right now. Retry in ${retry ?? 60} seconds.`
        : typeof detail === "string" && Object.hasOwn(REPORT_REFUSALS, detail) ? REPORT_REFUSALS[detail] : (response.status === 404 ? "The keeper has no such withdraw report." : "Quant service is temporarily unavailable");
      return NextResponse.json({ error }, { status: response.status === 401 ? 502 : response.status, headers: retry ? { "Retry-After": retry } : undefined });
    }
    if (!response.ok) {
      const error = liquidity && (response.status === 409 || response.status === 429) ? "Testnet liquidity is busy; retry"
        : response.status === 422 ? "The quant API does not accept this selection or amount. Check that the expanded Builder API is deployed."
        : response.status === 401 ? "Quant API authentication failed"
        : response.status === 404 ? "Quant data is unavailable"
        : "Quant service is temporarily unavailable";
      return NextResponse.json({ error }, { status: response.status === 401 ? 502 : response.status });
    }
    if (report) {
      return new NextResponse(response.body, { headers: {
        "Content-Type": report[2] === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="etesia-tf-${report[1]}.${report[2]}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      } });
    }
    return NextResponse.json(await response.json(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const timeout = error instanceof Error && error.name === "TimeoutError";
    return NextResponse.json({ error: timeout ? "Quant request timed out" : "Could not reach the quant API" }, { status: timeout ? 504 : 502 });
  }
}

export const GET = proxy;
export const POST = proxy;
