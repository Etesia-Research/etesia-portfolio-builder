import { useEffect, useState } from "react";
import { AUDIT_WARNING, DEPOSITOR_NOTICE, METRICS_REFRESH_SECONDS, PPS_DECIMALS, SHARE_DECIMALS, auditWarningShown, fromUnits } from "@/lib/vault";

// The vault page's live chain reads (D7-24): metrics, each with the ledger it
// was read at, and the contract status panel. A read that failed, or a view the
// deployed code does not have, is shown as not available with its reason, never as zero.

const contractLink = (id, net) => <a href={`${net.explorerUrl}/contract/${id}`} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>{id}</a>;

// A figure's age: the time since the page received its read, which was made at the latest ledger.
function Age({ at }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer); }, []);
  return at == null ? null : ` · read ${Math.max(0, Math.round((now - at) / 1000))} s ago`;
}

function Line({ label, read, show, source, at }) {
  const value = !read ? 'Reading the chain…' : read.ok ? show(read.value) : read.reason;
  // A figure from several reads (the health factor) names the span of their ledgers.
  const first = read?.ok ? read.value?.firstLedger : null;
  const note = read?.ok ? `${source} · ${first != null && first !== read.ledger ? `ledgers ${first}–${read.ledger}` : `ledger ${read.ledger}`}` : source;
  return <div className="execution-quote" data-metric={label}><strong>{label}</strong><span>{value}</span><span className="data-note">{note}{read?.ok && <Age at={at} />}</span></div>;
}

export function AuditWarning() {
  return <div role="note" className="data-note audit-warning" style={{ color: 'var(--warn)' }}>
    <strong>⚠ {AUDIT_WARNING.title}</strong> {AUDIT_WARNING.text}
  </div>;
}

export function LiveMetrics({ metrics, net, assetSymbol, readAt }) {
  const m = metrics ?? {};
  const decimalsOf = (asset) => Object.values(net.assets).find((a) => a.address === asset)?.decimals ?? 7;
  const amount = (asset, units) => `${fromUnits(units, decimalsOf(asset))} ${assetSymbol(asset)}`;
  const usdc = (units) => `${fromUnits(units, net.usdc.decimals)} USDC`;
  return <section className="execution-routes" aria-label={`Live vault metrics, ${net.label}`}>
    <h4>Live metrics · read from the {net.label} contracts every {METRICS_REFRESH_SECONDS} seconds</h4>
    <div className="execution-quote-list">
      <Line at={readAt} label="NAV" read={m.nav} show={usdc} source="total_assets()" />
      <Line at={readAt} label="Share price" read={m.pps} show={(v) => `${fromUnits(v, PPS_DECIMALS)} USDC`} source="convert_to_assets(one share), after pending fees" />
      <Line at={readAt} label="Share supply" read={m.supply} show={(v) => `${fromUnits(v, SHARE_DECIMALS)} shares`} source="total_supply()" />
      <Line at={readAt} label="Holdings" read={m.holdings} source="holdings(): spot · Blend supply · collateral · debt"
        show={(list) => list.map((h) => `${assetSymbol(h.asset)} ${fromUnits(h.spot, decimalsOf(h.asset))} · ${fromUnits(h.supply, decimalsOf(h.asset))} · ${fromUnits(h.collateral, decimalsOf(h.asset))} · ${fromUnits(h.debt, decimalsOf(h.asset))}`).join(' | ')} />
      <Line at={readAt} label="Collateral" read={m.collateral} show={usdc} source="USDC collateral in the Blend pool, holdings()" />
      <Line at={readAt} label="Debt" read={m.debts} show={(list) => list.length ? list.map((d) => amount(d.asset, d.amount)).join(' · ') : 'None'} source="debt in the Blend pool, holdings()" />
      <Line at={readAt} label="Short size" read={m.short} source="XLM debt, holdings(); valued at the pricing contract's mark"
        show={(s) => s.amount === BigInt(0) ? 'No short open' : `${fromUnits(s.amount, net.assets.XLM?.decimals ?? 7)} XLM${s.value != null ? ` ≈ ${usdc(s.value)} (mark at ledger ${s.markLedger})` : s.valueReason ? ` · USDC value ${s.valueReason}` : ''}`} />
      <Line at={readAt} label="Health factor" read={m.health} source="effective collateral ÷ effective debt on the Blend pool's oracle"
        show={(h) => h === 'no-debt' ? 'No debt open' : h.debt <= BigInt(0) ? 'Not available: no debt to divide by'
          : `${(Number(h.collateral * BigInt(10000) / h.debt) / 10000).toFixed(4)} · floor ${(h.floorBps / 10000).toFixed(4)}`} />
    </div>
  </section>;
}

