import { useEffect, useState } from "react";
import { Address, hash, xdr } from "@stellar/stellar-sdk";
import { AUDIT_WARNING, DEPOSITOR_NOTICE, METRICS_REFRESH_SECONDS, PPS_DECIMALS, SHARE_DECIMALS, auditWarningShown, fromUnits } from "@/lib/vault";

// The vault page's live chain reads (D7-24): metrics, each with the ledger it
// was read at, and the contract status panel. A read that failed, or a view the
// deployed code does not have, is shown as not available with its reason, never as zero.

const contractLink = (id, net) => <a href={`${net.explorerUrl}/contract/${id}`} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>{id}</a>;

// A figure that links to the public page showing it on chain; without a page, the figure alone.
export const chainLink = (text, href, title) => href ? <a href={href} target="_blank" rel="noopener noreferrer" title={title}>{text}</a> : text;
// The vault's spot balances: its contract page on the explorer, under Contract balances.
export const spotTitle = (symbol) => `Opens the vault's contract on Stellar Expert: this balance is the ${symbol} line under Contract balances. An asset the vault does not hold has no line.`;
// The vault's Blend position (supply, collateral and liabilities maps): the pool's storage on the
// explorer from the cursor of the vault's Positions entry, so that entry is the first row. The
// cursor is the explorer's paging key, the entry's keyHash (base64 of sha256 of its LedgerKey XDR)
// without its trailing "=", which sorts just before the entry. Only while a holdings row has a
// supply, collateral or debt: get_positions cannot tell a missing entry from an empty one, and
// from a missing entry's cursor the first row would be another address's.
export function positionUrl(net, pool, rows) {
  if (!pool || !rows?.some((h) => [h.supply, h.collateral, h.debt].some((v) => v > 0))) return null;
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: new Address(pool).toScAddress(),
    key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Positions'), new Address(net.vault).toScVal()]), durability: xdr.ContractDataDurability.fromName('persistent') }));
  const cursor = btoa(String.fromCharCode(...hash(key.toXDR()))).slice(0, -1);
  return `${net.explorerUrl}/contract/${pool}/storage?cursor=${encodeURIComponent(cursor)}`;
}
export const positionTitle = (map, symbol, decimals) => `Opens the Blend pool's storage on Stellar Expert at the vault's Positions entry (first row). Its ${map} map holds the vault's ${map === 'liabilities'
  ? `debt tokens for ${symbol}, ${decimals} decimals; times the reserve's d_rate (the pool's ResData entry for ${symbol}, 12 decimals) they give the ${symbol} shown here. An empty map is no debt.`
  : `pool tokens for ${symbol}, ${decimals} decimals; times the reserve's b_rate (the pool's ResData entry for ${symbol}, 12 decimals) they give the ${symbol} shown here.`}`;

// A figure's age: the time since the page received its read, which was made at the latest ledger.
function Age({ at }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer); }, []);
  return at == null ? null : ` · read ${Math.max(0, Math.round((now - at) / 1000))} s ago`;
}

