// Piece 15, the vault page for the revision (D7-24): live metrics read from the
// chain with their ledgers, the contract status panel on either schema, a message
// for every vault error, the withdraw above the maximum, no in-kind redemption,
// the per-network deposit switch and the indexer's contract id.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const React = require("react");
const sdk = require("@stellar/stellar-sdk");
const { renderToStaticMarkup } = require("react-dom/server");
const root = path.join(__dirname, "..");

function load(file, imports = {}, globals = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), code)(name => imports[name] ?? require(name), module, module.exports, ...Object.values(globals));
  return module.exports;
}
const testnetManifest = JSON.parse(fs.readFileSync(path.join(root, "data/testnet-manifest.json"), "utf8"));
const network = load("lib/network.ts", { "@/data/testnet-manifest.json": testnetManifest, "@/data/mainnet-manifest.json": require(require("node:path").join(__dirname, "../tests/fixtures/mainnet-draft.json")) });
const { TESTNET, MAINNET } = network;
const contractId = (n) => sdk.StrKey.encodeContract(Buffer.alloc(32, n));
const [USDC, XLM] = [TESTNET.usdc.contract, TESTNET.assets.XLM.address];
const [POOL, ORACLE, ADAPTER, PARENT] = [contractId(11), contractId(12), contractId(13), contractId(14)];
const AUTHORITY = "GAQKH3PL27IA7HE4NXFAXCUYI2POXVYVEDZOZUTXYWZEYCPDD5CRDUVY";
// Hashes read back from testnet at ledger 6176613 (handoff-15/live-read.json); the second pair stands for a new upload.
const VAULT_HASH = "926fbd4874b2d6ef439a20c59793c9b2b5e4b3b4fef3fe07b181515542fced4f";
const PRICING_HASH = "da95daa123ca385ee0de7e712609128afb294b6cf27a8fdcb74f1ad1ecea3a09";
const NOW = 1796906400n;
const MISSING = "HostError: Error(WasmVm, MissingValue)";

// lib/vault.ts on a scripted chain. `views` answers a simulation by
// "<role>.<fn>" (role: vault, pricing, adapter, pool, oracle) with
// { value, ledger } or { error }, or a function of the call's native args;
// `code` answers the instance ledger entry by role. scValToNative passes the
// scripted values through, so the views return what the SDK would decode.
// `closeTimes` answers getLedgers by ledger (default NOW; null: outside the RPC's history;
// { sequence }: another ledger);
// `signMessage` stands for the wallet's SEP-53 signature.
function chain({ views = {}, code = {}, net = TESTNET, quant = async () => ({}), closeTimes = {}, signMessage } = {}) {
  const roles = { [net.vault]: "vault", [net.pricing]: "pricing", [ADAPTER]: "adapter", [POOL]: "pool", [ORACLE]: "oracle" };
  const calls = [];
  class Contract extends sdk.Contract {
    call(fn, ...args) { calls.push({ role: roles[this.contractId()], fn, args: args.map(sdk.scValToNative) }); return super.call(fn, ...args); }
    getFootprint() { return { role: roles[this.contractId()] }; }
  }
  class Server {
    async simulateTransaction() {
      const { role, fn, args } = calls.at(-1);
      let answer = views[`${role}.${fn}`];
      if (typeof answer === "function") answer = answer(...args);
      if (!answer) answer = { error: MISSING };
      return answer.error ? { error: answer.error, latestLedger: 1 } : { latestLedger: answer.ledger, result: { retval: { __native: answer.value } } };
    }
    async getLedgerEntries(key) {
      const entry = code[key.role];
      if (!entry) return { entries: [], latestLedger: 1 };
      const executable = entry.hash ? { type: "contractExecutableWasm", wasmHash: { value: Buffer.from(entry.hash, "hex") } } : { type: entry.type };
      return { latestLedger: entry.ledger, entries: [{ val: { value: { val: { type: "scvContractInstance", value: { executable } } } } }] };
    }
    async getLedgers({ startLedger }) {
      const answer = closeTimes[startLedger];
      // { sequence }: the RPC answers with another ledger than the one asked for.
      if (answer?.sequence) return { ledgers: [{ sequence: answer.sequence, ledgerCloseTime: String(NOW) }] };
      return { ledgers: answer === null ? [] : [{ sequence: startLedger, ledgerCloseTime: String(answer ?? NOW) }] };
    }
    async getLatestLedger() { return { sequence: 200, closeTime: String(NOW) }; }
  }
  const lib = load("lib/vault.ts", {
    "@stellar/stellar-sdk": { ...sdk, Contract, scValToNative: (v) => v && typeof v === "object" && "__native" in v ? v.__native : sdk.scValToNative(v), rpc: { ...sdk.rpc, Server } },
    "@/lib/network": network,
    "@/components/stellar/walletKit": { signTx: async () => { throw new Error("not used"); }, signMessage: signMessage ?? (async () => { throw new Error("not used"); }) },
    "@/lib/quant": { quantRequest: quant },
  });
  return { lib, client: lib.vaultClient(net), calls };
}
const live = (lib) => load("components/VaultLive.jsx", { "@/lib/vault": lib });
const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
// The links of a rendered panel: href, title and text of each anchor.
const anchors = (html) => [...html.matchAll(/<a href="([^"]*)" target="_blank" rel="noopener noreferrer" title="([^"]*)">(.*?)<\/a>/g)].map(([, href, title, text]) => ({ href, title: textOf(title), text }));
// The explorer's storage page of the pool from the vault's Positions entry, the cursor
// computed here with Node's sha256: the entry's keyHash without its trailing "=".
function positionHref(net, pool) {
  const key = sdk.xdr.LedgerKey.contractData(new sdk.xdr.LedgerKeyContractData({ contract: new sdk.Address(pool).toScAddress(),
    key: sdk.xdr.ScVal.scvVec([sdk.xdr.ScVal.scvSymbol("Positions"), new sdk.Address(net.vault).toScVal()]), durability: sdk.xdr.ContractDataDurability.fromName("persistent") }));
  return `${net.explorerUrl}/contract/${pool}/storage?cursor=${encodeURIComponent(require("node:crypto").createHash("sha256").update(key.toXDR()).digest("base64").replace(/=$/, ""))}`;
}

// The schema-1 testnet vault as read at ledger 6176613: unlocked, no adapter.
const schema1 = {
  views: {
    "vault.locked": { value: false, ledger: 6176613 }, "vault.authority": { value: AUTHORITY, ledger: 6176613 }, "vault.schema_version": { value: 1, ledger: 6176613 },
    "pricing.locked": { value: false, ledger: 6176613 }, "pricing.authority": { value: AUTHORITY, ledger: 6176613 }, "pricing.schema_version": { value: 1, ledger: 6176613 },
  },
  code: { vault: { hash: VAULT_HASH, ledger: 6176613 }, pricing: { hash: PRICING_HASH, ledger: 6176613 } },
};
// A schema-2 deployment after the lock, with its adapter bound to a DeFindex vault.
const NEW_VAULT_HASH = "1".repeat(64), NEW_PRICING_HASH = "2".repeat(64), ADAPTER_HASH = "3".repeat(64);
const schema2 = {
  views: {
    "vault.locked": { value: true, ledger: 7000001 }, "vault.authority": { value: AUTHORITY, ledger: 7000001 }, "vault.schema_version": { value: 2, ledger: 7000001 },
    "pricing.locked": { value: true, ledger: 7000002 }, "pricing.authority": { value: AUTHORITY, ledger: 7000002 }, "pricing.schema_version": { value: 2, ledger: 7000002 },
    "adapter.vault": { value: TESTNET.vault, ledger: 7000003 }, "adapter.parent": { value: PARENT, ledger: 7000003 },
  },
  code: { vault: { hash: NEW_VAULT_HASH, ledger: 7000001 }, pricing: { hash: NEW_PRICING_HASH, ledger: 7000002 }, adapter: { hash: ADAPTER_HASH, ledger: 7000003 } },
};
const WITH_ADAPTER = { ...TESTNET, adapter: ADAPTER };
const NO_ADAPTER = { ...TESTNET, adapter: null };

test("the manifest's pricing contract and adapter reach the network config; a manifest without an adapter has none", () => {
  assert.equal(TESTNET.pricing, testnetManifest.provider.id);
  assert.equal(TESTNET.adapter, testnetManifest.adapter.id);
  const endpoints = { ...TESTNET };
  assert.equal(network.vaultNetwork({ ...testnetManifest, adapter: { id: ADAPTER } }, endpoints).adapter, ADAPTER);
  assert.equal(network.vaultNetwork({ ...testnetManifest, adapter: undefined }, endpoints).adapter, null);
});

test("status panel, schema 1 unlocked: each contract's code is read back from its instance, Upgradable, its authority and schema, no adapter, and the warning shows", async () => {
  const { lib, client } = chain({ ...schema1, net: NO_ADAPTER });
  const status = await client.readStatus();
  assert.deepEqual(status.vault.code, { ok: true, value: { kind: "wasm", hash: VAULT_HASH }, ledger: 6176613 });
  assert.deepEqual(status.pricing.code, { ok: true, value: { kind: "wasm", hash: PRICING_HASH }, ledger: 6176613 });
  assert.deepEqual([status.vault.schema.value, status.pricing.schema.value, status.adapter], [1, 1, null]);
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).ContractStatus, { status, net: NO_ADAPTER })));
  // Every read at one ledger: the heading names it once.
  assert.ok(html.includes(`Contract status · ${TESTNET.label} chain · ledger 6176613 · every 60 s`), html);
  assert.ok(html.includes(`Vault ${TESTNET.vault} Upgradable · schema 1 Code WASM ${VAULT_HASH} Upgrade authority ${AUTHORITY} Pricing contract`), html);
  assert.ok(html.includes(`Pricing contract ${TESTNET.pricing} Upgradable · schema 1 Code WASM ${PRICING_HASH} Upgrade authority ${AUTHORITY}`), html);
  assert.ok(html.includes(`DeFindex adapter No adapter on ${TESTNET.label}`));
  assert.equal(lib.auditWarningShown(status), true);
});

