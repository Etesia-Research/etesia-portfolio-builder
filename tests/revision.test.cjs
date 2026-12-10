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
const network = load("lib/network.ts", { "@/data/testnet-manifest.json": testnetManifest });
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
function chain({ views = {}, code = {}, net = TESTNET, quant = async () => ({}) } = {}) {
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
  }
  const lib = load("lib/vault.ts", {
    "@stellar/stellar-sdk": { ...sdk, Contract, scValToNative: (v) => v && typeof v === "object" && "__native" in v ? v.__native : sdk.scValToNative(v), rpc: { ...sdk.rpc, Server } },
    "@/lib/network": network,
    "@/components/stellar/walletKit": { signTx: async () => { throw new Error("not used"); } },
    "@/lib/quant": { quantRequest: quant },
  });
  return { lib, client: lib.vaultClient(net), calls };
}
const live = (lib) => load("components/VaultLive.jsx", { "@/lib/vault": lib });
const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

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

test("the manifest's pricing contract and adapter reach the network config; a manifest without an adapter has none", () => {
  assert.equal(TESTNET.pricing, testnetManifest.provider.id);
  assert.equal(TESTNET.adapter, null);
  const endpoints = { ...TESTNET };
  assert.equal(network.vaultNetwork({ ...testnetManifest, adapter: { id: ADAPTER } }, endpoints).adapter, ADAPTER);
});

test("status panel, schema 1 unlocked: each contract's code is read back from its instance, Upgradable, its authority and schema, no adapter, and the warning shows", async () => {
  const { lib, client } = chain(schema1);
  const status = await client.readStatus();
  assert.deepEqual(status.vault.code, { ok: true, value: { kind: "wasm", hash: VAULT_HASH }, ledger: 6176613 });
  assert.deepEqual(status.pricing.code, { ok: true, value: { kind: "wasm", hash: PRICING_HASH }, ledger: 6176613 });
  assert.deepEqual([status.vault.schema.value, status.pricing.schema.value, status.adapter], [1, 1, null]);
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).ContractStatus, { status, net: TESTNET })));
  assert.ok(html.includes(`installed code WASM ${VAULT_HASH} · ledger 6176613`), html);
  assert.ok(html.includes(`installed code WASM ${PRICING_HASH} · ledger 6176613`));
  assert.ok(html.includes("Vault · upgradable or locked Upgradable locked() · ledger 6176613"));
  assert.ok(html.includes("Pricing · upgradable or locked Upgradable"));
  assert.ok(html.includes(`Vault · upgrade authority ${AUTHORITY}`) && html.includes("Vault · schema version 1 schema_version() · ledger 6176613"));
  assert.ok(html.includes(`No adapter on ${TESTNET.label}`));
  assert.ok(html.includes("every 60 seconds"));
  assert.equal(lib.auditWarningShown(status), true);
});

