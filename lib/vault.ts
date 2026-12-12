// Vault client: trustlines, contract reads, the bounded deposit / withdraw /
// redeem flows of the flagship vault, and testnet swaps quoted and built by the
// Soroswap Aggregator API (through the Builder's /api/soroswap route).
//
// doc-checked: @stellar/stellar-sdk 17.4.0 type defs (rpc.Server
//   simulateTransaction / prepareTransaction / sendTransaction /
//   pollTransaction, Horizon.Server loadAccount / submitTransaction,
//   Operation.changeTrust, nativeToScVal / scValToNative, humanizeEvents,
//   NotFoundError / TransactionFailedError, getTransaction
//   diagnosticEventsXdr checked on a failed testnet tx) and the
//   stellar-dev dapp skill (simulate, prepare, sign, send, poll). Vault ABI
//   from etesia-vault/contracts/vault/src/lib.rs (deposit_bounded,
//   withdraw_bounded, redeem_bounded, preview_*, balance, convert_to_assets,
//   max_withdraw, liquid_assets, state) and error codes from types.rs.
//   Router ABI and CombinedRouterError codes from soroswap-docs
//   amm/technical-reference/contracts/soroswap-router and error-codes:
//   swap_exact_tokens_for_tokens(amount_in: i128, amount_out_min: i128,
//   path: Vec<Address>, to: Address, deadline: u64) -> Vec<i128>. Soroswap
//   API flow from soroswap-docs api/quickstart, api-reference/quote/quote and
//   build, api/stellar-gotchas and api/errors: /quote, then /quote/build with
//   the quote unchanged and from = the signer; the built XDR is already
//   simulated (never re-prepared) and valid 180 s; 428 CREATE_TRUSTLINE; 429
//   with Retry-After. A testnet build decoded on 2026-11-11 invokes the
//   manifest router's swap_exact_tokens_for_tokens with source-account auth.
//   Aggregator v3 ABI and errors from soroswap-docs aggregator/technical-reference/
//   contracts/aggregator-v3: swap_exact_in(user: Address, token_in: Address,
//   amount_in: i128, token_out: Address, min_out: i128, routes: Vec<Route>,
//   partner: Option<Partner>) -> i128, Route { amount_in, hops: Vec<Hop> },
//   Hop = Soroswap | Aqua | Sushi | Curve | Phoenix | Comet; errors 1 Paused,
//   2 InvalidAmount, 5 BadRoute, 7 InsufficientOutput. A mainnet build decoded
//   from the API invokes the aggregator's swap_exact_in with one
//   source-account authorization entry covering that call and, below it, the
//   transfer of amount_in of token_in from the user to the aggregator.
//
// Flow per vault action: preview_* simulation sets the bound, prepareTransaction
// simulates the call itself and assembles footprint/auth/fees, the wallet
// signs (signTx checks the wallet network first), then sendTransaction and
// pollTransaction. A swap is quoted and built by the API, checked against its
// quote, then signed, sent and polled the same way (submitted through our own
// RPC, not the API's /send, so the pending-hash rules below apply unchanged).
// Only a SUCCESS status from getTransaction becomes a receipt.
// Once signed, any failure to submit or confirm reports the hash as an
// unknown outcome, because the transaction may still be included.

import {
  Account, Address, Asset, BASE_FEE, Contract, Horizon, Keypair, NotFoundError, Operation,
  Networks, TransactionBuilder, humanizeEvents, nativeToScVal, rpc, scValToNative, xdr,
  Transaction,
} from "@stellar/stellar-sdk";
import type { VaultNetworkConfig } from "@/lib/network";
import { signMessage, signTx } from "@/components/stellar/walletKit";
import { quantRequest } from "@/lib/quant";

export const SHARE_DECIMALS = 12; // types.rs SHARE_MULTIPLIER: twelve share decimals
export const BOUND_BPS = BigInt(50); // 0.5% slippage bound against the preview
export const DEADLINE_SECONDS = 300;
// At least one second apart, so polling outlasts the transaction's time bound
// and a NOT_FOUND result means it can no longer be included.
export const POLL_ATTEMPTS = DEADLINE_SECONDS + 30;
// Time bound of an API-built Soroban swap (soroswap-docs api/stellar-gotchas).
export const API_TX_SECONDS = 180;
// 429 answers waited out (Retry-After) before a Soroswap call gives up.
export const SOROSWAP_RETRIES = 3;
// Clock difference allowed between the API's build and this browser.
export const API_TX_SLACK = 30;
// Highest fee accepted on an API-built swap, in stroops: the 1 XLM per
// transaction the run keeps back for fees (lib/execution.ts FEE_ALLOWANCE).
export const MAX_SWAP_FEE = BigInt(10000000);

// Vault Error enum (etesia-vault contracts/vault/src/types.rs, codes 1 to 22 at
// vault master 0fef88b; what raises each: revision-specification.md 5.2, 9.1, 9.2).
export const VAULT_ERRORS: Record<number, string> = {
  1: "The vault rejected the request as invalid.",
  2: "The amount is too large for the vault's arithmetic.",
  3: "This account is not authorized for this action.",
  4: "Insufficient vault share balance for this exit.",
  5: "The transaction deadline passed before it was applied. Try again.",
  6: "Deposits are paused on this vault.",
  7: "A price the vault needs is stale or unavailable (the vault's marks, or the Blend pool's oracle while a short is open), so equity cannot be priced. Retry shortly.",
  8: "The vault reports insolvency; flows are blocked.",
  9: "The vault cannot pay this amount now: it is above the USDC that can leave the vault while its debt and health bounds hold. Withdraw at most the maximum shown, or ask the keeper to free USDC and withdraw again.",
  10: "The vault holds a Blend position that it cannot value or that this call does not accept (an in-kind redemption needs every Blend position closed).",
  11: "The vault must catch up on fee accounting before this action.",
  12: "The vault refused a call made from inside another vault call (reentrancy guard).",
  13: "Vault shares cannot be credited to the vault itself.",
  14: "The price moved beyond the 0.5% bound between preview and execution. Preview again and retry.",
  15: "The vault's published target no longer matches (keeper execution).",
  16: "Replay protection rejected this request.",
  17: "The request exceeds a vault limit.",
  18: "A timelock is still running for this action.",
  19: "Borrowing is disabled on this vault.",
  20: "The reward claim was refused: the vault has no reward asset, or the amount claimed did not match what it received.",
  21: "The vault is locked: it can no longer be upgraded, migrated or reconfigured.",
  22: "The vault is between an upgrade and its migration: until the migration is applied it answers only the reads of its lock, schema and upgrade authority, and the admin's upgrade calls. Retry later.",
};

// Soroswap router CombinedRouterError codes (soroswap-docs error-codes).
export const ROUTER_ERRORS: Record<number, string> = {
  502: "The swap amount must not be negative.",
  503: "The swap deadline passed before it was applied. Quote again and retry.",
  507: "The pool price moved beyond the 0.5% minimum between the quote and execution. Quote again and retry.",
  509: "There is no Soroswap pair for this route.",
  510: "The swap amount is too small.",
  511: "The Soroswap pool does not have enough liquidity for this swap.",
  512: "The swap input amount is too small.",
  513: "The swap output would be zero.",
  514: "The swap route is invalid.",
};

// Soroswap Aggregator v3 error codes (soroswap-docs "Aggregator v3", Errors).
export const AGGREGATOR_ERRORS: Record<number, string> = {
  1: "Swaps are paused on the Soroswap aggregator.",
  2: "The swap amount and its minimum must be positive.",
  5: "The aggregator refused the route. Quote again and retry.",
  7: "The price moved beyond the 0.5% minimum between the quote and execution. Quote again and retry.",
};

// The aggregator's Hop variant of each venue a network may quote over.
const HOPS: Record<string, string> = { soroswap: "Soroswap", aqua: "Aqua", sushi: "Sushi", comet: "Comet" };

// A contract's own error, as the host reports it: a panic with an error code,
// or (observed from the Soroswap router on testnet) a returned Err.
const FAILING = "failing with contract error";
const ESCALATED = "escalating Ok(ScErrorType::Contract) frame-exit to Err";

// Decimal string <-> integer units, without floating point.
export function toUnits(amount: string, decimals: number): bigint {
  const match = /^(\d*)(?:\.(\d*))?$/.exec(amount.trim());
  if (!match || !(match[1] || match[2])) throw new Error("Enter a valid amount.");
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw new Error(`At most ${decimals} decimal places.`);
  return BigInt((match[1] || "0") + fraction.padEnd(decimals, "0"));
}
export function fromUnits(units: bigint, decimals: number): string {
  if (units < BigInt(0)) return `-${fromUnits(-units, decimals)}`;
  const digits = units.toString().padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : "");
}

// Bounds: floors for minimums received, ceilings for maximums paid.
export const minBound = (preview: bigint) => (preview * (BigInt(10000) - BOUND_BPS)) / BigInt(10000);
export const maxBound = (preview: bigint) => (preview * (BigInt(10000) + BOUND_BPS) + BigInt(9999)) / BigInt(10000);
export const deadline = (now = Date.now()) => BigInt(Math.floor(now / 1000) + DEADLINE_SECONDS);

const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
const address = (value: string) => Address.fromString(value).toScVal();

export type VaultPosition = {
  ledger: number;
  shares: bigint;
  value: bigint | null;
  maxWithdraw: bigint | null;
  // Why max_withdraw read as 0 (the reason of its revert), or why it is null
  // ("Not available: …", a failed request); null when it was read.
  maxWithdrawReason: string | null;
  liquid: bigint | null;
  paused: boolean | null;
  // Why value, liquid or paused is null ("Not available: …").
  reasons: { value?: string; liquid?: string; paused?: string };
};