test("status panel, schema 2 locked: other hashes read back, Locked, the adapter's vault and DeFindex vault, and the warning is gone", async () => {
  const { lib, client } = chain({ ...schema2, net: WITH_ADAPTER });
  const status = await client.readStatus();
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).ContractStatus, { status, net: WITH_ADAPTER })));
  for (const hash of [NEW_VAULT_HASH, NEW_PRICING_HASH, ADAPTER_HASH]) assert.ok(html.includes(`WASM ${hash}`), hash);
  assert.ok(!html.includes(VAULT_HASH) && !html.includes(PRICING_HASH));
  // Each card read at its own ledger: the heading names the latest, a card another names its own once.
  assert.ok(html.includes(`Contract status · ${TESTNET.label} chain · ledger 7000002 · every 60 s`), html);
  assert.ok(html.includes(`Vault ${TESTNET.vault} Locked · schema 2 Code WASM ${NEW_VAULT_HASH} Upgrade authority ${AUTHORITY} Ledger 7000001 Pricing contract`), html);
  assert.ok(html.includes(`Pricing contract ${TESTNET.pricing} Locked · schema 2 Code WASM ${NEW_PRICING_HASH} Upgrade authority ${AUTHORITY} DeFindex adapter`), html);
  assert.ok(html.includes(`DeFindex vault ${PARENT} Code WASM ${ADAPTER_HASH} Vault ${TESTNET.vault} Upgrade authority`) && html.includes("· ledger 7000001 Ledger 7000003 Read with"), html);
  assert.equal(lib.auditWarningShown(status), false);
});

test("the warning stays until both the vault and its pricing contract read locked, and while a lock cannot be read", async () => {
  const lockedVaultOnly = chain({ ...schema2, views: { ...schema2.views, "pricing.locked": { value: false, ledger: 7000002 } } });
  const { lib } = lockedVaultOnly;
  assert.equal(lib.auditWarningShown(await lockedVaultOnly.client.readStatus()), true);
  const unreadable = chain({ ...schema2, views: { ...schema2.views, "vault.locked": { error: "HostError: Error(Storage, MissingValue)" } } });
  assert.equal(lib.auditWarningShown(await unreadable.client.readStatus()), true);
  assert.equal(lib.auditWarningShown(null), true);
  assert.deepEqual(lib.AUDIT_WARNING, { title: "Audit underway", text: "The external audit of the Etesia vault contracts is not complete yet. Until it is complete and the contracts are locked, Etesia can upgrade them." });
});

test("a view or an instance the deployed code lacks is shown as not available with its reason, never as a value", async () => {
  const { lib, client } = chain({ net: WITH_ADAPTER, views: { ...schema1.views, "pricing.locked": undefined, "adapter.vault": { value: TESTNET.vault, ledger: 9 },
    "adapter.parent": { error: `HostError: Error(Contract, #401)\nEvent log: contract:${ADAPTER}, topics:[error, Error(Contract, #401)]` } },
    code: { vault: { hash: VAULT_HASH, ledger: 9 }, pricing: { type: "contractExecutableExternalRef", ledger: 9 } } });
  const status = await client.readStatus();
  assert.deepEqual(status.pricing.locked, { ok: false, reason: "Not available: the deployed code has no locked() view" });
  assert.deepEqual(status.adapter.parent, { ok: false, reason: "Not bound to a DeFindex vault yet" });
  assert.equal(status.adapter.code.ok, false);
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).ContractStatus, { status, net: WITH_ADAPTER })));
  assert.ok(html.includes(`Pricing contract ${TESTNET.pricing} Not available: the deployed code has no locked() view · schema`), html);
  assert.ok(html.includes("Code External reference, not a WASM hash"));
  assert.ok(html.includes("DeFindex vault Not bound to a DeFindex vault yet"));
  assert.ok(html.includes(`Code Not available: no contract instance at ${ADAPTER} on ${TESTNET.label}`), html);
  assert.ok(!/Upgradable|Locked/.test(html.split("Pricing contract")[1].split("Upgrade authority")[0]));
  assert.equal(lib.auditWarningShown(status), true);
});

// A short open: 10,000 USDC collateral (index 0), 72,200 XLM borrowed (index 1).
// Effective collateral 10,000 × 0.95 = 9,500 USDC at 1; effective debt 72,200 ÷ 0.95 = 76,000 XLM at 0.1 = 7,600 USDC: health 1.25.
const CONFIG = { assets: [{ address: USDC, decimals: 7, kind: ["Settlement"] }, { address: XLM, decimals: 7, kind: ["Xlm"] }],
  pool: POOL, pool_assets: [USDC, XLM], max_price_age: 3600n, min_health_bps: 11000 };
const RESERVES = { [USDC]: { config: { index: 0, c_factor: 9500000, l_factor: 9500000 }, data: { b_rate: 10n ** 12n, d_rate: 10n ** 12n }, scalar: 10n ** 7n },
  [XLM]: { config: { index: 1, c_factor: 9500000, l_factor: 9500000 }, data: { b_rate: 10n ** 12n, d_rate: 10n ** 12n }, scalar: 10n ** 7n } };
const POSITIONS = { collateral: { 0: 100000000000n }, liabilities: { 1: 722000000000n }, supply: {} };
const PRICES = { [USDC]: { price: 10000000n, timestamp: NOW - 60n }, [XLM]: { price: 1000000n, timestamp: NOW - 60n } };
const shortViews = (overrides = {}) => ({
  "vault.total_assets": { value: 25000000000n, ledger: 101 }, "vault.convert_to_assets": { value: 1002000000000n, ledger: 102 },
  "vault.total_supply": { value: 24950099800399201n, ledger: 103 },
  "vault.holdings": { value: [{ asset: USDC, spot: 5000000000n, supply: 0n, collateral: 100000000000n, debt: 0n }, { asset: XLM, spot: 0n, supply: 0n, collateral: 0n, debt: 722000000000n }], ledger: 104 },
  "vault.config": { value: CONFIG, ledger: 105 },
  // The pricing contract's mark: 0.1 USDC per XLM, 12 decimals.
  "pricing.mark": (asset) => asset === XLM ? { value: { price: 10n ** 11n, timestamp: NOW }, ledger: 106 } : undefined,
  "pool.get_positions": { value: POSITIONS, ledger: 107 }, "pool.get_config": { value: { oracle: ORACLE }, ledger: 107 },
  "pool.get_reserve": (asset) => ({ value: RESERVES[asset], ledger: 107 }),
  "oracle.lastprice": ([, asset]) => PRICES[asset] === undefined ? undefined : { value: PRICES[asset], ledger: asset === XLM ? 109 : 108 },
  ...overrides,
});

test("live metrics: NAV, share price, supply, holdings, collateral, debt, short and health factor, each with the ledger it was read at, refreshed every 60 seconds", async () => {
  const { lib, client, calls } = chain({ views: shortViews() });
  const m = await client.readMetrics();
  assert.deepEqual([m.nav, m.pps, m.supply].map(r => [r.value, r.ledger]), [[25000000000n, 101], [1002000000000n, 102], [24950099800399201n, 103]]);
  // The price per share is convert_to_assets of one whole share (10^17 units at 12 decimals).
  assert.deepEqual(calls.find(c => c.fn === "convert_to_assets").args, [10n ** 17n]);
  assert.deepEqual([m.collateral.value, m.collateral.ledger], [100000000000n, 104]);
  assert.deepEqual(m.debts.value, [{ asset: XLM, amount: 722000000000n }]);
  // The short is the XLM debt, valued at the mark: 72,200 XLM × 0.1 = 7,220 USDC.
  assert.deepEqual(m.short, { ok: true, value: { amount: 722000000000n, value: 72200000000n, markLedger: 106, valueReason: null }, ledger: 104 });
  // N4: the health factor comes from several reads, so it names the span of their ledgers.
  assert.deepEqual(m.health, { ok: true, value: { collateral: 95000000000n, debt: 76000000000n, floorBps: 11000, firstLedger: 107 }, ledger: 109 });
  assert.equal(lib.METRICS_REFRESH_SECONDS, 60);
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: m, net: TESTNET, assetSymbol: client.assetSymbol })));
  // Two figures read at 104: the heading names it; a figure at another ledger names its own.
  assert.ok(html.includes(`Live metrics · ${TESTNET.label} contracts · ledger 104 · every 60 s`), html);
  assert.ok(html.includes("NAV 2500 USDC total_assets() · ledger 101"), html);
  assert.ok(html.includes("Share price 1.002 USDC convert_to_assets(one share), after pending fees · ledger 102"));
  assert.ok(html.includes("Share supply 24950.099800399201 shares total_supply() · ledger 103"));
  assert.ok(html.includes("Collateral 10000 USDC USDC collateral in the Blend pool, holdings() USDC lent on Blend"));
  assert.ok(html.includes("USDC lent on Blend 0 USDC · 0.00% of NAV USDC supplied to the Blend pool for yield, holdings(); not in the vault's liquid USDC until the keeper recalls it Click the figure to check it on chain: the Blend pool's storage holds it in pool tokens, which times the pool's b_rate for USDC give this figure. Debt"), html);
  assert.ok(html.includes("Debt 72200 XLM debt in the Blend pool, holdings() Short size"));
  assert.ok(html.includes("Short size 72200 XLM ≈ 7220 USDC (mark at ledger 106)"));
  assert.ok(html.includes("Health factor 1.2500 · floor 1.1000 effective collateral ÷ effective debt on the Blend pool's oracle · ledgers 107–109"), html);
  assert.ok(html.includes("Holdings Asset Spot Blend supply Collateral Debt USDC 500 0 10000 0 XLM 0 0 0 72200 holdings()"), html);
  // Every figure read from the vault's holdings links to the page that shows it on chain: a spot
  // balance to the vault's contract page, a Blend figure (the debt and the short included) to the
  // vault's Positions entry in the pool's storage; a zero is linked like any other value.
  const raw = renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: m, net: TESTNET, assetSymbol: client.assetSymbol }));
  const [vaultPage, position] = [`${TESTNET.explorerUrl}/contract/${TESTNET.vault}`, positionHref(TESTNET, POOL)];
  assert.deepEqual(anchors(raw).map(({ href, text }) => [href === position ? "position" : href === vaultPage ? "vault" : href, text]), [
    ["position", "10000 USDC"], ["position", "0 USDC"], ["position", "72200 XLM"], ["position", "72200 XLM"],
    ["vault", "500"], ["position", "0"], ["position", "10000"], ["position", "0"], ["vault", "0"], ["position", "0"], ["position", "0"], ["position", "72200"]]);
  const titles = anchors(raw).map((a) => a.title);
  assert.equal(titles[0], "Opens the Blend pool's storage on Stellar Expert at the vault's Positions entry (first row). Its collateral map holds the vault's pool tokens for USDC, 7 decimals; times the reserve's b_rate (the pool's ResData entry for USDC, 12 decimals) they give the USDC shown here.");
  assert.equal(titles[2], "Opens the Blend pool's storage on Stellar Expert at the vault's Positions entry (first row). Its liabilities map holds the vault's debt tokens for XLM, 7 decimals; times the reserve's d_rate (the pool's ResData entry for XLM, 12 decimals) they give the XLM shown here. An empty map is no debt.");
  assert.equal(titles[4], "Opens the vault's contract on Stellar Expert: this balance is the USDC line under Contract balances. An asset the vault does not hold has no line.");
});