test("status panel, schema 2 locked: other hashes read back, Locked, the adapter's vault and DeFindex vault, and the warning is gone", async () => {
  const { lib, client } = chain({ ...schema2, net: WITH_ADAPTER });
  const status = await client.readStatus();
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).ContractStatus, { status, net: WITH_ADAPTER })));
  for (const hash of [NEW_VAULT_HASH, NEW_PRICING_HASH, ADAPTER_HASH]) assert.ok(html.includes(`WASM ${hash}`), hash);
  assert.ok(!html.includes(VAULT_HASH) && !html.includes(PRICING_HASH));
  assert.ok(html.includes("Vault · upgradable or locked Locked locked() · ledger 7000001") && html.includes("Pricing · upgradable or locked Locked locked() · ledger 7000002"));
  assert.ok(html.includes("Vault · schema version 2") && html.includes("Pricing · schema version 2"));
  assert.ok(html.includes(`Adapter · vault ${TESTNET.vault} vault() · ledger 7000003`) && html.includes(`Adapter · DeFindex vault ${PARENT}`));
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
  assert.ok(html.includes("Pricing · upgradable or locked Not available: the deployed code has no locked() view"));
  assert.ok(html.includes("External reference, not a WASM hash"));
  assert.ok(html.includes("Adapter · DeFindex vault Not bound to a DeFindex vault yet"));
  assert.ok(html.includes(`installed code Not available: no contract instance at ${ADAPTER} on ${TESTNET.label}`), html);
  assert.ok(!/Upgradable|Locked/.test(html.split("Pricing · upgradable or locked")[1].split("Pricing · upgrade authority")[0]));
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
  const m = await client.readMetrics(NOW);
  assert.deepEqual([m.nav, m.pps, m.supply].map(r => [r.value, r.ledger]), [[25000000000n, 101], [1002000000000n, 102], [24950099800399201n, 103]]);
  // The price per share is convert_to_assets of one whole share (10^17 units at 12 decimals).
  assert.deepEqual(calls.find(c => c.fn === "convert_to_assets").args, [10n ** 17n]);
  assert.deepEqual([m.collateral.value, m.collateral.ledger], [100000000000n, 104]);
  assert.deepEqual(m.debts.value, [{ asset: XLM, amount: 722000000000n }]);
  // The short is the XLM debt, valued at the mark: 72,200 XLM × 0.1 = 7,220 USDC.
  assert.deepEqual(m.short, { ok: true, value: { amount: 722000000000n, value: 72200000000n, markLedger: 106 }, ledger: 104 });
  assert.deepEqual(m.health, { ok: true, value: { collateral: 95000000000n, debt: 76000000000n, floorBps: 11000 }, ledger: 109 });
  assert.equal(lib.METRICS_REFRESH_SECONDS, 60);
  const html = textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics: m, net: TESTNET, assetSymbol: client.assetSymbol })));
  assert.ok(html.includes(`Live metrics · read from the ${TESTNET.label} contracts every 60 seconds`));
  assert.ok(html.includes("NAV 2500 USDC total_assets() · ledger 101"), html);
  assert.ok(html.includes("Share price 1.002 USDC convert_to_assets(one share), after pending fees · ledger 102"));
  assert.ok(html.includes("Share supply 24950.099800399201 shares total_supply() · ledger 103"));
  assert.ok(html.includes("Collateral 10000 USDC USDC collateral in the Blend pool, holdings() · ledger 104"));
  assert.ok(html.includes("Debt 72200 XLM debt in the Blend pool, holdings() · ledger 104"));
  assert.ok(html.includes("Short size 72200 XLM ≈ 7220 USDC (mark at ledger 106)"));
  assert.ok(html.includes("Health factor 1.2500 · floor 1.1000 effective collateral ÷ effective debt on the Blend pool's oracle · ledger 109"));
  assert.ok(html.includes("Holdings USDC 500 · 0 · 10000 · 0 | XLM 0 · 0 · 0 · 72200"));
});

test("with no debt open, the short and the health factor say so; a missing view leaves its figures not available, never zero", async () => {
  const { lib, client } = chain({ views: shortViews({ "pool.get_positions": { value: { collateral: {}, liabilities: {}, supply: { 0: 5n } }, ledger: 107 },
    "vault.holdings": { value: [{ asset: USDC, spot: 5000000000n, supply: 5n, collateral: 0n, debt: 0n }], ledger: 104 } }) });
  const m = await client.readMetrics(NOW);
  assert.deepEqual([m.health.value, m.short.value.amount, m.debts.value], ["no-debt", 0n, []]);
  const render = (metrics) => textOf(renderToStaticMarkup(React.createElement(live(lib).LiveMetrics, { metrics, net: TESTNET, assetSymbol: client.assetSymbol })));
  const none = render(m);
  assert.ok(none.includes("Short size No short open") && none.includes("Health factor No debt open") && none.includes("Debt None"));
  // A vault without a pool: no debt can be open.
  const nopool = chain({ views: shortViews({ "vault.config": { value: { ...CONFIG, pool: null }, ledger: 105 } }) });
  assert.equal((await nopool.client.readMetrics(NOW)).health.value, "no-debt");
  // A deployment without holdings(): the figures read from it are not available.
  const old = chain({ views: shortViews({ "vault.holdings": undefined }) });
  const missing = await old.client.readMetrics(NOW);
  for (const key of ["holdings", "collateral", "debts", "short"]) assert.deepEqual(missing[key], { ok: false, reason: "Not available: the deployed code has no holdings() view" }, key);
  const html = render(missing);
  assert.ok(html.includes("Collateral Not available: the deployed code has no holdings() view") && html.includes("Short size Not available"));
  assert.ok(!/Collateral 0 USDC|No short open|Debt None/.test(html));
  assert.ok(html.includes("NAV 2500 USDC"));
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
  assert.deepEqual((await stale.client.readMetrics(NOW)).health, { ok: false, reason: "Not available: the Blend pool's oracle has no usable price for a position the vault holds" });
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
  const useState = (init) => { const i = hooks++; return [i in seed && init === null ? seed[i] : typeof init === "function" ? init() : init, () => {}]; };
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
  return { mod, lib, intervals, html: (network) => (hooks = 0, renderToStaticMarkup(React.createElement(mod.default, { slug: "stellar_tf_vault", network }))) };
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
  assert.deepEqual([registry.VAULTS[0].deposits, registry.depositsOpen(mainnet), registry.depositsOpen(TESTNET)], [{ mainnet: false, testnet: true }, false, true]);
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
  assert.ok(page.includes(vaults.VAULTS[0].longShort));
  assert.equal(vaults.VAULTS[0].longShort, "Etesia-TF follows a systematic trend strategy on XLM and AQUA. AQUA is held long only. XLM can be held long, or short: the vault can borrow XLM from one Blend pool against USDC collateral and sell it. Capital outside these positions is held in USTRY and USDC, part of the USDC supplied to Blend. While a short is open, a withdrawal is limited to the maximum shown; the rest is paid once the keeper has freed USDC.");
  // The status is not read yet: the warning shows, inside the deposit column.
  const column = page.split("① Deposit USDC")[1].split("② Partial withdraw")[0];
  assert.ok(column.includes("⚠ Audit underway</strong> The external audit of the Etesia vault contracts is not complete yet."), column);
  assert.ok(!/in.kind/i.test(page));
  for (const dir of ["app", "components", "lib"]) for (const file of fs.readdirSync(path.join(root, dir), { recursive: true }).filter(f => /\.(t|j)sx?$/.test(f)))
    assert.ok(!fs.readFileSync(path.join(root, dir, file), "utf8").includes("redeem_in_kind"), `${dir}/${file}`);
});