// The position with every figure read, for a run that needs them all: a figure
// not read throws its reason, as a failed read did before brief 15c.
export function wholePosition(position: VaultPosition) {
  for (const key of ["value", "maxWithdraw", "liquid", "paused"] as const)
    if (position[key] == null) throw new Error(key === "maxWithdraw" ? position.maxWithdrawReason! : position.reasons[key]);
  return position as VaultPosition & { value: bigint; maxWithdraw: bigint; liquid: bigint; paused: boolean };
}

// D5-05 indexed views of the flagship vault, through the Builder proxy. Each
// carries status (fresh, stale or missing) and as_of; a failed request becomes
// status "error" so its panel says so instead of showing nothing.
export type Indexed = { status: "fresh" | "stale" | "missing" | "error"; as_of?: string | null; age_seconds?: number | null; error?: string; [field: string]: any };
export const INDEXED_LIMIT = 288; // snapshots every 300 s: about 24 h
export const EVENTS_LIMIT = 100; // newest rebalance and yield events
// D9-05 order and fill history (handoff-13, section 3.1): the newest of each, oldest first.
export const ORDERS_LIMIT = 200;
// The deposit, withdraw and in-kind (basket) events behind the vault's USDC PnL; the route's most.
export const FLOWS_LIMIT = 1000;

export function freshness(view?: Indexed): string {
  if (!view) return "Reading the indexer…";
  if (view.status === "error") return `Unavailable · ${view.error}`;
  if (view.status === "missing") return "Missing · the indexer has no data for this view yet";
  const age = view.age_seconds == null ? "" : ` · ${Math.round(view.age_seconds / 60)} min old`;
  return `${view.status === "stale" ? "Stale" : "Fresh"} · indexed as of ${view.as_of}${age}`;
}

// Evenly spaced items, always keeping the first and the last.
export function sample<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]);
}

// Live chain reads of the vault page: each figure carries the ledger it was
// read at, or why it is not available (never a stand-in zero).
export const METRICS_REFRESH_SECONDS = 60;
// Price per share (revision-specification.md 13): convert_to_assets of 10^17
// share units, the USDC value of one whole share with 12 decimals.
export const PPS_SHARES = BigInt("100000000000000000");
export const PPS_DECIMALS = 12;
export type Read<T> = { ok: true; value: T; ledger: number } | { ok: false; reason: string };

const E12 = BigInt("1000000000000"), E7 = BigInt(10000000), ZERO = BigInt(0), ONE = BigInt(1);
const mulDiv = (a: bigint, b: bigint, c: bigint, ceil = false) => ceil ? (a * b + c - ONE) / c : (a * b) / c;
export type PoolReserve = { config: { index: number; c_factor: number; l_factor: number }; data: { b_rate: bigint; d_rate: bigint }; scalar: bigint };
export type PoolPositions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };
export type OraclePrice = { price: bigint; timestamp: bigint } | null;
// Health on the Blend pool's own oracle, as the vault computes it for its exit
// bound and position checks (etesia-vault contracts/vault/src/blend.rs
// priced_health): effective collateral and effective debt in the oracle's
// base. Null where the oracle has no usable price for a reserve the vault
// holds: missing, not positive, dated ahead of now, or older than the smaller
// of max_price_age and one day. A debt of zero means no debt is open.
export function blendHealth(poolAssets: string[], reserves: Record<string, PoolReserve>, positions: PoolPositions,
  prices: Record<string, OraclePrice>, now: bigint, maxPriceAge: bigint): { collateral: bigint; debt: bigint } | null {
  let collateral = ZERO, debt = ZERO;
  const age = maxPriceAge < BigInt(86400) ? maxPriceAge : BigInt(86400);
  for (const asset of poolAssets) {
    const r = reserves[asset];
    const b = BigInt(positions.collateral[r.config.index] ?? 0), d = BigInt(positions.liabilities[r.config.index] ?? 0);
    if (b === ZERO && d === ZERO) continue;
    const p = prices[asset];
    if (!p || p.price <= ZERO || p.timestamp > now || now - p.timestamp > age) return null;
    const effectiveB = mulDiv(mulDiv(b, r.data.b_rate, E12), BigInt(r.config.c_factor), E7);
    const effectiveD = mulDiv(mulDiv(d, r.data.d_rate, E12, true), E7, BigInt(r.config.l_factor), true);
    collateral += mulDiv(effectiveB, p.price, r.scalar);
    debt += mulDiv(effectiveD, p.price, r.scalar, true);
  }
  return { collateral, debt };
}

// The signed report (doc/t3-sessions/handoff-12/design.md, 2.0): the wallet's words when it
// cannot sign, when the user declines, and when its signature does not verify (texts approved by the user).
export const REPORT_WALLET = {
  unsupported: "This wallet cannot sign messages, so the report cannot be sent. Connect a wallet that signs messages to ask the keeper.",
  declined: "The signature was declined in the wallet; nothing was sent to the keeper.",
  mismatch: "The wallet's signature does not match this account and this report, so nothing was sent to the keeper.",
};
// The report's expiry after the latest ledger's close; the service accepts at most 900 s ahead of its own clock.
export const REPORT_EXPIRY_SECONDS = 600;
// The SEP-53 message of design.md 2.0: seven lines joined by \n, no trailing newline. The service
// rebuilds it from the body, its network and the vault's address; the Builder does not send it.
export const reportMessage = (r: { network: "testnet" | "mainnet"; vault: string; owner: string; amount: bigint; expires: number; nonce: string }) =>
  ["Etesia withdraw report", `network: ${r.network}`, `vault: ${r.vault}`, `owner: ${r.owner}`, `amount: ${r.amount}`, `expires: ${r.expires}`, `nonce: ${r.nonce}`].join("\n");

export type WithdrawReport = { status: "available" | "accepted" | "open" | "acting" | "served" | "closed" | "refused"; id?: number;
  amount?: string; serving_up_to?: string; max_withdraw?: string; ledger?: number; detail?: string | null };

// The "audit underway" warning stays with the deposit flow until the vault and
// its pricing contract both read locked (revision-specification.md 7.3: the
// vault's lock does not cover the pricing contract). Wording approved by the user.
export const AUDIT_WARNING = { title: "Audit underway", text: "The external audit of the Etesia vault contracts is not complete yet. Until it is complete and the contracts are locked, Etesia can upgrade them." };
// The depositor notice of D7-27 (etesia-vault docs/depositor-notice.md), linked from the
// vault page, and its sentence on the reserve asset (A162), shown where the vault holds USTRY.
export const DEPOSITOR_NOTICE = { title: "Notice to depositors", url: "https://github.com/Etesia-Research/stellar_vault/blob/master/docs/depositor-notice.md",
  reserve: "The vault holds USTRY. USTRY's issuer can freeze and claw back the vault's USTRY balance." };
export const auditWarningShown = (status?: { vault: { locked: Read<boolean> }; pricing: { locked: Read<boolean> } } | null) =>
  !(status && status.vault.locked.ok && status.vault.locked.value && status.pricing.locked.ok && status.pricing.locked.value);

// Blend request types used by the vault's position event (execution.rs).
const BLEND_REQUEST = ["supply", "withdraw", "supply collateral", "withdraw collateral", "borrow", "repay"];

// Blend interest per asset supplied in the latest snapshot: the change in its
// Blend-supplied balance summed over consecutive snapshot intervals. Every
// vault supply or withdraw emits a position event (execution.rs pool_action),
// so an interval is skipped when it holds one for that asset, when the events
// view does not cover it (older than the events returned, or at or past the
// indexer's next ledger), or when either snapshot lacks the asset.
type Holding = { captured_at: string; ledger: number | null; assets: { asset: string; symbol: string; supply: number }[] | null };
export function supplyAccrual(holdings: Holding[] = [], events?: Indexed, nextLedger?: number | null) {
  const priced = holdings.filter((h) => h.assets && h.ledger != null);
  const list: { ledger: number; kind: string; data: any }[] | undefined = events?.events;
  if (priced.length < 2 || !Array.isArray(list) || nextLedger == null) return [];
  const reach = list.length >= EVENTS_LIMIT ? list[0].ledger : -Infinity;
  return priced.at(-1)!.assets!.filter((a) => a.supply > 0).map(({ asset, symbol }) => {
    let change = 0, counted = 0;
    for (let i = 1; i < priced.length; i++) {
      const [a, b] = [priced[i - 1], priced[i]];
      const start = a.assets!.find((x) => x.asset === asset), end = b.assets!.find((x) => x.asset === asset);
      const moved = list.some((e) => e.kind === "position" && Array.isArray(e.data) && e.data[1] === asset && e.ledger > a.ledger! && e.ledger <= b.ledger!);
      if (!start || !end || moved || a.ledger! < reach || b.ledger! >= nextLedger) continue;
      change += end.supply - start.supply;
      counted++;
    }
    return { symbol, from: priced[0].captured_at, to: priced.at(-1)!.captured_at, change, counted, intervals: priced.length - 1 };
  });
}