test("with no debt open, the short and the health factor say so; a missing view leaves its figures not available, never zero", async () => {
  const { lib, client } = chain({ views: shortViews({ "pool.get_positions": { value: { collateral: {}, liabilities: {}, supply: { 0: 5n } }, ledger: 107 },
    "vault.holdings": { value: [{ asset: USDC, spot: 5000000000n, supply: 5n, collateral: 0n, debt: 0n }], ledger: 104 } }) });
  const m = await client.readMetrics();
  assert.deepEqual([m.health.value, m.short.value.amount, m.debts.value], ["no-debt", 0n, []]);
  const render = (metrics) => textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics, net: TESTNET, assetSymbol: client.assetSymbol })));
  const none = render(m);
  assert.ok(none.includes("Short size No short open") && none.includes("Health factor No debt open") && none.includes("Debt None"));
  // A vault without a pool: no debt can be open.
  const nopool = chain({ views: shortViews({ "vault.config": { value: { ...CONFIG, pool: null }, ledger: 105 } }) });
  assert.equal((await nopool.client.readMetrics()).health.value, "no-debt");
  // A deployment without holdings(): the figures read from it are not available.
  const old = chain({ views: shortViews({ "vault.holdings": undefined }) });
  const missing = await old.client.readMetrics();
  for (const key of ["holdings", "collateral", "lent", "debts", "short"]) assert.deepEqual(missing[key], { ok: false, reason: "Not available: the deployed code has no holdings() view" }, key);
  const html = render(missing);
  assert.ok(html.includes("Collateral Not available: the deployed code has no holdings() view") && html.includes("Short size Not available"));
  assert.ok(!/Collateral 0 USDC|No short open|Debt None/.test(html));
  assert.ok(html.includes("NAV 2500 USDC"));
});

test("the USDC lent on Blend is the USDC row's supply in holdings(), shown with its share of NAV", async () => {
  // Mainnet figures: 13.7737091 USDC supplied out of a NAV of 247.7006091 USDC.
  const { lib, client } = chain({ views: shortViews({ "vault.total_assets": { value: 2477006091n, ledger: 104 },
    "vault.holdings": { value: [{ asset: USDC, spot: 206421058n, supply: 137737091n, collateral: 0n, debt: 0n }, { asset: XLM, spot: 186024n, supply: 0n, collateral: 0n, debt: 0n }], ledger: 104 } }) });
  const m = await client.readMetrics();
  assert.deepEqual([m.lent.value, m.lent.ledger], [137737091n, 104]);
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: m, net: TESTNET, assetSymbol: client.assetSymbol })));
  assert.ok(html.includes("USDC lent on Blend 13.7737091 USDC · 5.56% of NAV USDC supplied to the Blend pool"), html);
  // Without a NAV read, the amount alone.
  const noNav = textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: { ...m, nav: { ok: false, reason: "Not available: x" } }, net: TESTNET, assetSymbol: client.assetSymbol })));
  assert.ok(noNav.includes("USDC lent on Blend 13.7737091 USDC USDC supplied"), noNav);
  // The figure is the link to the vault's Positions entry in the pool's storage, and says so under its source.
  const render = (metrics) => renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics, net: TESTNET, assetSymbol: client.assetSymbol }));
  assert.deepEqual(anchors(render(m)).find((a) => a.text === "13.7737091 USDC")?.href, positionHref(TESTNET, POOL));
  assert.ok(textOf(render(m)).includes("until the keeper recalls it Click the figure to check it on chain: the Blend pool's storage holds it in pool tokens, which times the pool's b_rate for USDC give this figure."));
  // With no debt, "None" and "No short open" are the links: the entry's empty liabilities map is the proof.
  assert.deepEqual(anchors(render(m)).filter((a) => ["None", "No short open"].includes(a.text)).map((a) => [a.text, a.href, a.title.endsWith("An empty map is no debt.")]),
    [["None", positionHref(TESTNET, POOL), true], ["No short open", positionHref(TESTNET, POOL), true]]);
  // No Blend link without a pool, nor while no holdings row has a supply, collateral or debt
  // (the pool's first row could then be another address's); the spot balances keep theirs.
  const unpositioned = { ...m, holdings: { ...m.holdings, value: m.holdings.value.map((h) => ({ ...h, supply: 0n })) }, lent: { ...m.lent, value: 0n } };
  for (const metrics of [{ ...m, pool: null }, { ...m, pool: undefined }, unpositioned]) {
    const html = render(metrics);
    assert.deepEqual(anchors(html).map((a) => a.href), [`${TESTNET.explorerUrl}/contract/${TESTNET.vault}`, `${TESTNET.explorerUrl}/contract/${TESTNET.vault}`]);
    assert.ok(!textOf(html).includes("Click the figure"));
  }
  // An asset the vault does not hold in the pool (config().pool_assets) has no Blend figure read from it: its cells link nowhere.
  assert.deepEqual(m.poolAssets, [USDC, XLM]);
  assert.deepEqual(anchors(render({ ...m, poolAssets: [USDC] })).map((a) => a.text), ["0 USDC", "13.7737091 USDC", "20.6421058", "13.7737091", "0", "0", "0.0186024"]);
  // No link where the read failed.
  const failed = { ok: false, reason: "Not available: x" };
  assert.deepEqual(anchors(render({ ...m, holdings: failed, collateral: failed, lent: failed, debts: failed, short: failed })), []);
});

test("the links to the chain: the researcher's Stellar Expert URLs of the vault's Positions entry, on mainnet and testnet", () => {
  const { lib } = chain();
  const { positionUrl } = live(lib);
  const supplied = [{ supply: 1n, collateral: 0n, debt: 0n }];
  const mainnet = { explorerUrl: "https://stellar.expert/explorer/public", vault: "CB2GDECXYRZGSMTVUEKDLWMP2PTPJK6HCM6EDR5Y5TNMD37KJQBE4ZG5" };
  assert.equal(positionUrl(mainnet, "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO", supplied),
    "https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO/storage?cursor=jt%2BEdV%2F8ypOmtkIIYrq%2F0ergbZ%2BCedjsekDb8q1ZTw0");
  assert.equal(positionUrl(TESTNET, "CDWFAZ3ATRBZJ6XUPYTQDIJQH5GNKTURFDZCDF6YYTZYJVOCTNXXBBTZ", supplied),
    "https://stellar.expert/explorer/testnet/contract/CDWFAZ3ATRBZJ6XUPYTQDIJQH5GNKTURFDZCDF6YYTZYJVOCTNXXBBTZ/storage?cursor=%2B1tW7efziiNu5NmEix4aIMWhIlNOsBYKptIBL2a1eEk");
  // A debt alone is a position; no pool, no rows or only empty rows give none.
  assert.ok(positionUrl(TESTNET, POOL, [{ supply: 0n, collateral: 0n, debt: 5n }]));
  for (const [pool, rows] of [[null, supplied], [undefined, supplied], [POOL, null], [POOL, [{ supply: 0n, collateral: 0n, debt: 0n }]]]) assert.equal(positionUrl(TESTNET, pool, rows), null);
});

test("health factor: not available on a stale, missing, non-positive or future oracle price; the age bound is the smaller of max_price_age and one day", async () => {
  const at = (prices, age = 3600n) => lib.blendHealth([USDC, XLM], RESERVES, POSITIONS, prices, NOW, age);
  const { lib } = chain();
  assert.deepEqual(at(PRICES), { collateral: 95000000000n, debt: 76000000000n });
  assert.equal(at({ ...PRICES, [XLM]: { price: 1000000n, timestamp: NOW - 3601n } }), null);
  assert.notEqual(at({ ...PRICES, [XLM]: { price: 1000000n, timestamp: NOW - 3600n } }), null);
  assert.equal(at({ ...PRICES, [XLM]: null }), null);
  assert.equal(at({ ...PRICES, [XLM]: { price: 0n, timestamp: NOW } }), null);
  assert.equal(at({ ...PRICES, [XLM]: { price: 1000000n, timestamp: NOW + 1n } }), null);
  assert.equal(at({ ...PRICES, [XLM]: { price: 1000000n, timestamp: NOW - 86401n } }, 172800n), null);
  assert.notEqual(at({ ...PRICES, [XLM]: { price: 1000000n, timestamp: NOW - 86400n } }, 172800n), null);
  // A reserve the vault does not hold needs no price.
  assert.deepEqual(lib.blendHealth([USDC, XLM], RESERVES, { collateral: { 0: 1n }, liabilities: {} }, { [USDC]: PRICES[USDC] }, NOW, 3600n).debt, 0n);
  // Through the client: the oracle's missing price makes the health factor not available, with the reason.
  const stale = chain({ views: shortViews({ "oracle.lastprice": ([, asset]) => ({ value: asset === XLM ? null : PRICES[USDC], ledger: 108 }) }) });
  assert.deepEqual((await stale.client.readMetrics()).health, { ok: false, reason: "Not available: the Blend pool's oracle has no usable price for a position the vault holds at the close of ledger 108" });
});

test("every error of the vault's enum has its own message, Locked 21 and Schema 22 included", () => {
  const { lib, client } = chain();
  const source = [path.join(root, "../etesia-vault"), path.join(root, "../../etesia-vault")].map(dir => path.join(dir, "contracts/vault/src/types.rs")).find(fs.existsSync);
  // The enum at vault master 0fef88b; read from the vault repository when it sits beside the Builder.
  let codes = Object.fromEntries([..."Invalid Overflow Unauthorized InsufficientBalance Expired Paused Pricing Insolvent Liquidity ExternalClaim CatchUp Reentrant SeedLocked Slippage Target Replay Limit Timelock BorrowingDisabled Rewards Locked Schema".split(" ").entries()].map(([i, name]) => [name, i + 1]));
  if (source) {
    const body = /pub enum Error \{([^}]*)\}/.exec(fs.readFileSync(source, "utf8"))[1];
    codes = Object.fromEntries([...body.matchAll(/(\w+) = (\d+)/g)].map(([, name, code]) => [name, Number(code)]));
  }
  assert.deepEqual(Object.keys(lib.VAULT_ERRORS).map(Number), Object.values(codes));
  const messages = new Set();
  for (const [name, code] of Object.entries(codes)) {
    const event = `HostError: Error(Contract, #${code})\nEvent log: contract:${TESTNET.vault}, topics:[error, Error(Contract, #${code})], data:["failing with contract error", ${code}]`;
    assert.equal(client.vaultError(new Error(event)), `${lib.VAULT_ERRORS[code]} (vault error ${code})`, name);
    messages.add(lib.VAULT_ERRORS[code]);
  }
  assert.equal(messages.size, Object.keys(codes).length);
  assert.match(lib.VAULT_ERRORS[codes.Locked], /locked: it can no longer be upgraded, migrated or reconfigured/);
  assert.match(lib.VAULT_ERRORS[codes.Schema], /between an upgrade and its migration/);
  assert.match(lib.VAULT_ERRORS[codes.Liquidity], /Withdraw at most the maximum shown/);
});