export function ContractStatus({ status, net }) {
  const show = (read, f = (v) => String(v)) => !status ? 'Reading the chain…' : read.ok ? f(read.value) : read.reason;
  const code = (read) => show(read, (c) => c.kind === 'wasm' ? `WASM ${c.hash}` : c.kind === 'stellar-asset' ? 'Stellar asset contract, no WASM' : 'External reference, not a WASM hash');
  const at = (read) => read?.ok ? ` · ledger ${read.ledger}` : '';
  const row = (label, value, note) => <div className="execution-quote" data-status-row={label}><strong>{label}</strong><span style={{ overflowWrap: 'anywhere' }}>{value}</span>{note && <span className="data-note">{note}</span>}</div>;
  const s = status ?? {};
  return <section className="execution-routes" aria-label={`Contract status, ${net.label}`}>
    <h4>Contract status · read from the {net.label} chain every {METRICS_REFRESH_SECONDS} seconds</h4>
    {/* The warning beside the addresses, whether or not a wallet is connected (DT-17). */}
    {auditWarningShown(status) && <AuditWarning />}
    <p className="data-note"><a href={DEPOSITOR_NOTICE.url} target="_blank" rel="noreferrer">{DEPOSITOR_NOTICE.title}</a>{net.assets.USTRY ? ` · ${DEPOSITOR_NOTICE.reserve}` : ''}</p>
    <div className="execution-quote-list">
      {row('Vault', contractLink(net.vault, net), `installed code ${status ? code(s.vault.code) : '…'}${at(s.vault?.code)}`)}
      {row('Vault · upgradable or locked', show(s.vault?.locked, (l) => l ? 'Locked' : 'Upgradable'), `locked()${at(s.vault?.locked)}`)}
      {row('Vault · upgrade authority', show(s.vault?.authority), `authority()${at(s.vault?.authority)}`)}
      {row('Vault · schema version', show(s.vault?.schema), `schema_version()${at(s.vault?.schema)}`)}
      {row('Pricing contract', contractLink(net.pricing, net), `installed code ${status ? code(s.pricing.code) : '…'}${at(s.pricing?.code)}`)}
      {row('Pricing · upgradable or locked', show(s.pricing?.locked, (l) => l ? 'Locked' : 'Upgradable'), `locked()${at(s.pricing?.locked)}`)}
      {row('Pricing · upgrade authority', show(s.pricing?.authority), `authority()${at(s.pricing?.authority)}`)}
      {row('Pricing · schema version', show(s.pricing?.schema), `schema_version()${at(s.pricing?.schema)}`)}
      {net.adapter ? <>
        {row('DeFindex adapter', contractLink(net.adapter, net), `installed code ${status ? code(s.adapter.code) : '…'}${at(s.adapter?.code)}`)}
        {row('Adapter · vault', show(s.adapter?.vault), `vault()${at(s.adapter?.vault)}`)}
        {row('Adapter · DeFindex vault', show(s.adapter?.parent), `parent()${at(s.adapter?.parent)}`)}
        {row('Adapter · upgrade authority', show(s.vault?.locked, (l) => l ? 'None: the vault is locked, so the adapter can no longer be upgraded' : "The vault's upgrade authority, until the vault is locked"), `the vault's locked()${at(s.vault?.locked)}`)}
      </> : row('DeFindex adapter', `No adapter on ${net.label}`, null)}
    </div>
  </section>;
}