// D9-07: the PnL of revision-specification.md 13 over the indexed history window, from
// L0, its first snapshot with a share price and an equity, to L1, its last that the indexed
// events reach (the indexer snapshots after reading events, so its newest snapshot is often
// a ledger past them). Each figure carries its two ledgers, or why it is not available; none
// is a stand-in zero.
// - The share price is the indexer's: convert_to_assets of one whole share, cut to the 7
//   decimals of USDC, where specification 13 reads 10^17 units at 12 decimals.
// - Vault PnL = equity(L1) − equity(L0) − deposits + withdrawals, the `assets` of the
//   vault contract's own deposit and withdraw events after L0 up to L1 (the DeFindex
//   adapter's events, `{amount, from}`, are the same flows seen from the adapter).
// - A figure read from events is given only when the indexer has ingested every ledger
//   after L0 up to L1: its cursor (summary.indexer.next_ledger) is past L1 and no gap it
//   reports overlaps them (brief 15c, 15b-M2).
// - The short leg (S13): within one fill, XLM sold counts as proceeds up to the XLM it
//   borrowed, and XLM bought as buy-back up to the XLM it repaid; transfers with the Blend
//   pool are its legs, not swaps. Interest is the growth of the XLM debt that no borrow or
//   repay explains, and the open short the XLM debt at L1, both at the mark of L1.
export type Figure = { ok: true; value: number; from: number; to: number } | { ok: false; reason: string };
export const PNL_FIGURES = ["perShare", "return", "vault", "proceeds", "buyBack", "interest", "openShort"] as const;
export type Pnl = Record<(typeof PNL_FIGURES)[number], Figure>;
export function vaultPnl(indexed: Record<string, Indexed>, ctx: { vault: string; usdc: string; xlm: string; usdcDecimals: number; xlmDecimals: number; pool: string | null | undefined }): Pnl {
  const na = (reason: string): Figure => ({ ok: false, reason: `Not available: ${reason}` });
  const every = (reason: string) => Object.fromEntries(PNL_FIGURES.map((key) => [key, na(reason)])) as Pnl;
  const unusable = (name: string, view?: Indexed) => !view ? `the ${name} view is not read yet` : view.status === "error" ? `the ${name} view failed (${view.error})`
    : view.status === "missing" ? `the indexer has no ${name} yet` : null;
  const { summary, history, allocations, flows, fills } = indexed;
  const noHistory = unusable("history", history);
  if (noHistory) return every(noHistory);
  const all = (history.points as any[]).filter((p) => p.share_price_usdc != null && p.tvl_usdc != null && p.ledger != null);
  if (all.length < 2) return every("fewer than two indexed snapshots with a share price and an equity");
  const next = summary?.indexer?.next_ledger;
  const reached = next == null ? all : all.filter((p) => p.ledger < next);
  const points = reached.length >= 2 ? reached : all;
  const [p0, p1] = [points[0], points.at(-1)];
  const [L0, L1] = [p0.ledger as number, p1.ledger as number];
  const at = (value: number): Figure => ({ ok: true, value, from: L0, to: L1 });
  const inRange = (e: { ledger: number }) => e.ledger > L0 && e.ledger <= L1;
  // A list capped at its limit reaches back to L0 only if its oldest item is at or before L0.
  const reaches = (list: { ledger: number }[], limit: number) => list.length < limit || list[0].ledger <= L0;
  const units = (value: unknown) => BigInt(String(value));
  const usdcOf = (value: bigint) => Number(value) / 10 ** ctx.usdcDecimals;
  // How far the indexed events reach: every ledger after L0 up to L1, or why not.
  const gap = (summary?.indexer?.gaps as { start_ledger: number; end_ledger: number }[] | undefined)?.find((g) => g.start_ledger <= L1 && g.end_ledger > L0);
  const unreached = unusable("summary", summary) ?? (next == null ? "the indexer has not recorded how far its events reach"
    : next <= L1 ? `the indexed events reach ledger ${next - 1}, before ledger ${L1}`
    : gap ? `the indexer reports a gap in its events from ledger ${gap.start_ledger} to ${gap.end_ledger}` : null);
  const result: Pnl = { perShare: at(p1.share_price_usdc - p0.share_price_usdc), return: at(p1.share_price_usdc / p0.share_price_usdc - 1),
    vault: na(""), proceeds: na(""), buyBack: na(""), interest: na(""), openShort: na("") };

  const noFlows = unusable("deposit and withdraw events", flows) ?? unreached;
  const flowList: any[] = noFlows ? [] : flows!.events.filter((e: any) => e.contract === ctx.vault);
  const basket = flowList.find((e) => e.kind === "basket" && inRange(e));
  result.vault = noFlows ? na(noFlows)
    : !reaches(flows!.events, FLOWS_LIMIT) ? na(`the ${FLOWS_LIMIT} newest deposit and withdraw events do not reach back to ledger ${L0}`)
    : basket ? na(`an in-kind redemption at ledger ${basket.ledger} is in the range, and its basket's value at that ledger is not indexed`)
    : at(p1.tvl_usdc - p0.tvl_usdc - usdcOf(flowList.filter(inRange).reduce((net, e) =>
      e.kind === "deposit" ? net + units(e.data.assets) : e.kind === "withdraw" ? net - units(e.data.assets) : net, ZERO)));

  const shortLines = (figure: Figure) => { result.proceeds = result.buyBack = result.interest = result.openShort = figure; return result; };
  // A vault with no Blend pool (config().pool none) can neither borrow nor short.
  if (ctx.pool === null) return shortLines(at(0));
  const noFills = unusable("fills", fills) ?? unreached;
  if (noFills) return shortLines(na(noFills));
  if (!reaches(fills!.fills, ORDERS_LIMIT)) return shortLines(na(`the ${ORDERS_LIMIT} newest fills do not reach back to ledger ${L0}`));
  if (!ctx.pool) return shortLines(na("the vault's Blend pool is not read yet"));
  let borrowed = ZERO, repaid = ZERO, proceeds = ZERO, buyBack = ZERO;
  for (const fill of (fills!.fills as any[]).filter(inRange)) {
    const leg = (request: string): bigint => fill.legs.filter((l: any) => l.request === request && l.asset === ctx.xlm).reduce((sum: bigint, l: any) => sum + units(l.amount), ZERO);
    const [borrow, repay] = [leg("borrow"), leg("repay")];
    const swaps = fill.transfers.filter((t: any) => t.sender !== ctx.pool && t.receiver !== ctx.pool);
    const moved = (asset: string, to: boolean): bigint => swaps.filter((t: any) => t.asset === asset && (to ? t.receiver : t.sender) === ctx.vault).reduce((sum: bigint, t: any) => sum + units(t.amount), ZERO);
    const [sold, bought, usdcIn, usdcOut] = [moved(ctx.xlm, false), moved(ctx.xlm, true), moved(ctx.usdc, true), moved(ctx.usdc, false)];
    const shorting = sold > ZERO && borrow > ZERO, covering = bought > ZERO && repay > ZERO;
    if ((shorting || covering) && (swaps.some((t: any) => t.asset !== ctx.xlm && t.asset !== ctx.usdc) || (sold > ZERO && bought > ZERO)))
      return shortLines(na(`the ${fill.kind} ${fill.tx_hash} swaps other assets in the same call, so its USDC cannot be split between the short and the long book`));
    if (shorting) proceeds += usdcIn * (sold < borrow ? sold : borrow) / sold;
    if (covering) buyBack += usdcOut * (bought < repay ? bought : repay) / bought;
    borrowed += borrow; repaid += repay;
  }
  result.proceeds = at(usdcOf(proceeds));
  result.buyBack = at(usdcOf(buyBack));
  // The XLM debt at L0 and L1, and the mark of L1, from the holdings snapshots at those ledgers.
  const noHoldings = unusable("allocations", allocations);
  const xlmAt = (ledger: number) => noHoldings ? null : (allocations!.holdings as Holding[]).find((h) => h.ledger === ledger && h.assets)?.assets?.find((a: any) => a.asset === ctx.xlm) as any;
  const [x0, x1] = [xlmAt(L0), xlmAt(L1)];
  if (!x0 || !x1) return Object.assign(result, { interest: na(noHoldings ?? `no holdings snapshot at ledger ${x0 ? L1 : L0}`), openShort: na(noHoldings ?? `no holdings snapshot at ledger ${x0 ? L1 : L0}`) });
  const growth = x1.debt - x0.debt - Number(borrowed) / 10 ** ctx.xlmDecimals + Number(repaid) / 10 ** ctx.xlmDecimals;
  const mark = x1.amount !== 0 && x1.value_usdc != null ? x1.value_usdc / x1.amount : null;
  const valued = (xlm: number) => xlm === 0 ? at(0) : mark == null ? na(`the XLM mark at ledger ${L1} is not in its snapshot`) : at(xlm * mark);
  return Object.assign(result, { interest: valued(growth), openShort: valued(x1.debt) });
}

// lines: balances of the manifest's classic assets the account trusts, by symbol.
export type UsdcLine = { funded: boolean; trustline: boolean; balance: string | null; xlm: string | null; subentries: number; lines: Record<string, string> };

export type Receipt = { action: string; hash: string; ledger: number; returned?: string };
export type Returned = { decimals: number; unit: string };
// A signed envelope: its hash and the end of its time bound (unix seconds).
export type Signed = { hash: string; maxTime: number };
export type OnSigned = (signed: Signed) => void;
const SHARES: Returned = { decimals: SHARE_DECIMALS, unit: "shares" };
// A Soroswap API quote: its expected and minimum output (otherAmountThreshold),
// and the response itself, sent back unchanged to /quote/build.
export type SwapQuote = { amountOut: bigint; minOut: bigint; quote: Record<string, unknown> };