// The vault desk as it renders for a connected wallet. `seed` sets the desk's states by their
// order (0: the account read, by default a USDC trustline holding 100 USDC; 9: the withdraw
// report); `effects` runs the effects and records the timers; `client` overrides client calls.
// The chain reads are stubbed, and no timer is left running.
const ACCOUNT = { funded: true, trustline: true, balance: "100.0000000", xlm: "10.0000000" };
function desk(registry, net, { seed = { 0: ACCOUNT }, effects = false, client = {} } = {}) {
  let hooks = 0;
  // Each state update is recorded with the state's index, a functional one applied to the rendered value.
  const sets = [];
  const useState = (init) => { const i = hooks++; const value = i in seed && init === null ? seed[i] : typeof init === "function" ? init() : init;
    return [value, (next) => sets.push({ i, value: typeof next === "function" ? next(value) : next })]; };
  const intervals = [];
  const { lib } = chain({ net });
  const reads = { ...lib, vaultClient: (n) => ({ ...lib.vaultClient(n), readMetrics: async () => ({}), readStatus: async () => null, readIndexed: async () => ({}),
    readUsdcLine: async () => ACCOUNT, readPosition: async () => null, ...client }) };
  const mod = load("components/VaultDesk.jsx", { "@/components/SharesInWallet": load("components/SharesInWallet.jsx"), "@/lib/vault": reads, "@/lib/vaults": registry,
    react: { ...React, useEffect: effects ? (fn) => { fn(); } : () => {}, useState }, "@/components/VaultLive": live(lib),
    "@/components/NetworkSwitch": load("components/NetworkSwitch.jsx", { "@/lib/vaults": registry }),
    "@/stores/useStellarWalletStore": { __esModule: true, default: sel => sel({ address: sdk.Keypair.random().publicKey(), connected: true }) },
    "@/components/stellar/walletKit": { initWalletKit() {}, connectWallet() {}, disconnectWallet() {} } },
    { window: { location: { search: "?amount=12.5" } }, setInterval: (fn, ms) => { intervals.push({ fn, ms }); return 0; }, clearInterval() {} });
  return { mod, lib, intervals, sets, html: (network) => (hooks = 0, renderToStaticMarkup(React.createElement(mod.default, { slug: "stellar_tf_vault", network }))) };
}
const vaults = load("lib/vaults.ts", { "@/lib/network": network });
// The registry once mainnet has its entry: a fresh module, so depositsOpen reads this list.
function withMainnetEntry() {
  const registry = load("lib/vaults.ts", { "@/lib/network": network });
  const manifest = JSON.parse(JSON.stringify(testnetManifest).replaceAll(TESTNET.vault, contractId(7)));
  registry.VAULTS[0].networks.mainnet = network.vaultNetwork({ ...manifest, passphrase: MAINNET.passphrase, network_epoch: "mainnet-fixture" },
    { ...MAINNET, wallets: ["Freighter"], rpcUrl: "https://rpc.mainnet.example", explorerUrl: "https://stellar.expert/explorer/public", faucetUrl: null, indexer: "vaults/mainnet-fixture" });
  return registry;
}

test("deposits stay off on mainnet with its registry entry present, while testnet deposits are open", () => {
  const registry = withMainnetEntry();
  const mainnet = registry.VAULTS[0].networks.mainnet;
  // As released, mainnet deposits are on (D9-13); with the switch off, the desk refuses them.
  assert.deepEqual([registry.VAULTS[0].deposits, registry.depositsOpen(mainnet)], [{ mainnet: true, testnet: true }, true]);
  registry.VAULTS[0].deposits.mainnet = false;
  assert.deepEqual([registry.depositsOpen(mainnet), registry.depositsOpen(TESTNET)], [false, true]);
  const { html } = desk(registry, mainnet);
  const page = html("mainnet");
  assert.ok(page.includes("Deposits are not open on Stellar mainnet yet."), page);
  const input = (html) => /<h5>① Deposit USDC[\s\S]*?(<input [^>]*>)/.exec(html)[1];
  assert.equal(input(page), '<input type="text" inputMode="decimal" placeholder="0.00" disabled="" value="12.5"/>');
  // The same account on the testnet desk gets the open deposit form and no such notice.
  const testnet = desk(registry, TESTNET).html("testnet");
  assert.equal(input(testnet), '<input type="text" inputMode="decimal" placeholder="0.00" value="12.5"/>');
  assert.ok(!testnet.includes("Deposits are not open"));
  // Turning the switch on opens it (the release of plan D9-13).
  registry.VAULTS[0].deposits.mainnet = true;
  assert.equal(registry.depositsOpen(mainnet), true);
});

test("the desk shows the long/short copy and the audit warning with the deposit flow, and has no in-kind redemption", () => {
  const page = desk(vaults, TESTNET).html("testnet");
  assert.ok(textOf(page).includes(vaults.VAULTS[0].longShort));
  assert.equal(vaults.VAULTS[0].longShort, "Etesia-TF follows a systematic trend strategy on XLM and AQUA. AQUA is held long only. XLM can be held long, or short: the vault can borrow XLM from one Blend pool against USDC collateral and sell it. Capital outside these positions is held in USTRY and USDC, part of the USDC supplied to Blend. A withdrawal is paid only from the vault's USDC on hand and the USDC collateral it can release, up to the maximum shown; while a short is open, its debt bound can lower that maximum. For more, ask the keeper to free USDC, then withdraw again.");
  // The status is not read yet: the warning shows, inside the deposit column.
  const column = page.split("① Deposit USDC")[1].split("② Partial withdraw")[0];
  assert.ok(column.includes("⚠ Audit underway</strong> The external audit of the Etesia vault contracts is not complete yet."), column);
  assert.ok(!/in.kind/i.test(page));
  for (const dir of ["app", "components", "lib"]) for (const file of fs.readdirSync(path.join(root, dir), { recursive: true }).filter(f => /\.(t|j)sx?$/.test(f)))
    assert.ok(!fs.readFileSync(path.join(root, dir, file), "utf8").includes("redeem_in_kind"), `${dir}/${file}`);
});

test("a withdraw above the maximum shows the maximum and that the holder can ask the keeper, then withdraw again", () => {
  const { mod, lib } = desk(vaults, TESTNET);
  const client = { net: TESTNET, preview: async () => 0n, vaultError: String };
  const form = (initial) => textOf(renderToStaticMarkup(React.createElement(mod.AmountForm, { client, kind: "withdraw", max: 250000000n, initial, onSubmit() {} })));
  const above = form("30");
  assert.ok(above.includes("This account can withdraw up to 25 USDC now. For more, ask the keeper to free USDC, then withdraw again."), above);
  assert.ok(!form("25").includes("can withdraw up to"));
  assert.equal(lib.fromUnits(250000000n, 7), "25");
});

test("indexed views are shown only for this vault's contract id", async () => {
  const header = (contract) => ({ status: "ok", vault: "flagship", ...(contract !== undefined && { contract }) });
  const other = contractId(21);
  for (const [contract, expected] of [[TESTNET.vault, header(TESTNET.vault)],
    [other, { status: "error", error: `indexed for contract ${other}, not this vault ${TESTNET.vault}` }],
    [undefined, { status: "error", error: "the indexer did not name the contract it indexed" }]]) {
    const { client } = chain({ quant: async () => header(contract) });
    const views = await client.readIndexed(null);
    assert.ok(Object.keys(views).length > 0);
    for (const view of Object.values(views)) assert.deepEqual(view, expected, String(contract));
  }
});

// The element tree of a function component called with the desk's stubbed hooks.
const find = (node, test) => !node || typeof node !== "object" ? null : test(node) ? node
  : [].concat(node.props?.children ?? []).reduce((found, child) => found ?? find(child, test), null);
const textIn = (node) => typeof node === "string" || typeof node === "number" ? String(node) : !node || typeof node !== "object" ? "" : [].concat(node.props?.children ?? []).map(textIn).join("");

test("a withdraw above the maximum is reported to the keeper, signed by the owner's wallet, on the user's request", async () => {
  // The wallet signs design.md 2.0's seven lines under SEP-53; the body carries the owner, the amount in USDC base
  // units, the expiry (the latest ledger's close + 600 s), the nonce and the signature, never the message.
  const sent = [], signed = [];
  const key = sdk.Keypair.random(), owner = key.publicKey();
  const { lib, client } = chain({ quant: async (path, body) => { sent.push({ path, body }); return { status: "accepted", id: 17 }; },
    signMessage: async (message) => { signed.push(message); return Buffer.from(key.signMessage(message)).toString("base64"); } });
  assert.deepEqual(await client.reportWithdraw(owner, 300000000n), { status: "accepted", id: 17 });
  await client.readWithdrawReport(17);
  const body = sent[0].body;
  assert.deepEqual(Object.keys(body), ["owner", "amount", "expires", "nonce", "signature"]);
  assert.deepEqual([body.owner, body.amount, body.expires], [owner, "300000000", Number(NOW) + 600]);
  assert.match(body.nonce, /^[0-9a-f]{32}$/);
  assert.equal(signed[0], ["Etesia withdraw report", "network: testnet", `vault: ${TESTNET.vault}`, `owner: ${owner}`, "amount: 300000000", `expires: ${body.expires}`, `nonce: ${body.nonce}`].join("\n"));
  assert.equal(signed[0], lib.reportMessage({ network: "testnet", vault: TESTNET.vault, owner, amount: 300000000n, expires: body.expires, nonce: body.nonce }));
  assert.ok(key.verifyMessage(signed[0], Buffer.from(body.signature, "base64")));
  assert.deepEqual(sent.map((c) => c.path), ["vaults/flagship/withdraw-reports", "vaults/flagship/withdraw-reports/17"]);
  assert.equal(sent[1].body, undefined);
  // The form offers the report only for a withdraw above the maximum, and hands over the amount typed.
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const formClient = { net: TESTNET, preview: async () => 0n, vaultError: String };
  const reported = [];
  const form = (kind, initial) => mod.AmountForm({ client: formClient, kind, max: 250000000n, initial, onSubmit() {}, onReport: (units) => reported.push(units) });
  const above = form("withdraw", "30");
  const button = find(above, (n) => n.type === "button" && textIn(n).startsWith("Sign and ask the keeper"));
  assert.equal(textIn(button), "Sign and ask the keeper to free 30 USDC");
  assert.ok(find(above, (n) => textIn(n) === mod.REPORT_NOTE));
  assert.equal(mod.REPORT_NOTE, "Your wallet asks you to sign a message, not a transaction. It names this vault, your address, the amount and an expiry, and moves no funds. The keeper acts only on a report signed by the account that holds the shares.");
  button.props.onClick();
  assert.deepEqual(reported, [300000000n]);
  for (const [kind, initial] of [["withdraw", "25"], ["deposit", "30"]])
    assert.equal(find(form(kind, initial), (n) => n.type === "button" && textIn(n).startsWith("Sign and ask the keeper")), null, `${kind} ${initial}`);
});