test("a withdraw above the maximum shows the maximum and that the rest waits for the keeper", () => {
  const { mod, lib } = desk(vaults, TESTNET);
  const client = { net: TESTNET, preview: async () => 0n, vaultError: String };
  const form = (initial) => textOf(renderToStaticMarkup(React.createElement(mod.AmountForm, { client, kind: "withdraw", max: 250000000n, initial, onSubmit() {} })));
  const above = form("30");
  assert.ok(above.includes("This account can withdraw up to 25 USDC now. The rest waits for the keeper to free USDC in the vault: withdraw the maximum now, and try again later for the rest."), above);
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

test("a withdraw above the maximum is reported to the keeper with the owner and the amount, on the user's request", async () => {
  // The client sends the owner and the amount in USDC base units to the quant route, and reads a report by its id.
  const sent = [];
  const { client } = chain({ quant: async (path, body) => { sent.push({ path, body }); return { status: "accepted", id: 17 }; } });
  const owner = sdk.Keypair.random().publicKey();
  assert.deepEqual(await client.reportWithdraw(owner, 300000000n), { status: "accepted", id: 17 });
  await client.readWithdrawReport(17);
  assert.deepEqual(sent, [{ path: "vaults/flagship/withdraw-reports", body: { owner, amount: "300000000" } }, { path: "vaults/flagship/withdraw-reports/17", body: undefined }]);
  // The form offers the report only for a withdraw above the maximum, and hands over the amount typed.
  const { mod } = desk(vaults, TESTNET, { seed: {} });
  const formClient = { net: TESTNET, preview: async () => 0n, vaultError: String };
  const reported = [];
  const form = (kind, initial) => mod.AmountForm({ client: formClient, kind, max: 250000000n, initial, onSubmit() {}, onReport: (units) => reported.push(units) });
  const button = find(form("withdraw", "30"), (n) => n.type === "button" && textIn(n).startsWith("Ask the keeper"));
  assert.equal(textIn(button), "Ask the keeper to free 30 USDC");
  button.props.onClick();
  assert.deepEqual(reported, [300000000n]);
  for (const [kind, initial] of [["withdraw", "25"], ["deposit", "30"]])
    assert.equal(find(form(kind, initial), (n) => n.type === "button" && textIn(n).startsWith("Ask the keeper")), null, `${kind} ${initial}`);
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
  assert.equal(line({ status: "refused", id: 17, detail: "max_withdraw read 0" }), "The keeper refused the request on its own chain check: max_withdraw read 0.");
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