// SDK 17 returns the hash as a Uint8Array.
const txHash = (tx: { hash(): Uint8Array }) => Array.from(tx.hash(), (byte) => byte.toString(16).padStart(2, "0")).join("");
const signedOf = (tx: Transaction): Signed => ({ hash: txHash(tx), maxTime: Number(tx.timeBounds?.maxTime ?? 0) });
// Carries the signed envelope, so a caller never signs again while it could still be included.
const unknownOutcome = (signed: Signed, why: string) =>
  Object.assign(new Error(`Transaction ${signed.hash} ${why}. Its outcome is unknown; check the explorer before retrying.`), { unknown: signed });

// The inclusion fee bid for a vault call: the network's recent p90 Soroban
// inclusion fee, never below BASE_FEE, so a call is not passed over in surge pricing.
export function inclusionFee(stats: { sorobanInclusionFee: { p90: string } }): string {
  const p90 = BigInt(stats.sorobanInclusionFee.p90);
  return String(p90 > BigInt(BASE_FEE) ? p90 : BigInt(BASE_FEE));
}

// A resource, footprint or refundable-fee failure is fixed by simulating
// again, so the transaction is re-prepared (a swap re-quoted and rebuilt) and
// re-signed once.
export function needsResimulation(result: xdr.TransactionResult | undefined): boolean {
  const outcome = result?.result;
  if (outcome?.type === "txSorobanInvalid") return true;
  if (outcome?.type !== "txFailed") return false;
  const op = outcome.results[0];
  return op?.type === "opInner" && op.tr.type === "invokeHostFunction"
    && ["invokeHostFunctionResourceLimitExceeded", "invokeHostFunctionInsufficientRefundableFee"].includes(op.tr.invokeHostFunctionResult.type);
}