test("a wallet that cannot sign, a declined signature or one that does not verify sends nothing to the keeper, never an unsigned report", async () => {
  const key = sdk.Keypair.random(), owner = key.publicKey();
  const other = sdk.Keypair.random();
  const { lib } = chain();
  for (const [name, sign, words] of [
    ["Albedo", async () => { throw { code: -3, message: 'Albedo does not support the "signMessage" function' }; }, lib.REPORT_WALLET.unsupported],
    ["declined", async () => { throw new Error("The user rejected this request."); }, lib.REPORT_WALLET.declined],
    ["another key", async (m) => Buffer.from(other.signMessage(m)).toString("base64"), lib.REPORT_WALLET.mismatch],
    ["the message unprefixed", async (m) => Buffer.from(key.sign(Buffer.from(m))).toString("base64"), lib.REPORT_WALLET.mismatch],
    ["not base64", async () => "not a signature", lib.REPORT_WALLET.mismatch],
  ]) {
    const sent = [];
    const { client } = chain({ quant: async (path, body) => { sent.push(body); return {}; }, signMessage: sign });
    await assert.rejects(client.reportWithdraw(owner, 300000000n), { message: words }, name);
    assert.equal(sent.length, 0, name);
  }
  assert.deepEqual(lib.REPORT_WALLET, {
    unsupported: "This wallet cannot sign messages, so the report cannot be sent. Connect a wallet that signs messages to ask the keeper.",
    declined: "The signature was declined in the wallet; nothing was sent to the keeper.",
    mismatch: "The wallet's signature does not match this account and this report, so nothing was sent to the keeper.",
  });
});

test("the keeper's answer to a withdraw report is shown for each status, and served offers the retry", () => {
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const line = (report) => textOf(renderToStaticMarkup(React.createElement(mod.WithdrawReportStatus, { report, net: TESTNET }))).trim();
  assert.equal(line(null), "");
  assert.equal(line({ sending: true }), "Sending the report to the keeper…");
  assert.equal(line({ error: "The amount is above the value of this account's shares." }), "The amount is above the value of this account's shares.");
  assert.equal(line({ status: "available", max_withdraw: "300000000", ledger: 8 }), "The vault can pay this amount now: max withdraw 30 USDC at ledger 8. Withdraw it now.");
  for (const status of ["accepted", "open", "acting"])
    assert.equal(line({ status, id: 17, amount: "500000000", serving_up_to: "400000000", max_withdraw: "250000000", ledger: 9 }),
      "Reported to the keeper (request 17): it frees USDC for up to 40 USDC; max withdraw now 25 USDC at ledger 9. This page checks again every 60 seconds.");
  assert.equal(line({ status: "served", id: 17, max_withdraw: "400000000", ledger: 10 }), "The keeper has freed USDC: this account can withdraw up to 40 USDC now at ledger 10.");
  assert.equal(line({ status: "closed", id: 17 }), "The request is closed: its hold ended or the share balance fell. Report again if a withdraw is still above the maximum.");
  // L4: the proxy hands over the refusal in the Builder's words (or none); the page adds no second period.
  assert.equal(line({ status: "refused", id: 17, detail: "The amount is above the value of this account's shares." }), "The keeper refused the request on its own chain check: The amount is above the value of this account's shares.");
  assert.equal(line({ status: "refused", id: 17, detail: null }), "The keeper refused the request on its own chain check.");
  // L5: an answer this page does not know stops the checks and says so; a failed check while waiting is shown.
  assert.equal(line({ status: "paused", id: 17 }), "The keeper answered with a status this page does not know (paused), so it stopped checking. Report again if a withdraw is still above the maximum.");
  assert.ok(line({ status: "open", id: 17, amount: "1", serving_up_to: "1", max_withdraw: "0", lastCheck: "The keeper cannot be reached right now. Retry later." })
    .endsWith("This page checks again every 60 seconds. Last check failed: The keeper cannot be reached right now. Retry later."));
});

test("an accepted withdraw report is polled every 60 seconds until it is served, which reads the position again", async () => {
  const polled = [], positions = [];
  const client = { readWithdrawReport: async (id) => { polled.push(id); return { status: "served", id, max_withdraw: "400000000" }; },
    readPosition: async (owner) => { positions.push(owner); return null; } };
  const waiting = desk(vaults, TESTNET, { seed: { 0: ACCOUNT, 9: { status: "accepted", id: 17 } }, effects: true, client });
  waiting.html("testnet");
  const reportTimers = [];
  for (const { fn, ms } of waiting.intervals) { const before = polled.length; fn(); if (polled.length > before) reportTimers.push(ms); }
  assert.deepEqual([reportTimers, polled], [[60000], [17]]);
  const before = positions.length;
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(positions.length > before, "served reads the position again");
  // A served, closed or refused report is not polled.
  for (const status of ["served", "closed", "refused"]) {
    polled.length = 0;
    const done = desk(vaults, TESTNET, { seed: { 0: ACCOUNT, 9: { status, id: 17 } }, effects: true, client });
    done.html("testnet");
    for (const { fn } of done.intervals) fn();
    assert.deepEqual(polled, [], status);
  }
});

test("with max_withdraw at zero the withdraw form stays open for a holder, so an amount can be reported; without shares it is closed", () => {
  const position = (shares) => ({ shares, value: 500000000n, maxWithdraw: 0n, liquid: 0n, paused: false, ledger: 11 });
  const withdrawInput = (html) => /<h5>② Partial withdraw[\s\S]*?(<input [^>]*>)/.exec(html)[1];
  const holder = desk(vaults, TESTNET, { seed: { 0: ACCOUNT, 1: position(5n * 10n ** 12n) } }).html("testnet");
  assert.equal(withdrawInput(holder), '<input type="text" inputMode="decimal" placeholder="0.00" value=""/>');
  assert.ok(holder.includes("Max withdraw") && holder.includes("0 USDC"));
  const empty = desk(vaults, TESTNET, { seed: { 0: ACCOUNT, 1: position(0n) } }).html("testnet");
  assert.equal(withdrawInput(empty), '<input type="text" inputMode="decimal" placeholder="0.00" disabled="" value=""/>');
});

// ---- Follow-up 15b ----

test("L1: a price's age is judged at the close time of the read's ledger, not on the browser's clock", async () => {
  const clock = Date.now;
  try {
    // The browser's clock reads NOW; ledger 109, where the latest price was read, closed an hour later: the price is stale there.
    Date.now = () => Number(NOW) * 1000;
    const late = chain({ views: shortViews(), closeTimes: { 109: NOW + 3600n } });
    assert.deepEqual((await late.client.readMetrics()).health, { ok: false, reason: "Not available: the Blend pool's oracle has no usable price for a position the vault holds at the close of ledger 109" });
    // The browser's clock is two hours ahead; the ledger closed at NOW: the price is fresh there.
    Date.now = () => (Number(NOW) + 7200) * 1000;
    assert.equal((await chain({ views: shortViews() }).client.readMetrics()).health.ok, true);
    // A close time the RPC no longer holds is a reason, not a guess.
    assert.deepEqual((await chain({ views: shortViews(), closeTimes: { 109: null } }).client.readMetrics()).health,
      { ok: false, reason: "Not available: the close time of ledger 109 is not in the RPC's history" });
  } finally { Date.now = clock; }
});

test("L2: the short's USDC value gives its reason when the mark cannot be read or is one the vault refuses", async () => {
  const { lib, client } = chain({ views: shortViews({ "pricing.mark": { error: `HostError: Error(Contract, #11)` } }) });
  const unread = (await client.readMetrics()).short;
  assert.deepEqual(unread.value, { amount: 722000000000n, value: null, markLedger: null, valueReason: "Not available: HostError: Error(Contract, #11)" });
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: { short: unread }, net: TESTNET, assetSymbol: client.assetSymbol })));
  assert.ok(html.includes("Short size 72200 XLM · USDC value Not available: HostError: Error(Contract, #11)"), html);
  // A mark older than the vault's max_price_age (3,600 s) at the close of its ledger: the vault would refuse it, so no value.
  const old = chain({ views: shortViews({ "pricing.mark": (asset) => ({ value: { price: 10n ** 11n, timestamp: NOW - 3601n }, ledger: 106 }) }) });
  const short = (await old.client.readMetrics()).short.value;
  assert.equal(short.value, null);
  assert.match(short.valueReason, /^Not available: the pricing contract's mark at ledger 106 is one the vault refuses .*max_price_age 3600 s\)$/);
  const fresh = chain({ views: shortViews({ "pricing.mark": (asset) => ({ value: { price: 10n ** 11n, timestamp: NOW - 3600n }, ledger: 106 }) }) });
  assert.equal((await fresh.client.readMetrics()).short.value.value, 72200000000n);
});

test("L3: the health factor and the short value round as the vault does, and collateral uses c_factor, debt l_factor", async () => {
  const { lib } = chain();
  const fl = (a, b, c) => a * b / c, ce = (a, b, c) => (a * b + c - 1n) / c;
  // Rates off 10^12, factors that differ per side, and no division exact.
  const reserves = { [USDC]: { config: { index: 0, c_factor: 9000000, l_factor: 9500000 }, data: { b_rate: 1100000000001n, d_rate: 1000000000000n }, scalar: 10n ** 7n },
    [XLM]: { config: { index: 1, c_factor: 7500000, l_factor: 8000000 }, data: { b_rate: 1000000000000n, d_rate: 1050000000001n }, scalar: 10n ** 7n } };
  const positions = { collateral: { 0: 100000000003n }, liabilities: { 1: 722000000007n } };
  // An XLM price near 1, so that a unit lost in an inner rounding of the debt survives the last step.
  const prices = { [USDC]: { price: 10000001n, timestamp: NOW }, [XLM]: { price: 10000003n, timestamp: NOW } };
  const collateral = fl(fl(fl(100000000003n, 1100000000001n, 10n ** 12n), 9000000n, 10n ** 7n), 10000001n, 10n ** 7n);
  const debt = ce(ce(ce(722000000007n, 1050000000001n, 10n ** 12n), 10n ** 7n, 8000000n), 10000003n, 10n ** 7n);
  assert.deepEqual(lib.blendHealth([USDC, XLM], reserves, positions, prices, NOW, 3600n), { collateral, debt });
  // The other rounding or factor would give other numbers here.
  assert.notEqual(debt, fl(fl(fl(722000000007n, 1050000000001n, 10n ** 12n), 10n ** 7n, 8000000n), 10000003n, 10n ** 7n));
  assert.notEqual(debt, ce(fl(fl(722000000007n, 1050000000001n, 10n ** 12n), 10n ** 7n, 8000000n), 10000003n, 10n ** 7n));
  assert.notEqual(collateral, fl(fl(fl(100000000003n, 1100000000001n, 10n ** 12n), 9500000n, 10n ** 7n), 10000001n, 10n ** 7n));
  // The short at a mark whose product does not divide: rounded up, as the vault values debt.
  const odd = chain({ views: shortViews({ "pricing.mark": () => ({ value: { price: 100000000003n, timestamp: NOW }, ledger: 106 }) }) });
  assert.equal((await odd.client.readMetrics()).short.value.value, ce(722000000000n, 100000000003n, 10n ** 7n * 10n ** 5n));
});