// The ledger most of a panel's reads were made at, named once in its heading; a read at
// another ledger, or a figure from several (the health factor), names its own.
function commonLedger(reads) {
  const counts = new Map();
  for (const read of reads) if (read?.ok) counts.set(read.ledger, (counts.get(read.ledger) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? null;
}
function ledgerNote(read, common) {
  if (!read?.ok) return '';
  const first = read.value?.firstLedger;
  if (first != null && first !== read.ledger) return ` · ledgers ${first}–${read.ledger}`;
  return read.ledger !== common ? ` · ledger ${read.ledger}` : '';
}
const shown = (read, show) => !read ? 'Reading the chain…' : read.ok ? show(read.value) : read.reason;

// One figure: its label, its value or why it is not available, and its source.
function Tile({ label, read, show, source, common, wide, link }) {
  return <div data-metric={label} style={wide ? { gridColumn: '1 / -1' } : undefined}>
    <dt>{label}</dt><dd>{shown(read, show)}</dd><dd className="data-note">{source}{ledgerNote(read, common)}</dd>
    {link && <dd className="data-note">{link}</dd>}
  </div>;
}

// The panel's heading: what is read, the common ledger and the read's age, the refresh interval.
function Heading({ title, net, what, common, readAt }) {
  return <h4>{title} · {net.label} {what}{common != null ? <> · ledger {common}{readAt != null && <Age at={readAt} />}</> : ''} · every {METRICS_REFRESH_SECONDS} s</h4>;
}

export function AuditWarning() {
  return <div role="note" className="data-note audit-warning" style={{ color: 'var(--warn)' }}>
    <strong>⚠ {AUDIT_WARNING.title}</strong> {AUDIT_WARNING.text}
  </div>;
}

export function LiveMetrics({ metrics, net, assetSymbol, readAt }) {
  const m = metrics ?? {};
  const decimalsOf = (asset) => Object.values(net.assets).find((a) => a.address === asset)?.decimals ?? 7;
  const units = (asset, value) => fromUnits(value, decimalsOf(asset));
  const amount = (asset, value) => `${units(asset, value)} ${assetSymbol(asset)}`;
  const usdc = (value) => `${fromUnits(value, net.usdc.decimals)} USDC`;
  const common = commonLedger([m.nav, m.pps, m.supply, m.holdings, m.collateral, m.lent, m.debts, m.short, m.health]);
  const tile = (props) => <Tile common={common} {...props} />;
  // Each figure links to the public page showing it on chain: a spot balance to the vault's
  // contract page, a Blend figure of an asset the vault holds in the pool to its position in the pool's storage.
  const position = positionUrl(net, m.pool, m.holdings?.ok ? m.holdings.value : null);
  const spot = (asset, text) => chainLink(text, `${net.explorerUrl}/contract/${net.vault}`, spotTitle(assetSymbol(asset)));
  const blend = (map, asset, text) => chainLink(text, m.poolAssets?.includes(asset) ? position : null, positionTitle(map, assetSymbol(asset), decimalsOf(asset)));
  const xlm = net.assets.XLM?.address;
  return <section className="vault-metrics" aria-label={`Live vault metrics, ${net.label}`}>
    <Heading title="Live metrics" net={net} what="contracts" common={common} readAt={readAt} />
    <dl>
      {tile({ label: "NAV", read: m.nav, show: usdc, source: "total_assets()" })}
      {tile({ label: "Share price", read: m.pps, show: (v) => `${fromUnits(v, PPS_DECIMALS)} USDC`, source: "convert_to_assets(one share), after pending fees" })}
      {tile({ label: "Share supply", read: m.supply, show: (v) => `${fromUnits(v, SHARE_DECIMALS)} shares`, source: "total_supply()" })}
      {tile({ label: "Collateral", read: m.collateral, show: (v) => blend('collateral', net.usdc.contract, usdc(v)), source: "USDC collateral in the Blend pool, holdings()" })}
      {tile({ label: "USDC lent on Blend", read: m.lent, source: "USDC supplied to the Blend pool for yield, holdings(); not in the vault's liquid USDC until the keeper recalls it",
        link: m.lent?.ok && position && "Click the figure to check it on chain: the Blend pool's storage holds it in pool tokens, which times the pool's b_rate for USDC give this figure.",
        show: (v) => <>{blend('supply', net.usdc.contract, usdc(v))}{m.nav?.ok && m.nav.value > BigInt(0) ? ` · ${(Number(v * BigInt(10000) / m.nav.value) / 100).toFixed(2)}% of NAV` : ''}</> })}
      {tile({ label: "Debt", read: m.debts, show: (list) => list.length ? list.map((d, i) => <span key={d.asset}>{i ? ' · ' : ''}{blend('liabilities', d.asset, amount(d.asset, d.amount))}</span>) : blend('liabilities', xlm, 'None'), source: "debt in the Blend pool, holdings()" })}
      {tile({ label: "Short size", read: m.short, source: "XLM debt, holdings(); valued at the pricing contract's mark",
        show: (s) => s.amount === BigInt(0) ? blend('liabilities', xlm, 'No short open') : <>{blend('liabilities', xlm, `${fromUnits(s.amount, net.assets.XLM?.decimals ?? 7)} XLM`)}{s.value != null ? ` ≈ ${usdc(s.value)} (mark at ledger ${s.markLedger})` : s.valueReason ? ` · USDC value ${s.valueReason}` : ''}</> })}
      {tile({ label: "Health factor", read: m.health, source: "effective collateral ÷ effective debt on the Blend pool's oracle",
        show: (h) => h === 'no-debt' ? 'No debt open' : h.debt <= BigInt(0) ? 'Not available: no debt to divide by'
          : `${(Number(h.collateral * BigInt(10000) / h.debt) / 10000).toFixed(4)} · floor ${(h.floorBps / 10000).toFixed(4)}` })}
      {tile({ label: "Holdings", read: m.holdings, source: "holdings()", wide: true,
        show: (list) => <table className="holdings-table"><thead><tr><th scope="col">Asset</th><th scope="col">Spot</th><th scope="col">Blend supply</th><th scope="col">Collateral</th><th scope="col">Debt</th></tr></thead>
          <tbody>{list.map((h) => <tr key={h.asset}><th scope="row">{assetSymbol(h.asset)}</th><td>{spot(h.asset, units(h.asset, h.spot))}</td><td>{blend('supply', h.asset, units(h.asset, h.supply))}</td><td>{blend('collateral', h.asset, units(h.asset, h.collateral))}</td><td>{blend('liabilities', h.asset, units(h.asset, h.debt))}</td></tr>)}</tbody></table> })}
    </dl>
  </section>;
}

// One contract: its address with its explorer link, then its lines; a read that failed gives its reason.
// A card read at another ledger than the heading's names it once.
function ContractCard({ title, id, net, ledger, common, children }) {
  return <div data-status-row={title}><dt>{title}</dt>{id && <dd>{contractLink(id, net)}</dd>}{children}
    {ledger != null && ledger !== common && <dd className="data-note">Ledger {ledger}</dd>}</div>;
}

export function ContractStatus({ status, net }) {
  const s = status ?? {};
  const reads = [s.vault, s.pricing, s.adapter].flatMap((c) => c ? Object.values(c).filter((r) => typeof r === 'object') : []);
  const common = commonLedger(reads);
  // A line read at another ledger than its card's names its own.
  const card = (...cardReads) => { const ledger = commonLedger(cardReads); return {
    ledger, show: (read, f = (v) => String(v)) => (status ? shown(read, f) : 'Reading the chain…') + ledgerNote(read, ledger) }; };
  const codeOf = (c) => c.kind === 'wasm' ? `WASM ${c.hash}` : c.kind === 'stellar-asset' ? 'Stellar asset contract, no WASM' : 'External reference, not a WASM hash';
  const contract = (title, id, c) => { const { ledger, show } = card(c?.locked, c?.schema, c?.code, c?.authority);
    return <ContractCard title={title} id={id} net={net} ledger={ledger} common={common}>
      <dd>{show(c?.locked, (l) => l ? 'Locked' : 'Upgradable')} · schema {show(c?.schema)}</dd>
      <dd className="data-note">Code {show(c?.code, codeOf)}</dd>
      <dd className="data-note">Upgrade authority {show(c?.authority)}</dd>
    </ContractCard>; };
  const adapter = card(s.adapter?.parent, s.adapter?.code, s.adapter?.vault);
  return <section className="vault-metrics" aria-label={`Contract status, ${net.label}`}>
    <Heading title="Contract status" net={net} what="chain" common={common} />
    {/* The warning beside the addresses, whether or not a wallet is connected (DT-17). */}
    {auditWarningShown(status) && <AuditWarning />}
    <p className="data-note"><a href={DEPOSITOR_NOTICE.url} target="_blank" rel="noreferrer">{DEPOSITOR_NOTICE.title}</a>{net.assets.USTRY ? ` · ${DEPOSITOR_NOTICE.reserve}` : ''}</p>
    <dl>
      {contract('Vault', net.vault, s.vault)}
      {contract('Pricing contract', net.pricing, s.pricing)}
      {net.adapter ? <ContractCard title="DeFindex adapter" id={net.adapter} net={net} ledger={adapter.ledger} common={common}>
        <dd>DeFindex vault {adapter.show(s.adapter?.parent)}</dd>
        <dd className="data-note">Code {adapter.show(s.adapter?.code, codeOf)}</dd>
        <dd className="data-note">Vault {adapter.show(s.adapter?.vault)}</dd>
        <dd className="data-note">Upgrade authority {adapter.show(s.vault?.locked, (l) => l ? 'None: the vault is locked, so the adapter can no longer be upgraded' : "The vault's upgrade authority, until the vault is locked")}</dd>
      </ContractCard> : <ContractCard title="DeFindex adapter"><dd>No adapter on {net.label}</dd></ContractCard>}
    </dl>
    <p className="data-note">Read with locked(), schema_version(), authority() and each contract's instance on chain; the adapter's vault() and parent().</p>
  </section>;
}