// Every network-bound read and flow of one vault deployment. A page builds the
// client of its own network, so it reads, builds and signs only on that network.
export function vaultClient(net: VaultNetworkConfig) {
  const server = new rpc.Server(net.rpcUrl);
  const horizon = new Horizon.Server(net.horizonUrl);
  const vault = new Contract(net.vault);
  const usdcAsset = new Asset(net.usdc.code, net.usdc.issuer);
  const USDC: Returned = { decimals: net.usdc.decimals, unit: "USDC" };

  // The vault's own failure event in a simulation's event log. An inner contract
  // (USDC SAC, oracle, Blend) reuses low error numbers and the vault re-reports
  // its code as "contract call failed", so both the contract and the text must match.
  const failure = (contract: string) => new RegExp(`contract:${contract}, topics:\\[error, Error\\(Contract, #(\\d+)\\)\\], data:(?:\\["${FAILING}"|"${ESCALATED.replace(/[()]/g, "\\$&")}")`);
  const VAULT_FAILURE = failure(net.vault);
  // The swap contract: the network's aggregator, or else the manifest router.
  const aggregator = net.soroswap?.aggregator;
  const SWAP_FAILURE = failure(aggregator ?? net.router);
  const swapError = (code: number) => aggregator
    ? `${AGGREGATOR_ERRORS[code] ?? "The Soroswap aggregator rejected the swap."} (aggregator ${aggregator} error ${code})`
    : `${ROUTER_ERRORS[code] ?? "The Soroswap router rejected the swap."} (router ${net.router} error ${code})`;

  // Turn any simulation, submission or wallet failure into a user message.
  function vaultError(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err ?? "");
    const untrusted = /contract:(\w+), topics:\[error, Error\(Contract, #\d+\)\], data:\["trustline entry is missing/.exec(message)?.[1];
    const symbol = untrusted && assetSymbol(untrusted);
    if (symbol && symbol !== untrusted && symbol !== "USDC") return `Add the ${symbol} trustline before this swap.`;
    if (/trustline entry is missing/i.test(message)) return "Add the USDC trustline before depositing.";
    if (/resulting balance is not within the allowed range|balance is not sufficient/i.test(message))
      return "The USDC transfer would leave a balance out of range: not enough USDC for this deposit, or the trustline limit reached for this withdrawal.";
    const code = Number(VAULT_FAILURE.exec(message)?.[1]);
    if (VAULT_ERRORS[code]) return `${VAULT_ERRORS[code]} (vault error ${code})`;
    const swapCode = Number(SWAP_FAILURE.exec(message)?.[1]);
    if (swapCode) return swapError(swapCode);
    if (/Error\(Auth,/.test(message)) return "Authorization failed in simulation: the vault call must be signed by the connected account.";
    if (/Account not found/i.test(message)) return `This account is not funded on ${net.label} yet. Fund it with XLM first.`;
    return (message.split("\n")[0] || "Unknown error.");
  }

  function buildCall(source: Account, fn: string, args: xdr.ScVal[], contract = vault, fee = BASE_FEE): Transaction {
    return new TransactionBuilder(source, { fee, networkPassphrase: net.passphrase })
      .addOperation(contract.call(fn, ...args))
      .setTimeout(DEADLINE_SECONDS)
      .build();
  }

  // Simulate a read-only vault call. Simulation needs no funded source account.
  async function read(fn: string, args: xdr.ScVal[] = [], contract = vault): Promise<{ value: any; ledger: number }> {
    const source = new Account(Keypair.random().publicKey(), "0");
    const sim = await server.simulateTransaction(buildCall(source, fn, args, contract));
    // A simulation error is the call's revert; a failed request throws before it.
    if (rpc.Api.isSimulationError(sim)) throw Object.assign(new Error(sim.error), { reverted: true });
    return { value: scValToNative(sim.result!.retval), ledger: sim.latestLedger };
  }

  // Shares and their USDC value, read from the contract (not an indexer).
  // The indexed views (readIndexed below) are shown next to this read. Only a
  // failed balance fails the position (brief 15c, 15b-L2). A revert of
  // max_withdraw reads as 0 with its reason (the user's decision, brief 15b M1);
  // a failed request of it, or of the other reads, leaves that figure null with why.
  async function readPosition(owner: string): Promise<VaultPosition> {
    const unread = (err: unknown) => ({ value: null, ledger: 0, reason: `Not available: ${vaultError(err)}` });
    const optional = (fn: string, args: xdr.ScVal[] = []) => read(fn, args).then((r) => ({ ...r, reason: undefined as string | undefined }), unread);
    const [balance, maxWithdraw, liquid, state] = await Promise.all([
      read("balance", [address(owner)]),
      read("max_withdraw", [address(owner)]).then((r) => ({ ...r, reason: null as string | null }),
        (err) => err?.reverted ? { value: 0, ledger: 0, reason: vaultError(err) } : unread(err)),
      optional("liquid_assets"),
      optional("state"),
    ]);
    const shares = BigInt(balance.value);
    const value = shares > ZERO ? await optional("convert_to_assets", [i128(shares)]) : { value: 0, ledger: 0, reason: undefined };
    const units = (read: { value: any }) => read.value == null ? null : BigInt(read.value);
    return {
      ledger: Math.max(balance.ledger, maxWithdraw.ledger, liquid.ledger, state.ledger),
      shares, value: units(value), maxWithdraw: units(maxWithdraw), maxWithdrawReason: maxWithdraw.reason, liquid: units(liquid),
      paused: state.value == null ? null : Boolean(state.value.paused),
      reasons: { value: value.reason, liquid: liquid.reason, paused: state.reason },
    };
  }

  // A read that cannot fail the page: its value and ledger, or why it is not
  // available. A view the deployed code does not have says so.
  async function attempt<T>(load: () => Promise<{ value: T; ledger: number }>, fn: string): Promise<Read<T>> {
    try {
      return { ok: true, ...(await load()) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Only the call's own error (the first line) marks a missing view: a missing
      // instance is Error(Storage, MissingValue), and a nested call's error sits in the event log.
      return { ok: false, reason: /non-existent contract function|Error\(WasmVm, MissingValue\)/.test(message.split("\n")[0])
        ? `Not available: the deployed code has no ${fn}() view` : `Not available: ${vaultError(err)}` };
    }
  }
  function view<T>(contract: Contract, fn: string, args: xdr.ScVal[] = []): Promise<Read<T>> {
    return attempt<T>(() => read(fn, args, contract), fn);
  }

  // The code a contract instance runs, read back from its ledger entry (stellar-docs
  // "Retrieve a contract's code"; SDK 17 getContractInstance's field path): a WASM
  // hash, the built-in Stellar asset contract, or an external reference.
  async function readExecutable(id: string): Promise<Read<{ kind: "wasm" | "stellar-asset" | "external-ref"; hash: string | null }>> {
    return attempt(async () => {
      const response = await server.getLedgerEntries(new Contract(id).getFootprint());
      const instance = (response.entries[0]?.val as any)?.value?.val;
      if (instance?.type !== "scvContractInstance") throw new Error(`no contract instance at ${id} on ${net.label}`);
      const executable = instance.value.executable;
      const kind = executable.type === "contractExecutableWasm" ? "wasm" : executable.type === "contractExecutableStellarAsset" ? "stellar-asset" : "external-ref";
      const hash = kind === "wasm" ? Array.from(executable.wasmHash.value as Uint8Array, (byte) => byte.toString(16).padStart(2, "0")).join("") : null;
      return { value: { kind, hash }, ledger: response.latestLedger };
    }, "instance");
  }

  // The contract status panel: the vault's, the pricing contract's and the
  // adapter's addresses (from the manifest), the code each runs, read back,
  // and their lock, authority and schema views; the adapter's vault() and parent().
  async function readStatus() {
    const [pricing, adapter] = [new Contract(net.pricing), net.adapter ? new Contract(net.adapter) : null];
    const [vaultCode, vaultLocked, vaultAuthority, vaultSchema, pricingCode, pricingLocked, pricingAuthority, pricingSchema, adapterCode, adapterVault, adapterParent] = await Promise.all([
      readExecutable(net.vault), view<boolean>(vault, "locked"), view<string>(vault, "authority"), view<number>(vault, "schema_version"),
      readExecutable(net.pricing), view<boolean>(pricing, "locked"), view<string>(pricing, "authority"), view<number>(pricing, "schema_version"),
      adapter ? readExecutable(net.adapter!) : null, adapter ? view<string>(adapter, "vault") : null, adapter ? view<string>(adapter, "parent") : null,
    ]);
    return {
      vault: { id: net.vault, code: vaultCode, locked: vaultLocked, authority: vaultAuthority, schema: vaultSchema },
      pricing: { id: net.pricing, code: pricingCode, locked: pricingLocked, authority: pricingAuthority, schema: pricingSchema },
      // Before bind() the adapter answers parent() with NotInitialized (401).
      adapter: adapter ? { id: net.adapter!, code: adapterCode!, vault: adapterVault!,
        parent: !adapterParent!.ok && /#401\b/.test(adapterParent!.reason) ? { ok: false as const, reason: "Not bound to a DeFindex vault yet" } : adapterParent! } : null,
    };
  }

  // The close time of a ledger, the clock the vault judges a price's age by
  // (e.ledger().timestamp()), not the browser's (stellar-docs
  // /data/apis/rpc/api-reference/methods/getLedgers: ledgers[].ledgerCloseTime, unix seconds).
  async function closeTime(ledger: number): Promise<bigint> {
    const { ledgers } = await server.getLedgers({ startLedger: ledger, pagination: { limit: 1 } });
    const found = ledgers.find((l) => l.sequence === ledger);
    if (!found) throw new Error(`the close time of ledger ${ledger} is not in the RPC's history`);
    return BigInt(found.ledgerCloseTime);
  }

  // The live vault metrics (D7-24), each read from the chain with its ledger:
  // NAV (total_assets), the price per share, the share supply, the holdings,
  // the USDC collateral, the USDC lent on Blend, the debt, the short (the debt of the XLM asset, valued
  // at the pricing contract's mark) and the health factor on the pool's oracle.
  // It never throws: an unexpected failure leaves every figure not available with its reason.
  async function readMetrics() {
    try {
      return await metrics();
    } catch (err) {
      const failed = { ok: false as const, reason: `Not available: ${vaultError(err)}` };
      return { nav: failed, pps: failed, supply: failed, holdings: failed, collateral: failed, lent: failed, debts: failed, short: failed, health: failed, pool: undefined };
    }
  }
  async function metrics() {
    const [nav, pps, supply, holdings, config] = await Promise.all([
      view<bigint>(vault, "total_assets"), view<bigint>(vault, "convert_to_assets", [i128(PPS_SHARES)]), view<bigint>(vault, "total_supply"),
      view<{ asset: string; spot: bigint; supply: bigint; collateral: bigint; debt: bigint }[]>(vault, "holdings"), view<any>(vault, "config"),
    ]);
    const kindOf = (asset: string) => config.ok ? config.value.assets.find((a: any) => a.address === asset)?.kind?.[0] : undefined;
    type Held = { asset: string; spot: bigint; supply: bigint; collateral: bigint; debt: bigint }[];
    function pick<T>(f: (list: Held) => T): Read<T> {
      return !holdings.ok ? holdings : !config.ok ? config : { ok: true, value: f(holdings.value), ledger: holdings.ledger };
    }
    const collateral = pick((list) => list.find((h) => kindOf(h.asset) === "Settlement")?.collateral ?? ZERO);
    const lent = pick((list) => list.find((h) => kindOf(h.asset) === "Settlement")?.supply ?? ZERO);
    const debts = pick((list) => list.filter((h) => h.debt > ZERO).map((h) => ({ asset: h.asset, amount: h.debt })));
    const xlm = config.ok ? config.value.assets.find((a: any) => a.kind?.[0] === "Xlm") : undefined;
    type Short = { amount: bigint; value: bigint | null; markLedger: number | null; valueReason: string | null };
    let short: Read<Short> = pick((list) => ({ amount: list.find((h) => h.asset === xlm?.address)?.debt ?? ZERO, value: null, markLedger: null, valueReason: null }));
    if (short.ok && short.value.amount > ZERO && xlm) {
      const mark = await view<{ price: bigint; timestamp: bigint }>(new Contract(net.pricing), "mark", [address(xlm.address)]);
      let valueReason: string | null = null;
      const maxAge = BigInt((config as { value: any }).value.max_price_age);
      if (!mark.ok) valueReason = mark.reason;
      else {
        // The vault refuses a mark that is not positive, dated ahead of the ledger, or older than max_price_age (pricing.rs price()).
        const now = await closeTime(mark.ledger).catch((err) => err instanceof Error ? err.message : String(err));
        if (typeof now === "string") valueReason = `Not available: ${now}`;
        else if (mark.value.price <= ZERO || mark.value.timestamp > now || now - mark.value.timestamp > maxAge)
          valueReason = `Not available: the pricing contract's mark at ledger ${mark.ledger} is one the vault refuses (not positive, dated ahead of the ledger, or older than max_price_age ${maxAge} s)`;
      }
      // pricing.rs value(): amount x price / (10^decimals x 10^5), USDC units, rounded up as the vault values debt.
      short = { ...short, value: { ...short.value, valueReason, ...(!valueReason && mark.ok
        ? { value: mulDiv(short.value.amount, mark.value.price, BigInt(10) ** BigInt(xlm.decimals) * BigInt(100000), true), markLedger: mark.ledger } : {}) } };
    }
    // The vault's Blend pool: null when it has none, undefined when config() was not read.
    return { nav, pps, supply, holdings, collateral, lent, debts, short, health: await readHealth(config), pool: config.ok ? (config.value.pool as string | null) ?? null : undefined };
  }

  // The pool's reads behind blendHealth: positions, reserves, the oracle the pool names, and its prices.
  // The prices' age is judged at the close time of the ledger of the latest price read; the
  // figure spans the ledgers of its separate reads, from firstLedger to ledger.
  async function readHealth(config: Read<any>): Promise<Read<{ collateral: bigint; debt: bigint; floorBps: number; firstLedger: number } | "no-debt">> {
    if (!config.ok) return config;
    const pool = config.value.pool ? new Contract(config.value.pool) : null;
    if (!pool) return { ok: true, value: "no-debt", ledger: config.ledger };
    const positions = await view<any>(pool, "get_positions", [address(net.vault)]);
    if (!positions.ok) return positions;
    if (Object.keys(positions.value.liabilities ?? {}).length === 0) return { ok: true, value: "no-debt", ledger: positions.ledger };
    const assets: string[] = config.value.pool_assets;
    const [poolConfig, ...reserves] = await Promise.all([view<any>(pool, "get_config"), ...assets.map((a) => view<PoolReserve>(pool, "get_reserve", [address(a)]))]);
    if (!poolConfig.ok) return poolConfig;
    const failed = reserves.find((r) => !r.ok);
    if (failed) return failed as Read<never>;
    const oracle = new Contract(poolConfig.value.oracle);
    const prices = await Promise.all(assets.map((a) => view<OraclePrice>(oracle, "lastprice", [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), address(a)])])));
    const failedPrice = prices.find((p) => !p.ok);
    if (failedPrice) return failedPrice as Read<never>;
    const ledgers = [positions, poolConfig, ...reserves, ...prices].map((r) => (r as { ledger: number }).ledger);
    const priceLedger = Math.max(...prices.map((p) => (p as { ledger: number }).ledger));
    let now: bigint;
    try { now = await closeTime(priceLedger); } catch (err) { return { ok: false, reason: `Not available: ${err instanceof Error ? err.message : String(err)}` }; }
    const health = blendHealth(assets, Object.fromEntries(assets.map((a, i) => [a, (reserves[i] as { value: PoolReserve }).value])),
      positions.value, Object.fromEntries(assets.map((a, i) => [a, (prices[i] as { value: OraclePrice }).value])), now, BigInt(config.value.max_price_age));
    if (!health) return { ok: false, reason: `Not available: the Blend pool's oracle has no usable price for a position the vault holds at the close of ledger ${priceLedger}` };
    if (health.debt === ZERO) return { ok: false, reason: "Not available: the pool lists a debt on no reserve the vault prices" };
    return { ok: true, value: { ...health, floorBps: Number(config.value.min_health_bps), firstLedger: Math.min(...ledgers) }, ledger: Math.max(...ledgers) };
  }

  // The contract status panel, which never throws (see readMetrics).
  async function readStatusSafe() {
    try {
      return await readStatus();
    } catch (err) {
      const failed = { ok: false as const, reason: `Not available: ${vaultError(err)}` };
      return { vault: { id: net.vault, code: failed, locked: failed, authority: failed, schema: failed },
        pricing: { id: net.pricing, code: failed, locked: failed, authority: failed, schema: failed },
        adapter: net.adapter ? { id: net.adapter, code: failed, vault: failed, parent: failed } : null };
    }
  }

  // T3-Q30: a withdraw above max_withdraw is reported to the keeper, which checks the owner's
  // claim and max_withdraw on chain and frees USDC as A121 allows; the user then retries
  // (doc/t3-sessions/handoff-12/design.md, section 2). The answer: `available` (nothing to
  // free), or `accepted` with the request's id, which the page polls until it is `served`.
  // The owner's wallet signs the report under SEP-53 (design.md 2.0); the signature is
  // checked here against the owner's key before anything is sent, and never left out.
  async function reportWithdraw(owner: string, amount: bigint): Promise<WithdrawReport> {
    const network = net.passphrase === Networks.TESTNET ? "testnet" : net.passphrase === Networks.PUBLIC ? "mainnet" : null;
    if (!network) throw new Error(`Withdraw reports are signed on testnet or mainnet only, not on ${net.label}.`);
    const expires = Number((await server.getLatestLedger()).closeTime) + REPORT_EXPIRY_SECONDS;
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const message = reportMessage({ network, vault: net.vault, owner, amount, expires, nonce });
    let signature: string;
    try {
      signature = await signMessage(message);
    } catch (err: any) {
      const text = String(err?.message ?? err ?? "");
      // Only the wallet's refusal of signMessage itself: a refusal of getNetwork comes from the
      // network check (assertNetwork), whose own sentence is passed on (brief 15c, 15b-L4).
      if (err?.code === -3 || /does not support the "signMessage"/i.test(text)) throw new Error(REPORT_WALLET.unsupported);
      if (/reject|declin|denied|cancel/i.test(text)) throw new Error(REPORT_WALLET.declined);
      throw new Error(text || REPORT_WALLET.declined);
    }
    // Ed25519 verification refuses a signature that is not 64 bytes. The service takes only
    // padded standard base64 (design.md 2.0), so the verified bytes are sent re-encoded so.
    let bytes: Uint8Array | null = null;
    try {
      bytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
      if (!Keypair.fromPublicKey(owner).verifyMessage(message, bytes)) bytes = null;
    } catch { bytes = null; }
    if (!bytes) throw new Error(REPORT_WALLET.mismatch);
    return quantRequest(`${net.indexer}/withdraw-reports`, { owner, amount: amount.toString(), expires, nonce, signature: btoa(String.fromCharCode(...bytes)) });
  }
  async function readWithdrawReport(id: number): Promise<WithdrawReport> {
    return quantRequest(`${net.indexer}/withdraw-reports/${id}`);
  }

  async function readIndexed(owner?: string | null): Promise<Record<string, Indexed>> {
    const base = net.indexer;
    const paths: Record<string, string> = {
      summary: `${base}/summary`, history: `${base}/history?limit=${INDEXED_LIMIT}`,
      allocations: `${base}/allocations?limit=${INDEXED_LIMIT}`, performance: `${base}/performance`, events: `${base}/events?limit=${EVENTS_LIMIT}`,
      orders: `${base}/orders?limit=${ORDERS_LIMIT}`, fills: `${base}/fills?limit=${ORDERS_LIMIT}`,
      flows: `${base}/events?kind=deposit&kind=withdraw&kind=basket&limit=${FLOWS_LIMIT}`,
      ...(owner ? { position: `${base}/positions/${owner}` } : {}),
    };
    const settled = await Promise.allSettled(Object.values(paths).map((path) => quantRequest(path)));
    return Object.fromEntries(Object.keys(paths).map((key, i) => {
      const result = settled[i];
      if (result.status === "rejected") return [key, { status: "error", error: result.reason instanceof Error ? result.reason.message : String(result.reason) }];
      // Another contract's figures never sit beside this vault's id: a view indexed for
      // another contract, or naming none, is unavailable, and the panel says why.
      const contract = result.value?.contract;
      return [key, contract === net.vault ? result.value
        : { status: "error", error: contract ? `indexed for contract ${contract}, not this vault ${net.vault}` : `the indexer did not name the contract it indexed` }];
    }));
  }

  const assetSymbol = (contract: string) =>
    Object.values(net.assets).find((asset) => asset.address === contract)?.symbol ?? contract;

  // An order's weights in words: a negative XLM weight is a short (D9-05).
  const weightsLabel = (assets: string[], weights: (number | string)[]) =>
    assets.map((asset, i) => `${assetSymbol(asset)} ${Number(weights[i]) / 100}%`).join(" · ");
  // A fill in words: what the vault swapped (its transfers with anyone but its Blend pool, summed by
  // asset), its Blend legs, and its equity before and after with the change between them.
  const fillLabel = (f: { equity_before: number | string; equity_after: number | string; legs: { request: string; asset: string; amount: number | string }[];
    transfers: { asset: string; sender: string; receiver: string; amount: number | string }[] }, pool?: string | null) => {
    const amount = (asset: string, units: bigint) => `${fromUnits(units, Object.values(net.assets).find((a) => a.address === asset)?.decimals ?? 7)} ${assetSymbol(asset)}`;
    // Until the pool is read, the transfers of a fill with Blend legs cannot be told from its swaps.
    const swaps = pool === undefined && f.legs.length ? [] : f.transfers.filter((t) => t.sender !== pool && t.receiver !== pool);
    const moved = (out: boolean) => {
      const sums = new Map<string, bigint>();
      for (const t of swaps) if ((out ? t.sender : t.receiver) === net.vault) sums.set(t.asset, (sums.get(t.asset) ?? ZERO) + BigInt(String(t.amount)));
      return [...sums].map(([asset, units]) => amount(asset, units)).join(" + ");
    };
    const [before, after] = [BigInt(String(f.equity_before)), BigInt(String(f.equity_after))];
    return [...(swaps.length ? [`swapped ${moved(true)} for ${moved(false)}`] : []), ...f.legs.map((l) => `Blend ${l.request} ${amount(l.asset, BigInt(String(l.amount)))}`),
      `vault equity ${fromUnits(before, net.usdc.decimals)} → ${fromUnits(after, net.usdc.decimals)} USDC (${after < before ? "" : "+"}${fromUnits(after - before, net.usdc.decimals)})`].join(" · ");
  };

  // The most the target lets the vault lend on Blend, as execution.rs yield_limit: yield_bps of the
  // residual, the Reserve and Settlement weights less the USDC's 250 bps floor.
  const targetLabel = (t: { assets: string[]; weights_bps: number[]; yield_bps: number }) => {
    const kind = (asset: string) => Object.values(net.assets).find((a) => a.address === asset)?.kind;
    const residual = t.assets.reduce((r, asset, i) => kind(asset) === "Reserve" || kind(asset) === "Settlement" ? r + Number(t.weights_bps[i]) : r, -250);
    return `${weightsLabel(t.assets, t.weights_bps)} · Blend lending at most ${residual * t.yield_bps / 1e6}% of equity`;
  };

  // One readable line per rebalance or Blend-yield event; plan and target rows
  // reuse the decoded USDC equity and weights of the history and allocations views.
  function eventDetail(event: { kind: string; tx_hash: string; data: any }, history?: Indexed, allocations?: Indexed): string {
    const equity = history?.plan_equity?.find((p: any) => p.tx_hash === event.tx_hash && p.kind === event.kind);
    if (equity) return `nonce ${equity.nonce} · equity ${equity.before_usdc} → ${equity.after_usdc} USDC`;
    const target = event.kind === "target" && allocations?.targets?.find((t: any) => t.tx_hash === event.tx_hash);
    if (target) return `epoch ${target.epoch} · ${targetLabel(target)}`;
    if (event.kind === "position" && Array.isArray(event.data)) {
      const [kind, asset, amount] = event.data;
      const decimals = Object.values(net.assets).find((a) => a.address === asset)?.decimals;
      const value = decimals == null ? String(amount) : fromUnits(BigInt(amount), decimals);
      return `Blend ${BLEND_REQUEST[kind] ?? `request ${kind}`} ${value} ${assetSymbol(asset)}`;
    }
    return JSON.stringify(event.data);
  }

  async function readUsdcLine(owner: string): Promise<UsdcLine> {
    let account;
    try {
      account = await horizon.loadAccount(owner);
    } catch (err: any) {
      if (err instanceof NotFoundError) return { funded: false, trustline: false, balance: null, xlm: null, subentries: 0, lines: {} };
      throw err;
    }
    const line = account.balances.find((b: any) => b.asset_code === net.usdc.code && b.asset_issuer === net.usdc.issuer);
    const xlm = account.balances.find((b: any) => b.asset_type === "native");
    const lines: Record<string, string> = {};
    for (const asset of Object.values(net.assets)) {
      const held = account.balances.find((b: any) => `${b.asset_code}:${b.asset_issuer}` === asset.classic);
      if (held) lines[asset.symbol] = held.balance;
    }
    return { funded: true, trustline: Boolean(line), balance: line ? line.balance : null, xlm: xlm ? xlm.balance : null,
      subentries: Number(account.subentry_count ?? 0), lines };
  }

  // A classic manifest asset's trustline (USDC by default; tRESERVE before a reserve swap).
  async function addUsdcTrustline(owner: string, symbol = "USDC", onSigned?: OnSigned): Promise<Receipt> {
    const [code, issuer] = (net.assets[symbol]?.classic ?? "").split(":");
    if (!issuer) throw new Error(`${symbol} is not a classic asset of this deployment.`);
    const account = await horizon.loadAccount(owner);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: net.passphrase })
      .addOperation(Operation.changeTrust({ asset: symbol === "USDC" ? usdcAsset : new Asset(code, issuer) }))
      .setTimeout(DEADLINE_SECONDS)
      .build();
    const signed = TransactionBuilder.fromXDR(await signTx(tx.toXDR(), net.passphrase), net.passphrase) as Transaction;
    const envelope = signedOf(signed);
    const hash = envelope.hash;
    onSigned?.(envelope);
    try {
      const result = await horizon.submitTransaction(signed);
      return { action: `Add ${symbol} trustline`, hash: result.hash, ledger: result.ledger };
    } catch (err: any) {
      // SDK 17: TransactionFailedError / BadResponseError carry {status, data}.
      const codes = err?.response?.data?.extras?.result_codes;
      if (codes?.operations?.includes("op_low_reserve"))
        throw new Error(`Fund the account with more ${net.label} XLM: the trustline raises its minimum balance by 0.5 XLM.`);
      if (codes) throw new Error(`Trustline transaction ${hash} was rejected (${[codes.transaction, ...(codes.operations ?? [])].join(", ")}).`);
      throw unknownOutcome(envelope, `could not be confirmed (${vaultError(err)})`);
    }
  }

  // The vault's (or another contract's) own error code from an included transaction's diagnostic events.
  function onchainVaultCode(events: xdr.DiagnosticEvent[] = [], contract = net.vault): number | undefined {
    const failure = humanizeEvents(events).find((e) => e.contractId === contract && e.topics[0] === "error"
      && ((Array.isArray(e.data) && e.data[0] === FAILING) || e.data === ESCALATED));
    return failure?.topics[1]?.code;
  }

  // onSigned receives each signed envelope before it is submitted. args builds
  // the call's arguments for each attempt, so a re-simulated retry carries a
  // fresh deadline; its minimum stays the bound shown before signing.
  async function invoke(owner: string, action: string, contract: Contract, fn: string, args: () => xdr.ScVal[], returns: Returned, onSigned?: OnSigned, retried = false): Promise<Receipt> {
    const fee = inclusionFee(await server.getFeeStats());
    const prepared = await server.prepareTransaction(buildCall(await server.getAccount(owner), fn, args(), contract, fee));
    return submit(prepared, action, returns, DEADLINE_SECONDS, onSigned,
      retried ? null : () => invoke(owner, action, contract, fn, args, returns, onSigned, true));
  }

  // Sign, send and poll a built transaction. retry (once) builds it again after
  // a resource or footprint failure; window is its time bound in seconds.
  async function submit(tx: Transaction, action: string, returns: Returned, window: number, onSigned?: OnSigned, retry?: (() => Promise<Receipt>) | null): Promise<Receipt> {
    const signed = TransactionBuilder.fromXDR(await signTx(tx.toXDR(), net.passphrase), net.passphrase) as Transaction;
    const envelope = signedOf(signed);
    const hash = envelope.hash;
    onSigned?.(envelope);
    let sent;
    try {
      sent = await server.sendTransaction(signed);
    } catch (err) {
      throw unknownOutcome(envelope, `could not be confirmed as submitted (${vaultError(err)})`);
    }
    if (sent.status === "ERROR") {
      if (retry && needsResimulation(sent.errorResult)) return retry();
      const type = sent.errorResult?.result.type ?? "unknown";
      if (type === "txTooLate") throw new Error(`The signature took longer than the transaction's ${window}-second window, so it was not submitted. Preview again and retry.`);
      throw new Error(`Transaction rejected before inclusion (${type}).`);
    }
    if (sent.status === "TRY_AGAIN_LATER") throw new Error("The network did not queue the transaction. Try again.");
    let final;
    try {
      final = await server.pollTransaction(hash, { attempts: POLL_ATTEMPTS });
    } catch (err) {
      throw unknownOutcome(envelope, `was submitted but its status could not be read (${vaultError(err)})`);
    }
    if (final.status === rpc.Api.GetTransactionStatus.SUCCESS)
      return { action, hash, ledger: final.ledger, returned: returnedText(final.returnValue, returns) };
    if (final.status === rpc.Api.GetTransactionStatus.FAILED) {
      if (retry && needsResimulation(final.resultXdr)) return retry();
      const code = onchainVaultCode(final.diagnosticEventsXdr);
      if (code && VAULT_ERRORS[code]) throw new Error(`${VAULT_ERRORS[code]} (vault error ${code}) Transaction ${hash} failed onchain; only the fee was charged.`);
      const swapCode = onchainVaultCode(final.diagnosticEventsXdr, aggregator ?? net.router);
      if (swapCode) throw new Error(`${swapError(swapCode)} Transaction ${hash} failed onchain; only the fee was charged.`);
      throw new Error(`Transaction ${hash} failed onchain (${final.resultXdr.result.type}).`);
    }
    throw unknownOutcome(envelope, `was not found within ${POLL_ATTEMPTS} seconds, past its time bound`);
  }

  // A contract's returned amount: an i128, or the last of a router's Vec<i128>.
  function returnedText(value: xdr.ScVal | undefined, returns: Returned): string | undefined {
    if (!value) return undefined;
    const native = scValToNative(value);
    return `${fromUnits(BigInt(Array.isArray(native) ? native.at(-1) : native), returns.decimals)} ${returns.unit}`;
  }

  // The status of a signed envelope whose outcome was unknown. NOT_FOUND within
  // its time bound stays pending: it could still be included. Past the time
  // bound it can no longer be included; it counts as expired when the RPC
  // history reaches back to before it was signed, and otherwise its outcome is
  // outside the retained history (it may have been included earlier).
  async function checkTransaction(signed: Signed, action: string, returns: Returned):
    Promise<{ status: "SUCCESS"; receipt: Receipt } | { status: "FAILED" | "EXPIRED" | "OUTSIDE_HISTORY" | "PENDING" }> {
    const tx = await server.getTransaction(signed.hash);
    if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS)
      return { status: "SUCCESS", receipt: { action, hash: signed.hash, ledger: tx.ledger, returned: returnedText(tx.returnValue, returns) } };
    if (tx.status === rpc.Api.GetTransactionStatus.FAILED) return { status: "FAILED" };
    if (!(signed.maxTime > 0 && tx.latestLedgerCloseTime > signed.maxTime)) return { status: "PENDING" };
    return { status: tx.oldestLedgerCloseTime < signed.maxTime - DEADLINE_SECONDS ? "EXPIRED" : "OUTSIDE_HISTORY" };
  }

  const assetOf = (contract: string) => Object.values(net.assets).find((asset) => asset.address === contract);
  const swapReturns = (path: string[]): Returned => ({ decimals: assetOf(path.at(-1)!)?.decimals ?? 7, unit: assetSymbol(path.at(-1)!) });

  // A call to the Builder's Soroswap route, which holds the API key. A 429 is
  // waited out for its Retry-After seconds, at most SOROSWAP_RETRIES times.
  async function soroswap(step: "quote" | "build", body: object, attempt = 0): Promise<any> {
    const response = await fetch(`/api/soroswap/${step}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const wait = Number(response.headers.get("Retry-After") ?? data.retryAfter) || 1;
    if (response.status === 429 && attempt < SOROSWAP_RETRIES) {
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      return soroswap(step, body, attempt + 1);
    }
    if (response.status === 428) {
      // The trustline legs add the manifest's assets before their swaps; a
      // trustline asked for here is reported, never signed from the API's XDR.
      const { assetCode, assetIssuer } = data.actionData ?? {};
      const asset = Object.values(net.assets).find((a) => a.classic === `${assetCode}:${assetIssuer}`);
      throw new Error(`Add the ${asset?.symbol ?? `${assetCode}:${assetIssuer}`} trustline before this swap (Soroswap API 428 ${data.action ?? "CREATE_TRUSTLINE"}).`);
    }
    if (response.status === 429) throw new Error(`The Soroswap API rate limit was reached. Try again in ${wait} seconds.`);
    const detail = [data.message ?? data.error, data.detail].flat().filter(Boolean).join(" · ");
    // Only "No path found" means the pair has no route; any other failure is the API's or ours.
    throw Object.assign(new Error(`Soroswap API ${response.status}${detail ? `: ${detail}` : ""}`), { noPath: response.status === 400 && /No path found/i.test(detail) });
  }

  // API quote of an exact input from path[0] to its last asset (nothing
  // signed). The minimum is the API's otherAmountThreshold at the network's
  // slippage. noPath marks an API answer that the pair has no route.
  async function quoteSwap(amountIn: bigint, path: string[]): Promise<SwapQuote> {
    const [assetIn, assetOut] = [path[0], path.at(-1)!];
    try {
      const quote = await soroswap("quote", { network: net.soroswap.network, assetIn, assetOut, amount: String(amountIn) });
      const [amountOut, minOut] = [String(quote.amountOut), String(quote.otherAmountThreshold)];
      if (quote.assetIn !== assetIn || quote.assetOut !== assetOut || quote.amountIn !== String(amountIn) || quote.tradeType !== "EXACT_IN"
        || !/^\d+$/.test(amountOut) || !/^[1-9]\d*$/.test(minOut) || BigInt(minOut) > BigInt(amountOut))
        throw new Error("the quote does not match the requested swap or its output would be zero");
      // The minimum is within the network's slippage of the expected output, checked here as the server route checks it (S27).
      if (BigInt(minOut) < BigInt(amountOut) * BigInt(10000 - net.soroswap.slippageBps) / BigInt(10000))
        throw new Error(`the quote's minimum is below its expected output less the ${net.soroswap.slippageBps / 100}% slippage`);
      return { amountOut: BigInt(amountOut), minOut: BigInt(minOut), quote };
    } catch (err) {
      throw Object.assign(new Error(`No Soroswap ${net.soroswap.network} quote for ${assetSymbol(assetIn)} → ${assetSymbol(assetOut)}: ${vaultError(err)}`), { noPath: (err as { noPath?: boolean }).noPath === true });
    }
  }

  // The built transaction must be the quoted swap and nothing else, never a
  // fee-bump envelope around it: the owner's single swap_exact_tokens_for_tokens on the manifest router, with
  // its five arguments: the quote's amount in, its minimum out, its two assets,
  // and to = owner. Its time bound ends within API_TX_SECONDS (plus clock
  // slack), so the pending and expiry rules hold, and its fee is at most MAX_SWAP_FEE.
  function checkBuilt(tx: Transaction, owner: string, quoted: SwapQuote, path: string[]) {
    if (aggregator) {
      if (!(tx instanceof Transaction) || !isAggregatorSwap(tx, owner, quoted, path, aggregator))
        throw new Error("The Soroswap API built a transaction that is not the quoted swap on the network's aggregator. Nothing was signed.");
      return;
    }
    const op = tx.operations[0];
    const call = tx.operations.length === 1 && op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract" ? op.func.invokeContract : null;
    const [amountIn, minOut, route, to] = call ? call.args.map((arg) => scValToNative(arg)) : [];
    const now = Math.floor(Date.now() / 1000), maxTime = Number(tx.timeBounds?.maxTime ?? 0);
    if (!(tx instanceof Transaction) || tx.source !== owner || !call || Address.fromScAddress(call.contractAddress).toString() !== net.router || String(call.functionName) !== "swap_exact_tokens_for_tokens"
      || call.args.length !== 5 || amountIn !== BigInt(quoted.quote.amountIn as string) || minOut !== quoted.minOut || !Array.isArray(route) || route[0] !== path[0] || route.at(-1) !== path.at(-1) || to !== owner
      || !(maxTime > now && maxTime <= now + API_TX_SECONDS + API_TX_SLACK) || BigInt(tx.fee) > MAX_SWAP_FEE)
      throw new Error("The Soroswap API built a transaction that is not the quoted swap on the manifest router. Nothing was signed.");
  }

  // On an aggregator network the built transaction must be the owner's single
  // swap_exact_in on the aggregator, with its seven arguments: user = owner,
  // the quote's two assets, its amount in and its minimum out, non-empty
  // routes whose every hop is on a venue of the network's protocols, and a
  // partner. Its only authorization is one source-account entry whose root is
  // that same call and whose one sub-invocation, itself without any, is the
  // transfer of amount_in of token_in from the owner to the aggregator: the
  // envelope signature authorizes every source-account entry, and the routes
  // name pool contracts that the API chooses. Same time bound and fee cap as
  // the router's swap. Anything malformed is a refusal, never a TypeError.
  function isAggregatorSwap(tx: Transaction, owner: string, quoted: SwapQuote, path: string[], aggregator: string): boolean {
    const invokes = (node: xdr.SorobanAuthorizedInvocation | undefined, contract: string, fn: string, args: xdr.ScVal[]) => {
      const call = node?.function.type === "sorobanAuthorizedFunctionTypeContractFn" ? node.function.contractFn : null;
      return !!call && Address.fromScAddress(call.contractAddress).toString() === contract && String(call.functionName) === fn
        && call.args.length === args.length && call.args.every((arg, i) => arg.equals(args[i]));
    };
    const venues = net.soroswap.protocols.map((protocol) => HOPS[protocol]).filter(Boolean);
    try {
      const op = tx.operations[0];
      const call = tx.operations.length === 1 && op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract" ? op.func.invokeContract : null;
      if (tx.source !== owner || !call || Address.fromScAddress(call.contractAddress).toString() !== aggregator || String(call.functionName) !== "swap_exact_in" || call.args.length !== 7) return false;
      const [user, tokenIn, amountIn, tokenOut, minOut, routes, partner] = call.args.map((arg) => scValToNative(arg));
      // The routes carry exactly the amount the quote routes after the aggregator's fee, and no partner fee is
      // taken (S28; observed: the API passes its key's partner with 0 bps, handoff-14/build-shape.json).
      const routed = Array.isArray(routes) ? routes.reduce((sum: bigint, route: any) => sum + BigInt(route?.amount_in ?? -1), BigInt(0)) : BigInt(-1);
      const raw = (quoted.quote.rawTrade as { amountIn?: unknown } | undefined)?.amountIn;
      if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw) || routed !== BigInt(raw) || routed > BigInt(amountIn) || !(partner === null || partner?.bps === 0)) return false;
      const auth = op.type === "invokeHostFunction" ? op.auth ?? [] : [];
      const root = auth[0]?.rootInvocation, transfer = root?.subInvocations[0];
      const now = Math.floor(Date.now() / 1000), maxTime = Number(tx.timeBounds?.maxTime ?? 0);
      return user === owner && tokenIn === path[0] && amountIn === BigInt(quoted.quote.amountIn as string) && tokenOut === path.at(-1) && minOut === quoted.minOut
        && Array.isArray(routes) && routes.length > 0 && routes.every((route) => Array.isArray(route?.hops) && route.hops.length > 0
          && route.hops.every((hop: unknown) => Array.isArray(hop) && venues.includes(hop[0])))
        && auth.length === 1 && auth[0].credentials.type === "sorobanCredentialsSourceAccount"
        && invokes(root, aggregator, "swap_exact_in", call.args) && root?.subInvocations.length === 1
        && invokes(transfer, path[0], "transfer", [call.args[0], Address.fromString(aggregator).toScVal(), call.args[2]]) && transfer?.subInvocations.length === 0
        && maxTime > now && maxTime <= now + API_TX_SECONDS + API_TX_SLACK && BigInt(tx.fee) <= MAX_SWAP_FEE;
    } catch {
      return false;
    }
  }

  // Exact-in swap to the connected account: quoted, built by the API, checked,
  // then signed and submitted. floor is the least minimum accepted (a sell's
  // share of the minimum its source was valued at). accept, when given, sees
  // the quote that is then built (also on the retry) and refuses it by
  // throwing: nothing is built or signed. A quote answered "No path found" is marked unquoted;
  // a resource failure is quoted and built again once.
  async function swapExactIn(owner: string, amountIn: bigint, path: string[], onSigned?: OnSigned, floor = BigInt(0), accept?: (quoted: SwapQuote) => Promise<void>, retried = false): Promise<Receipt> {
    const [assetIn, assetOut] = [path[0], path.at(-1)!];
    let quoted;
    try {
      quoted = await quoteSwap(amountIn, path);
    } catch (err) {
      throw Object.assign(err as Error, { unquoted: !retried && (err as { noPath?: boolean }).noPath === true });
    }
    const out = swapReturns(path);
    if (quoted.minOut < floor)
      throw new Error(`The ${assetSymbol(assetIn)} → ${assetSymbol(assetOut)} quote's minimum (${fromUnits(quoted.minOut, out.decimals)} ${out.unit}) is now below the ${fromUnits(floor, out.decimals)} ${out.unit} the allocation was budgeted from. Rebuild the allocation.`);
    await accept?.(quoted);
    const { xdr: built } = await soroswap("build", { network: net.soroswap.network, quote: quoted.quote, from: owner });
    const tx = TransactionBuilder.fromXDR(built, net.passphrase) as Transaction;
    checkBuilt(tx, owner, quoted, path);
    const action = `Swap ${fromUnits(amountIn, assetOf(assetIn)?.decimals ?? 7)} ${assetSymbol(assetIn)} → ${assetSymbol(assetOut)}`;
    return submit(tx, action, out, API_TX_SECONDS, onSigned, retried ? null : () => swapExactIn(owner, amountIn, path, onSigned, floor, accept, true));
  }

  // Preview for the form, shown before anything is signed; the flows below
  // re-read it so the bound reflects the latest ledger. A redeem previews an
  // amount of shares.
  async function preview(kind: "deposit" | "withdraw" | "redeem", amount: string): Promise<bigint> {
    const units = toUnits(amount, kind === "redeem" ? SHARE_DECIMALS : net.usdc.decimals);
    return BigInt((await read(`preview_${kind}`, [i128(units)])).value);
  }

  // receiver, from/owner and operator are all the connected account.
  async function deposit(owner: string, amount: string, onSigned?: OnSigned): Promise<Receipt> {
    const minShares = minBound(await preview("deposit", amount));
    return invoke(owner, `Deposit ${amount} USDC`, vault, "deposit_bounded",
      () => [i128(toUnits(amount, USDC.decimals)), address(owner), address(owner), address(owner), i128(minShares), u64(deadline())], SHARES, onSigned);
  }

  async function withdraw(owner: string, amount: string, onSigned?: OnSigned): Promise<Receipt> {
    const maxShares = maxBound(await preview("withdraw", amount));
    return invoke(owner, `Withdraw ${amount} USDC`, vault, "withdraw_bounded",
      () => [i128(toUnits(amount, USDC.decimals)), address(owner), address(owner), address(owner), i128(maxShares), u64(deadline())], SHARES, onSigned);
  }

  // Full exit: redeem the whole share balance for USDC.
  async function exitAll(owner: string, onSigned?: OnSigned): Promise<Receipt> {
    const shares = BigInt((await read("balance", [address(owner)])).value);
    if (shares <= BigInt(0)) throw new Error("This account holds no vault shares.");
    const redeemable = BigInt((await read("preview_redeem", [i128(shares)])).value);
    return invoke(owner, `Full exit: redeem ${fromUnits(shares, SHARE_DECIMALS)} shares`, vault, "redeem_bounded",
      () => [i128(shares), address(owner), address(owner), address(owner), i128(minBound(redeemable)), u64(deadline())], USDC, onSigned);
  }

  return { net, vaultError, readPosition, readIndexed, readStatus: readStatusSafe, readMetrics, reportWithdraw, readWithdrawReport, readUsdcLine, addUsdcTrustline, onchainVaultCode, preview, deposit, withdraw, exitAll, assetSymbol, targetLabel, weightsLabel, fillLabel, eventDetail,
    quoteSwap, swapExactIn, checkTransaction, swapReturns, SHARES };
}
export type VaultClient = ReturnType<typeof vaultClient>;