test("N1, N2: a zero debt or an unexpected failure leaves the figures not available, and the panels never stay unread", async () => {
  // A liability on a reserve the vault does not price: no debt to divide by, said as such.
  const outside = chain({ views: shortViews({ "pool.get_positions": { value: { collateral: { 0: 1n }, liabilities: { 7: 5n } }, ledger: 107 } }) });
  assert.deepEqual((await outside.client.readMetrics()).health, { ok: false, reason: "Not available: the pool lists a debt on no reserve the vault prices" });
  const { lib, client } = chain();
  const render = (health) => textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: { health }, net: TESTNET, assetSymbol: client.assetSymbol })));
  assert.ok(render({ ok: true, value: { collateral: 1n, debt: 0n, floorBps: 11000, firstLedger: 1 }, ledger: 2 }).includes("Health factor Not available: no debt to divide by"));
  // An l_factor of 0 throws inside the health port: readMetrics still answers, every figure with the reason.
  const zero = chain({ views: shortViews({ "pool.get_reserve": (asset) => ({ value: { ...RESERVES[asset], config: { ...RESERVES[asset].config, l_factor: 0 } }, ledger: 107 }) }) });
  const m = await zero.client.readMetrics();
  for (const key of ["nav", "pps", "supply", "holdings", "collateral", "debts", "short", "health"]) assert.match(m[key].reason, /^Not available: Division by zero/, key);
  // A status read that throws outside its views answers too.
  const broken = chain({ ...schema1, net: { ...TESTNET, adapter: "not-a-contract" } });
  const status = await broken.client.readStatus();
  assert.equal(status.vault.locked.ok, false);
  assert.equal(lib.auditWarningShown(status), true);
});

test("N3: only the call's own missing function is a missing view; a missing instance or a nested error is not", async () => {
  const { client } = chain({ views: { ...schema1.views, "vault.schema_version": undefined, "vault.locked": { error: "HostError: Error(Storage, MissingValue)" },
    "vault.authority": { error: "HostError: Error(Contract, #7)\nEvent log: contract:CX, topics:[error, Error(WasmVm, MissingValue)], data:[\"trying to invoke non-existent contract function\"]" } } });
  const status = await client.readStatus();
  assert.deepEqual(status.vault.locked, { ok: false, reason: "Not available: HostError: Error(Storage, MissingValue)" });
  assert.deepEqual(status.vault.authority, { ok: false, reason: "Not available: HostError: Error(Contract, #7)" });
  assert.deepEqual(status.vault.schema, { ok: false, reason: "Not available: the deployed code has no schema_version() view" });
});

test("N8: Sign stays disabled once the amount is above the maximum, even after a preview of it", () => {
  const formClient = { net: TESTNET, preview: async () => 0n, vaultError: String };
  const sign = (max) => {
    const { mod } = desk(vaults, TESTNET, { seed: { 1: { amount: "30", shares: 1n } } });
    return find(mod.AmountForm({ client: formClient, kind: "withdraw", max, initial: "30", onSubmit() {} }), (n) => n.type === "button" && textIn(n).startsWith("Sign &"));
  };
  assert.equal(sign(250000000n).props.disabled, true);
  assert.equal(sign(400000000n).props.disabled, false);
});

test("L5: polling stops on an answer that cannot change and says why; a passing failure keeps it and shows the last failed check", async () => {
  const failing = (status, message) => ({ readWithdrawReport: async () => { throw Object.assign(new Error(message), { status }); }, readPosition: async () => null });
  const after = async (status, message) => {
    const d = desk(vaults, TESTNET, { seed: { 0: ACCOUNT, 9: { status: "accepted", id: 17 } }, effects: true, client: failing(status, message) });
    d.html("testnet");
    for (const { fn } of d.intervals) fn();
    await new Promise((resolve) => setImmediate(resolve));
    return d.sets.filter((s) => s.i === 9).at(-1)?.value;
  };
  assert.deepEqual(await after(404, "The keeper has no such withdraw report."), { error: "The keeper has no such withdraw report." });
  for (const [status, message] of [[503, "The keeper cannot be reached right now. Retry later."], [429, "Too many withdraw reports from this client right now. Retry in 5 seconds."], [undefined, "Failed to fetch"]])
    assert.deepEqual(await after(status, message), { status: "accepted", id: 17, lastCheck: message }, String(status));
});

test("M1 on the page: a max_withdraw read as 0 shows its reason on the row and in the form, which keeps the report", () => {
  const reason = "A price the vault needs is stale or unavailable (the vault's marks, or the Blend pool's oracle while a short is open), so equity cannot be priced. Retry shortly. (vault error 7)";
  const position = { shares: 5n * 10n ** 12n, value: 500000000n, maxWithdraw: 0n, maxWithdrawReason: reason, liquid: 0n, paused: false, ledger: 11 };
  const page = textOf(desk(vaults, TESTNET, { seed: { 0: ACCOUNT, 1: position } }).html("testnet"));
  assert.ok(page.includes(`Max withdraw 0 USDC max_withdraw(owner) · the vault's USDC on hand plus the collateral it can release, within its debt bound while a short is open · Max withdraw read as 0: ${reason}`), page);
  assert.ok(page.includes("Vault shares 5 shares") && page.includes("Share value 50 USDC"));
  assert.ok(page.includes("It fails if the value of your shares is above your max withdraw."));
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const form = mod.AmountForm({ client: { net: TESTNET, preview: async () => 0n, vaultError: String }, kind: "withdraw", max: 0n, maxReason: reason, initial: "30", onSubmit() {}, onReport() {} });
  assert.ok(find(form, (n) => textIn(n) === `Max withdraw read as 0: ${reason}`));
  assert.ok(find(form, (n) => n.type === "button" && textIn(n) === "Sign and ask the keeper to free 30 USDC"));
});

// D9-05 and D9-07 fixtures: L0 = 100, L1 = 200. The short opens at 130 (100 XLM borrowed, 150 XLM sold for 15 USDC)
// and is partly covered at 170 (40 XLM repaid, 50 XLM bought for 4.4 USDC); 60.5 XLM owed at L1, at a mark of 0.1.
const PAIR = contractId(31), AQUA = TESTNET.assets.AQUA?.address ?? contractId(32);
const view = (body) => ({ status: "fresh", as_of: "2026-12-10T10:00:00+00:00", age_seconds: 60, contract: TESTNET.vault, vault: "flagship", ...body });
const transfer = (asset, sender, receiver, amount) => ({ asset, sender, receiver, amount });
const FILLS = [
  { id: "0001", ledger: 130, closed_at: "2026-12-10T08:00:00Z", tx_hash: "a".repeat(64), kind: "execute", nonce: 3, target: "c".repeat(64), equity_before: 10000000000, equity_after: "9999000000", turnover: 15,
    legs: [{ request: "collateral", asset: USDC, amount: "100000000" }, { request: "borrow", asset: XLM, amount: "1000000000" }],
    transfers: [transfer(USDC, TESTNET.vault, POOL, "100000000"), transfer(XLM, POOL, TESTNET.vault, "1000000000"), transfer(XLM, TESTNET.vault, PAIR, "1500000000"), transfer(USDC, PAIR, TESTNET.vault, "150000000")] },
  { id: "0002", ledger: 170, closed_at: "2026-12-10T09:00:00Z", tx_hash: "b".repeat(64), kind: "unwind", nonce: 4, target: null, equity_before: 9999000000, equity_after: 9998000000, turnover: null,
    legs: [{ request: "repay", asset: XLM, amount: "400000000" }],
    transfers: [transfer(USDC, TESTNET.vault, PAIR, "44000000"), transfer(XLM, PAIR, TESTNET.vault, "500000000"), transfer(XLM, TESTNET.vault, POOL, "400000000")] },
];
const INDEXED = {
  history: view({ points: [{ ledger: 100, captured_at: "2026-12-10T07:00:00+00:00", share_price_usdc: 1, tvl_usdc: 1000 }, { ledger: 150, captured_at: "2026-12-10T08:30:00+00:00", share_price_usdc: null, tvl_usdc: null },
    { ledger: 200, captured_at: "2026-12-10T10:00:00+00:00", share_price_usdc: 1.01, tvl_usdc: 1510 }] }),
  flows: view({ kinds: ["deposit", "withdraw", "basket"], events: [{ ledger: 100, kind: "deposit", contract: TESTNET.vault, data: { assets: "9990000000", shares: "1" } },
    { ledger: 120, kind: "deposit", contract: TESTNET.vault, data: { assets: 5000000000, shares: 1 } }, { ledger: 180, kind: "withdraw", contract: TESTNET.vault, data: { assets: "100000000", shares: "1" } }] }),
  // The indexer has ingested every ledger up to 200 (its cursor is the first ledger not yet ingested).
  summary: view({ indexer: { status: "fresh", next_ledger: 201, latest_ledger: 201, lag_ledgers: 1, gaps: [] } }),
  fills: view({ fills: FILLS }),
  allocations: view({ targets: [], holdings: [{ ledger: 100, captured_at: "x", assets: [{ asset: XLM, amount: 50, debt: 0, value_usdc: 5 }] },
    { ledger: 200, captured_at: "y", assets: [{ asset: XLM, amount: -60.5, debt: 60.5, value_usdc: -6.05 }] }] }),
  orders: view({ orders: [{ id: "0001", ledger: 120, closed_at: "2026-12-10T07:30:00Z", tx_hash: "d".repeat(64), version: 2, hash: "c".repeat(64), epoch: 9, expiry: 1797000000,
    assets: [USDC, XLM], weights: [9900, 100], yield_bps: 0, equity: "10000000000", supply: "9999000000000000", fills: ["a".repeat(64)] }] }),
};
const CTX = { vault: TESTNET.vault, usdc: USDC, xlm: XLM, usdcDecimals: 7, xlmDecimals: 7, pool: POOL };
const near = (figure, value, label) => { assert.equal(figure.ok, true, `${label}: ${figure.reason}`); assert.ok(Math.abs(figure.value - value) < 1e-9, `${label} ${figure.value} ≠ ${value}`); assert.deepEqual([figure.from, figure.to], [100, 200], label); };

test("D9-07: the PnL of specification 13, each figure with the ledgers of its range", () => {
  const { lib } = chain();
  const pnl = lib.vaultPnl(INDEXED, CTX);
  near(pnl.perShare, 0.01, "per share");
  near(pnl.return, 0.01, "return");
  // 1510 − 1000 − (500 deposited after L0) + 10 withdrawn; the deposit at L0 itself is inside equity(L0).
  near(pnl.vault, 20, "vault");
  // S13: 150 XLM sold, 100 of them borrowed: 15 × 100/150; 50 XLM bought, 40 repaid: 4.4 × 40/50. Blend transfers are legs, not swaps.
  near(pnl.proceeds, 10, "proceeds");
  near(pnl.buyBack, 3.52, "buy-back");
  // (60.5 − 0 − 100 + 40) XLM of interest and 60.5 XLM open, at the mark of L1 (−6.05 / −60.5 = 0.1).
  near(pnl.interest, 0.05, "interest");
  near(pnl.openShort, 6.05, "open short");
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const html = textOf(renderToStaticMarkup(React.createElement(mod.PnlPanel, { indexed: INDEXED, client: chain().client, pool: POOL })));
  assert.ok(html.includes("Vault PnL 20 USDC · ledgers 100 → 200") && html.includes("Share-price return 1.00% · ledgers 100 → 200"), html);
  assert.ok(html.includes("cut to the 7 decimals of USDC (specification 13 reads it at 12 decimals)"));
});

test("D9-07: a figure that cannot be computed says why, never zero", () => {
  const { lib } = chain();
  const reasons = (indexed, ctx = CTX) => Object.fromEntries(Object.entries(lib.vaultPnl(indexed, ctx)).map(([key, figure]) => [key, figure.ok ? figure.value : figure.reason]));
  const one = reasons({ ...INDEXED, history: view({ points: [INDEXED.history.points[0]] }) });
  for (const value of Object.values(one)) assert.equal(value, "Not available: fewer than two indexed snapshots with a share price and an equity");
  assert.equal(reasons({ ...INDEXED, history: undefined }).vault, "Not available: the history view is not read yet");
  assert.equal(reasons({ ...INDEXED, flows: { status: "error", error: "indexed for contract CX, not this vault" } }).vault, "Not available: the deposit and withdraw events view failed (indexed for contract CX, not this vault)");
  // A full page of events that starts after L0 may miss flows.
  const full = Array.from({ length: 1000 }, (_, i) => ({ ledger: 101 + i / 10, kind: "deposit", contract: TESTNET.vault, data: { assets: "1" } }));
  assert.equal(reasons({ ...INDEXED, flows: view({ events: full }) }).vault, "Not available: the 1000 newest deposit and withdraw events do not reach back to ledger 100");
  assert.equal(reasons({ ...INDEXED, flows: view({ events: [...INDEXED.flows.events, { ledger: 190, kind: "basket", contract: TESTNET.vault, data: {} }] }) }).vault,
    "Not available: an in-kind redemption at ledger 190 is in the range, and its basket's value at that ledger is not indexed");
  // A call that also swaps AQUA cannot split its USDC: every short line says so.
  const mixed = [{ ...FILLS[0], transfers: [...FILLS[0].transfers, transfer(AQUA, TESTNET.vault, PAIR, "10")] }, FILLS[1]];
  const split = reasons({ ...INDEXED, fills: view({ fills: mixed }) });
  for (const key of ["proceeds", "buyBack", "interest", "openShort"]) assert.equal(split[key], `Not available: the execute ${"a".repeat(64)} swaps other assets in the same call, so its USDC cannot be split between the short and the long book`, key);
  assert.equal(split.vault, 20);
  assert.equal(reasons(INDEXED, { ...CTX, pool: undefined }).proceeds, "Not available: the vault's Blend pool is not read yet");
  const noMark = reasons({ ...INDEXED, allocations: view({ holdings: [INDEXED.allocations.holdings[0], { ledger: 200, captured_at: "y", assets: [{ asset: XLM, amount: 0, debt: 60.5, value_usdc: 0 }] }] }) });
  assert.equal(noMark.openShort, "Not available: the XLM mark at ledger 200 is not in its snapshot");
  assert.equal(reasons({ ...INDEXED, allocations: view({ holdings: [INDEXED.allocations.holdings[0]] }) }).interest, "Not available: no holdings snapshot at ledger 200");
});

test("D9-05: each order with its fills and each fill with its legs, a short said in words, every row with its transaction", () => {
  const { lib, client } = chain();
  // t3-map-v2: no XLM buffer in the targets, so flat XLM is 0 and only a negative weight is a short.
  assert.equal(client.weightsLabel([USDC, XLM], [10000, 0]), "USDC 100% · XLM 0%");
  assert.equal(client.weightsLabel([USDC, XLM], [9900, 100]), "USDC 99% · XLM 1%");
  assert.equal(client.weightsLabel([USDC, XLM], [10250, -250]), "USDC 102.5% · XLM -2.5%");
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const html = renderToStaticMarkup(React.createElement(mod.IndexedVault, { indexed: INDEXED, client, pool: POOL }));
  const text = textOf(html);
  assert.ok(text.includes("Published targets (orders) · newest 1 of 1, each with the transactions that filled it"), text);
  assert.ok(text.includes("epoch 9 · USDC 99% · XLM 1% "), text);
  assert.ok(text.includes("Execute and unwind receipts (fills) · newest 2 of 2"));
  assert.ok(text.includes("execute nonce 3 · equity 1000 → 999.9 USDC · Blend collateral 10 USDC · Blend borrow 100 XLM"), text);
  assert.ok(text.includes("unwind nonce 4 · equity 999.9 → 999.8 USDC · Blend repay 40 XLM"));
  for (const hash of ["a", "b", "d"]) assert.ok(html.includes(`${TESTNET.explorerUrl}/tx/${hash.repeat(64)}`), hash);
  // A view indexed for another contract is not shown, and says why.
  const other = renderToStaticMarkup(React.createElement(mod.IndexedVault, { indexed: { ...INDEXED, orders: { status: "error", error: "indexed for contract CX, not this vault" } }, client }));
  assert.ok(!other.includes("Published targets (orders)") && textOf(other).includes("Unavailable · indexed for contract CX, not this vault"));
});

// ---- Follow-up 15c ----

test("15b-H1: the PnL's flows are the vault's own events; the adapter's deposit and withdraw events are neither read nor counted", () => {
  const { lib } = chain();
  // The DeFindex adapter's events carry { amount, from }, no assets: the same flows seen from the adapter.
  const adapter = [{ ledger: 130, kind: "deposit", contract: ADAPTER, data: { amount: "5000000000", from: contractId(40) } },
    { ledger: 160, kind: "withdraw", contract: ADAPTER, data: { amount: "100000000", from: contractId(40) } }];
  const events = [...INDEXED.flows.events, ...adapter].sort((x, y) => x.ledger - y.ledger);
  near(lib.vaultPnl({ ...INDEXED, flows: view({ events }) }, CTX).vault, 20, "vault");
  // The route's limit counts every event it returns: a full page of adapter events after L0 does not reach back.
  const page = Array.from({ length: 1000 }, (_, i) => ({ ...adapter[0], ledger: 101 + i / 10 }));
  assert.equal(lib.vaultPnl({ ...INDEXED, flows: view({ events: page }) }, CTX).vault.reason, "Not available: the 1000 newest deposit and withdraw events do not reach back to ledger 100");
});

test("15b-H1: a view that fails to render says so in its own panel, and the other panels stay", () => {
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const { client } = chain();
  const broken = { ...INDEXED, history: view({ points: null }) };
  const failed = "Not available: this view could not be shown (Cannot read properties of null";
  const vault = textOf(renderToStaticMarkup(React.createElement(mod.IndexedVault, { indexed: broken, client, pool: POOL })));
  // The history panel and the PnL panel each say so; the orders and fills are still shown.
  assert.equal(vault.split(failed).length - 1, 2, vault);
  assert.ok(vault.includes("Published targets (orders) · newest 1 of 1") && vault.includes("Execute and unwind receipts (fills) · newest 2 of 2"), vault);
  const metrics = textOf(renderToStaticMarkup(React.createElement(mod.VaultMetrics, { indexed: { ...broken, performance: view({ actual: {} }), events: view({ events: [], kinds: [] }) }, client })));
  assert.ok(metrics.includes(`Max drawdown ${failed}`) && metrics.includes("Last rebalance"), metrics);
  const position = textOf(renderToStaticMarkup(React.createElement(mod.IndexedPosition, { view: view({ shares_atomic: "1.5" }), contractShares: 1n }))).trim();
  assert.ok(position.startsWith("Not available: this view could not be shown ("), position);
  const fills = textOf(renderToStaticMarkup(React.createElement(mod.IndexedVault, { indexed: { ...INDEXED, fills: view({ fills: [{ ...FILLS[0], closed_at: undefined, legs: null }] }) }, client, pool: POOL })));
  assert.ok(fills.includes(failed.replace(" (Cannot read properties of null", "")) && fills.includes("Published targets (orders)"), fills);
  // A failure in a component's own render: the boundary shows the same line until the data changes.
  const { Contained } = mod;
  const error = new Error("boom");
  assert.deepEqual(Contained.getDerivedStateFromError(error), { error });
  const boundary = new Contained({ data: 1, children: "child" });
  boundary.state = { error, data: 1 };
  assert.equal(textOf(renderToStaticMarkup(boundary.render())).trim(), "Not available: this view could not be shown (boom)");
  assert.equal(Contained.getDerivedStateFromProps({ data: 1 }, { error, data: 1 }), null);
  assert.deepEqual(Contained.getDerivedStateFromProps({ data: 2 }, { error, data: 1 }), { error: null, data: 2 });
  boundary.state = { error: null, data: 1 };
  assert.equal(boundary.render(), "child");
});

test("15b-M2: a figure read from events is given only when the indexed events reach L1, with no reported gap after L0", () => {
  const { lib } = chain();
  const EVENTS = ["vault", "proceeds", "buyBack", "interest", "openShort"];
  const pnl = (summary) => lib.vaultPnl({ ...INDEXED, summary }, CTX);
  const indexer = (next_ledger, gaps = []) => view({ indexer: { next_ledger, gaps: gaps.map(([start_ledger, end_ledger]) => ({ start_ledger, end_ledger, reason: "x", detected_at: "y" })) } });
  const behind = pnl(indexer(200));
  for (const key of EVENTS) assert.equal(behind[key].reason, "Not available: the indexed events reach ledger 199, before ledger 200", key);
  near(behind.perShare, 0.01, "per share, from the snapshots");
  for (const [a, b] of [[150, 160], [101, 101], [200, 200], [50, 250]]) {
    const gap = pnl(indexer(300, [[a, b]]));
    for (const key of EVENTS) assert.equal(gap[key].reason, `Not available: the indexer reports a gap in its events from ledger ${a} to ${b}`, `${a}-${b} ${key}`);
  }
  // A gap up to L0, or after L1, leaves the range whole.
  for (const [a, b] of [[90, 100], [201, 210]]) near(pnl(indexer(300, [[a, b]])).vault, 20, `${a}-${b}`);
  assert.equal(pnl(indexer(null)).vault.reason, "Not available: the indexer has not recorded how far its events reach");
  assert.equal(pnl(undefined).proceeds.reason, "Not available: the summary view is not read yet");
  assert.equal(pnl({ status: "error", error: "timeout" }).vault.reason, "Not available: the summary view failed (timeout)");
});

test("15b-L5: a vault with no Blend pool has a short leg of zero; a pool not read yet is a reason", async () => {
  const { lib } = chain();
  const none = lib.vaultPnl(INDEXED, { ...CTX, pool: null });
  for (const key of ["proceeds", "buyBack", "interest", "openShort"]) near(none[key], 0, key);
  assert.equal(lib.vaultPnl(INDEXED, { ...CTX, pool: undefined }).interest.reason, "Not available: the vault's Blend pool is not read yet");
  // The desk hands over the pool as read: none given is not read yet, not a vault without a pool.
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const page = textOf(renderToStaticMarkup(React.createElement(mod.IndexedVault, { indexed: INDEXED, client: chain().client })));
  assert.ok(page.includes("Short · proceeds Not available: the vault's Blend pool is not read yet"), page);
  // The live metrics name the pool only once config() is read: undefined before, null when the vault has none.
  assert.equal((await chain().client.readMetrics()).pool, undefined);
  const config = { ledger: 109, value: { assets: [], pool: null, max_price_age: 600n } };
  assert.equal((await chain({ views: { "vault.config": config } }).client.readMetrics()).pool, null);
});

test("the S13 split gives up on a borrowing call that both sells and buys XLM", () => {
  const { lib } = chain();
  const both = [{ ...FILLS[0], transfers: [...FILLS[0].transfers, transfer(XLM, PAIR, TESTNET.vault, "10")] }, FILLS[1]];
  const pnl = lib.vaultPnl({ ...INDEXED, fills: view({ fills: both }) }, CTX);
  for (const key of ["proceeds", "buyBack", "interest", "openShort"])
    assert.equal(pnl[key].reason, `Not available: the execute ${"a".repeat(64)} swaps other assets in the same call, so its USDC cannot be split between the short and the long book`, key);
});

test("a full page of events whose oldest is at L0 itself reaches back to L0", () => {
  const { lib } = chain();
  const page = Array.from({ length: 1000 }, () => ({ ledger: 100, kind: "deposit", contract: TESTNET.vault, data: { assets: "1" } }));
  near(lib.vaultPnl({ ...INDEXED, flows: view({ events: page }) }, CTX).vault, 510, "vault");
});

test("a close time is the asked ledger's: another ledger in the RPC's answer is a reason", async () => {
  assert.deepEqual((await chain({ views: shortViews(), closeTimes: { 109: { sequence: 110 } } }).client.readMetrics()).health,
    { ok: false, reason: "Not available: the close time of ledger 109 is not in the RPC's history" });
});

test("15b-L3: a max_withdraw the keeper read as 0 is shown with the keeper's code", () => {
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const line = (report) => textOf(renderToStaticMarkup(React.createElement(mod.WithdrawReportStatus, { report, net: TESTNET }))).trim();
  assert.equal(line({ status: "accepted", id: 17, amount: "500000000", serving_up_to: "400000000", max_withdraw: "0", max_withdraw_reason: "vault:Pricing", ledger: null }),
    "Reported to the keeper (request 17): it frees USDC for up to 40 USDC; max withdraw now 0 USDC, read as 0 by the keeper (vault:Pricing). This page checks again every 60 seconds.");
});

test("15b-L4 and L6: a wallet blocked by the network check is told so; a signature is sent only as padded standard base64", async () => {
  const key = sdk.Keypair.random(), owner = key.publicKey();
  // Lobstr does not answer getNetwork, so the network check blocks it before it signs: its own sentence is shown.
  const blocked = `Could not read the wallet's network (Lobstr does not support the "getNetwork" function); signing is blocked.`;
  const lobstr = chain({ signMessage: async () => { throw new Error(blocked); } });
  await assert.rejects(lobstr.client.reportWithdraw(owner, 300000000n), { message: blocked });
  // An unpadded or wrapped signature is verified, then sent re-encoded as the service accepts it (design.md 2.0).
  for (const form of [(b64) => b64.replace(/=+$/, ""), (b64) => `${b64.slice(0, 40)}\n${b64.slice(40)}`]) {
    const sent = [];
    const { client } = chain({ quant: async (path, body) => { sent.push(body); return { status: "accepted", id: 1 }; },
      signMessage: async (m) => form(Buffer.from(key.signMessage(m)).toString("base64")) });
    await client.reportWithdraw(owner, 300000000n);
    assert.match(sent[0].signature, /^[A-Za-z0-9+/]{86}==$/);
    assert.ok(key.verifyMessage(chain().lib.reportMessage({ network: "testnet", vault: TESTNET.vault, owner, amount: 300000000n, expires: sent[0].expires, nonce: sent[0].nonce }), Buffer.from(sent[0].signature, "base64")));
  }
  // A signature that is not 64 bytes does not verify, even when its first 64 bytes do.
  const sent = [];
  const { client } = chain({ quant: async (path, body) => { sent.push(body); return {}; },
    signMessage: async (m) => Buffer.concat([Buffer.from(key.signMessage(m)), Buffer.from([0])]).toString("base64") });
  await assert.rejects(client.reportWithdraw(owner, 300000000n), { message: chain().lib.REPORT_WALLET.mismatch });
  assert.equal(sent.length, 0);
});

test("N-b: the report button is disabled while the wallet's prompt is open", () => {
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const form = (reporting) => mod.AmountForm({ client: { net: TESTNET, preview: async () => 0n, vaultError: String }, kind: "withdraw", max: 0n, initial: "30", onSubmit() {}, onReport() {}, reporting });
  const button = (node) => find(node, (n) => n.type === "button" && textIn(n).startsWith("Sign and ask the keeper"));
  assert.equal(button(form(true)).props.disabled, true);
  assert.equal(button(form(false)).props.disabled, false);
});

test("15b-L2 on the page: a figure not read shows its reason beside the balance, which stays", () => {
  const position = { shares: 5n * 10n ** 12n, value: null, maxWithdraw: null, maxWithdrawReason: "Not available: Failed to fetch", liquid: null, paused: null, ledger: 11,
    reasons: { value: "Not available: Failed to fetch", liquid: "Not available: timeout", paused: "Not available: 503" } };
  const page = textOf(desk(vaults, TESTNET, { seed: { 0: ACCOUNT, 1: position } }).html("testnet"));
  assert.ok(page.includes("Vault shares 5 shares"), page);
  assert.ok(page.includes("Share value — convert_to_assets(balance) · Not available: Failed to fetch"), page);
  assert.ok(page.includes("while a short is open · Not available: Failed to fetch") && !page.includes("Max withdraw read as 0: Not available"), page);
  assert.ok(page.includes("Vault liquid USDC — liquid_assets() · Not available: timeout") && page.includes("Deposits — state().paused · Not available: 503"), page);
});

test("D9-12: each live figure carries its ledger and its age; the PnL its history view's age", () => {
  const { lib, client } = chain();
  const m = { nav: { ok: true, value: 25000000000n, ledger: 101 }, supply: { ok: false, reason: "Not available: no total_supply() view" } };
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: m, net: TESTNET, assetSymbol: client.assetSymbol, readAt: Date.now() - 30000 })));
  // The figures read at the heading's ledger take its ledger and age; a figure not read has only its reason.
  assert.match(html, /Live metrics · Stellar testnet contracts · ledger 101 · read (29|30|31) s ago · every 60 s NAV 2500 USDC total_assets\(\) Share price/);
  assert.ok(html.includes("Share supply Not available: no total_supply() view total_supply() Collateral"), html);
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const history = { ...INDEXED.history, as_of: "2026-12-10T10:00:00+00:00", age_seconds: 600 };
  const pnl = textOf(renderToStaticMarkup(React.createElement(mod.PnlPanel, { indexed: { ...INDEXED, history }, client, pool: POOL })));
  assert.ok(pnl.includes("PnL · specification 13, over the indexed history window Fresh · indexed as of 2026-12-10T10:00:00+00:00 · 10 min old"), pnl);
});

test("the adapter's upgrade line follows the vault's lock; the notice's reserve sentence shows where the vault holds USTRY", async () => {
  const locked = chain({ ...schema2, net: WITH_ADAPTER });
  const lockedHtml = textOf(renderToStaticMarkup(React.createElement(live(locked.lib).ContractStatus, { status: await locked.client.readStatus(), net: WITH_ADAPTER })));
  assert.ok(lockedHtml.includes("Upgrade authority None: the vault is locked, so the adapter can no longer be upgraded · ledger 7000001"), lockedHtml);
  assert.ok(!lockedHtml.includes("Audit underway") && lockedHtml.includes("Notice to depositors"));
  const open = chain({ ...schema1, views: { ...schema1.views, "adapter.vault": { value: TESTNET.vault, ledger: 6176613 }, "adapter.parent": { value: PARENT, ledger: 6176613 } },
    code: { ...schema1.code, adapter: { hash: ADAPTER_HASH, ledger: 6176613 } }, net: WITH_ADAPTER });
  const openHtml = textOf(renderToStaticMarkup(React.createElement(live(open.lib).ContractStatus, { status: await open.client.readStatus(), net: WITH_ADAPTER })));
  assert.ok(openHtml.includes("Upgrade authority The vault's upgrade authority, until the vault is locked Read with"), openHtml);
  assert.ok(openHtml.includes("⚠ Audit underway"));
  // Testnet holds the stand-in tRESERVE, not USTRY: the sentence is not shown there.
  assert.ok(!openHtml.includes("USTRY's issuer"));
  const withUstry = { ...WITH_ADAPTER, assets: { ...WITH_ADAPTER.assets, USTRY: { address: "C", symbol: "USTRY", kind: "Reserve", decimals: 7 } } };
  const ustryHtml = textOf(renderToStaticMarkup(React.createElement(live(open.lib).ContractStatus, { status: null, net: withUstry })));
  assert.ok(ustryHtml.includes("Notice to depositors · The vault holds USTRY. USTRY's issuer can freeze and claw back the vault's USTRY balance."), ustryHtml);
  // The sentence is the notice's own (etesia-vault docs/depositor-notice.md), when the vault repository sits beside the Builder.
  const notice = [path.join(root, "../etesia-vault"), path.join(root, "../../etesia-vault")].map(dir => path.join(dir, "docs/depositor-notice.md")).find(fs.existsSync);
  if (notice) assert.ok(fs.readFileSync(notice, "utf8").includes(open.lib.DEPOSITOR_NOTICE.reserve));
});
