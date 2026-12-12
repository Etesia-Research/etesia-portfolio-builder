// D5 allocation on testnet: selectable products, the leg run (order, failures,
// unknown outcomes, the pending-hash guard) and its receipts; mainnet stays simulated until it has a deployment.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const sdk = require("@stellar/stellar-sdk");
const root = path.join(__dirname, "..");

function load(file, imports = {}, globals = {}, append = "") {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8") + append, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: path.basename(file),
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), code)(name => imports[name] ?? require(name), module, module.exports, ...Object.values(globals));
  return module.exports;
}
const network = load("lib/network.ts", { "@/data/testnet-manifest.json": require(path.join(root, "data/testnet-manifest.json")), "@/data/mainnet-manifest.json": require(require("node:path").join(__dirname, "../tests/fixtures/mainnet-draft.json")) });
const { TESTNET } = network;
const vaults = load("lib/vaults.ts", { "@/lib/network": network });
const assets = load("lib/assets.ts");
const execution = load("lib/execution.ts", { "@/lib/network": network, "@/lib/vaults": vaults, "@/lib/assets": assets, "@/lib/quant": {} });
const vaultLib = load("lib/vault.ts", { "@/lib/network": network, "@/lib/quant": {}, "@/components/stellar/walletKit": { signTx: async () => { throw new Error("not used"); } } });
// The quant service's testnet liquidity top-up as prepareRun calls it: each
// call is recorded and answered by liquidity.reply (by default, deep enough).
const liquidity = { calls: [], reply: async () => ({ status: "ready", additions: [] }) };
const quant = { quantRequest: async (endpoint, body) => { liquidity.calls.push({ endpoint, body }); return liquidity.reply(endpoint, body); } };
const panel = load("components/TestnetExecution.jsx", { "@/components/SharesInWallet": load("components/SharesInWallet.jsx"), "@/components/VaultLive": load("components/VaultLive.jsx", { "@/lib/vault": vaultLib }), "@/lib/vault": vaultLib, "@/lib/execution": execution, "@/lib/quant": quant,
  "@/stores/useStellarWalletStore": { __esModule: true, default: () => null } });
// A mainnet network built like tests/vaults.test.cjs builds its mainnet deployment: the testnet manifest
// on the mainnet passphrase with the real mainnet USDC, the Builder's own mainnet entries and Soroswap settings.
const MAINNET_USDC = { contract: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75", issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" };
const fixtureManifest = JSON.parse(JSON.stringify(require(path.join(root, "data/testnet-manifest.json"))).replaceAll(TESTNET.usdc.contract, MAINNET_USDC.contract).replaceAll(TESTNET.usdc.issuer, MAINNET_USDC.issuer));
const MAINNET_NET = network.vaultNetwork({ ...fixtureManifest, passphrase: network.MAINNET.passphrase, network_epoch: "mainnet-fixture" },
  { ...network.MAINNET, wallets: ["Freighter", "xBull"], rpcUrl: "https://rpc.mainnet.example", explorerUrl: "https://stellar.expert/explorer/public", faucetUrl: null, indexer: "vaults/mainnet-fixture", soroswap: network.OWN_MAINNET.soroswap },
  { xlm: "XLM", ...network.OWN_MAINNET.markets }, network.OWN_MAINNET.assets);
// The registry once Etesia-TF is deployed on mainnet (configuration only), with MAINNET_NET as that deployment.
const LIVE = { ...vaults, VAULTS: vaults.VAULTS.map(v => ({ ...v, networks: { ...v.networks, mainnet: MAINNET_NET } })) };

function nodes(node) {
  if (node == null || typeof node === "boolean") return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  return [node, ...nodes(node.props?.children)];
}
const text = (node) => nodes(node).filter((part) => typeof part === "string" || typeof part === "number").join("");

// ---------- Builder: selectable products ----------

function builder(state = [], calls = { init: [] }, registry = vaults) {
  const store = { address: "GOWNER", connected: true, byTk: {}, lastUpdated: 1, error: null, networkError: null, set: () => {} };
  const values = [];
  const effects = [];
  const TestnetExecution = () => null;
  const ExecutionSimulation = load("components/ExecutionSimulation.jsx", { "@/lib/execution": { executionQuotes: () => new Promise(() => {}), tokenUnits: String } }).default;
  const mod = load("components/PortfolioBuilder.jsx", {
    react: { ...React, useRef: () => ({ current: null }), useMemo: (fn) => fn(), useEffect: (fn) => effects.push(fn),
      useState: (value) => { const i = values.length; values.push(i in state ? state[i] : typeof value === "function" ? value() : value);
        return [values[i], (next) => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; } },
    "next/dynamic": () => () => null,
    "@/components/AllocationSimulation": () => null,
    "@/components/ExecutionSimulation": { __esModule: true, default: ExecutionSimulation },
    "@/components/TestnetExecution": { __esModule: true, default: TestnetExecution, valueSources: panel.valueSources },
    "@/components/NetworkSwitch": { __esModule: true, default: () => null },
    "@/stores/useStellarWalletStore": (sel) => sel(store),
    "@/stores/useBalanceStore": (sel) => sel(store),
    "@/stores/usePriceStore": (sel) => sel({ bySymbol: {}, set: () => {} }),
    "@/components/stellar/walletKit": { initWalletKit: (config) => calls.init.push(config), connectWallet() {}, disconnectWallet() {} },
    "@/lib/network": network, "@/lib/vaults": registry, "@/lib/vault": vaultLib,
    "@/lib/execution": registry === vaults ? execution : load("lib/execution.ts", { "@/lib/network": network, "@/lib/vaults": registry, "@/lib/assets": assets, "@/lib/quant": {} }),
    "@/lib/prices": { referenceValue: () => null, fundingValue: () => null },
    "@/lib/quant": { fetchUniverse: () => new Promise(() => {}), quantRequest: () => new Promise(() => {}) },
    "@/lib/balances": { fetchHoldings: () => new Promise(() => {}) },
  }, { window: { location: { search: "" }, history: { replaceState() {} } } }, "\nexport { CoinCard, CashReservePanel, AllocStage, ConnectScreen, Sidecar };");
  return { ...mod, values, effects, TestnetExecution, ExecutionSimulation, render: () => { values.length = 0; effects.length = 0; return mod.default(); } };
}
const PRODUCTS = ["xlm", "etesia-tf", "aqua", "eth", "btc", "shx"].map(id => ({ id, tk: id.toUpperCase(), name: id, marketCap: {}, mcap: 1e6, sharpe: 1, analytics: null, allocationSupported: true }));
const card = (h, coin, network) => h.CoinCard({ coin, network, selected: false, hasBasket: false, onToggle() {}, maxMcap: 1e9 });
const button = (tree) => nodes(tree).find(n => n.type === "button");

test("on testnet, AQUA, ETH, BTC, SHX and EURC are disabled with the reason; XLM, ETESIA-TF, USDC and USTRY (the tRESERVE stand-in) are enabled", () => {
  const h = builder();
  for (const coin of PRODUCTS) {
    const tree = card(h, coin, "testnet");
    const selectable = ["xlm", "etesia-tf"].includes(coin.id);
    assert.equal(button(tree).props.disabled, !selectable, coin.tk);
    assert.equal(text(tree).includes(`Not selectable on testnet · no Soroswap testnet market for ${coin.tk}`), !selectable, coin.tk);
  }
  const reserves = h.CashReservePanel({ network: "testnet", selected: ["ustry"], onChange() {}, supported: ["usdc", "eurc", "ustry"],
    coins: ["usdc", "eurc", "ustry"].map(id => ({ id, tk: id.toUpperCase() })) });
  const inputs = nodes(reserves).filter(n => n.type === "input");
  assert.deepEqual(inputs.map(n => n.props.disabled), [false, true, false]);
  assert.match(text(reserves), /EURC.*Not selectable on testnet · no Soroswap testnet market for EURC/);
  assert.ok(text(reserves).includes(`USTRY stand-in on testnet: Etesia-issued tRESERVE ${TESTNET.assets.tRESERVE.address}`));
});

test("on mainnet every card and reserve keeps today's state", () => {
  const h = builder();
  for (const coin of PRODUCTS) {
    const tree = card(h, coin, "mainnet");
    assert.equal(button(tree).props.disabled, false, coin.tk);
    assert.ok(!/Not selectable|testnet/i.test(text(tree)), coin.tk);
  }
  const reserves = h.CashReservePanel({ selected: ["ustry"], onChange() {}, supported: ["usdc", "eurc", "ustry"], coins: ["usdc", "eurc", "ustry"].map(id => ({ id, tk: id.toUpperCase() })) });
  assert.deepEqual(nodes(reserves).filter(n => n.type === "input").map(n => n.props.disabled), [false, false, false]);
  assert.ok(!/stand-in|Not selectable/.test(text(reserves)));
});

test("switching to testnet drops products and reserves without a testnet market, and their cards ignore clicks", () => {
  const state = [];
  state[0] = ["AQUA", "XLM", "ETESIA-TF"];
  state[5] = PRODUCTS;
  state[13] = ["eurc", "ustry"];
  const h = builder(state);
  const tree = h.render();
  const masthead = nodes(tree).find(n => n.props?.onNetwork);
  masthead.props.onNetwork("testnet");
  assert.deepEqual(h.values[0], ["XLM", "ETESIA-TF"]);
  assert.deepEqual(h.values[13], ["ustry"]);
  const testnet = builder([...h.values]);
  const aqua = nodes(testnet.render()).find(n => n.props?.coin?.id === "aqua");
  aqua.props.onToggle();
  assert.deepEqual(testnet.values[0], ["XLM", "ETESIA-TF"]);
});

test("the working basket labels the vault with the active network's deployment, as its card does", () => {
  const h = builder();
  const coins = [{ id: "etesia-tf", tk: "ETESIA-TF", name: "Etesia TF Vault", simulated: true }, { id: "xlm", tk: "XLM", name: "Stellar Lumens" }, { id: "aqua", tk: "AQUA", name: "Aquarius", simulated: true }];
  const basket = (network) => text(h.Sidecar({ basket: ["ETESIA-TF", "XLM", "AQUA"], coins, network, analytics: null, analyticsLoading: false, removeFromBasket() {} }));
  assert.ok(basket("testnet").includes(`Testnet vault · ${TESTNET.epoch}`));
  assert.ok(basket("mainnet").includes("Mainnet vault not deployed yet"));
  for (const network of ["testnet", "mainnet"]) {
    assert.equal(basket(network).match(/Under construction · simulated/g)?.length, 1, network); // AQUA only
    assert.ok(basket(network).includes("Stellar Lumens"), network);
  }
  assert.ok(text(card(h, PRODUCTS[1], "testnet")).includes(`Testnet vault · ${TESTNET.epoch}`));
});

// The selected sources of an allocation and their valuation (USDC units).
const usdcSource = (quantity) => ({ sources: [{ symbol: "USDC", percent: 100, quantity }], valuation: { USDC: { quantity, value: quantity, minOut: quantity } } });
const ALLOCATED = { requested_assets: ["xlm", "etesia-tf"], owner: "GOWNER", generated_at: "2026-11-12T00:00:00Z", model_version: "m", market_data_as_of: "2026-11-11T00:00:00Z", portfolio_value_usdc: 100,
  positions: { "etesia-tf": { allocation_fraction: .8185, notional_usdc: 81.85, quantity: 81.8, mark_usdc: 1 }, xlm: { allocation_fraction: .1315, notional_usdc: 13.15, quantity: 89.3, mark_usdc: .147 },
    ustry: { allocation_fraction: 0, notional_usdc: 0, quantity: 0, mark_usdc: 1 }, usdc: { allocation_fraction: .025, notional_usdc: 2.5, quantity: 2.5, mark_usdc: 1 }, xlm_buffer: { allocation_fraction: .025, notional_usdc: 2.5, quantity: 17, mark_usdc: .147 } },
  parameters: { builder: { annual_volatility_budget: .25 }, cash_reserves: ["ustry"] }, allocated_sleeve_volatility: .1655883689913353,
  binding_constraints: ["gross_allocation_cap"], diagnostics: [], ...usdcSource(1000000000n), usdcUsd: 1 };

test("a selected reserve left empty by the gross allocation cap is explained, with the budget that keeps one", () => {
  const h = builder();
  const note = (allocation) => text(h.AllocStage({ network: "testnet", allocation, coins: [], onReset() {} }));
  assert.ok(note(ALLOCATED).includes("No USTRY reserve: fully invested, the selected products reach 16.56% annual volatility, below the 25.00% budget, so the model invests the 95% maximum and leaves no residual cash for the reserve. A volatility budget below 16.56% keeps a reserve."));
  const funded = { ...ALLOCATED, binding_constraints: ["annual_volatility_budget"], allocated_sleeve_volatility: .1 };
  assert.ok(!note(funded).includes("No USTRY reserve"));
  assert.ok(note({ ...ALLOCATED, parameters: { ...ALLOCATED.parameters, cash_reserves: ["usdc", "ustry"] } }).includes("No USDC and USTRY reserve"));
});

test("once every testnet leg is executed, sections 02–04 unlock, input changes keep section 05, and only the account or network clears it", () => {
  const state = [];
  state[3] = "allocated"; state[4] = ALLOCATED; state[16] = "testnet";
  const h = builder(state);
  const locked = (tree) => nodes(tree).some(n => n.props?.className === "locked");
  let tree = h.render();
  assert.ok(locked(tree), "inputs locked while the allocation runs");
  const invalidate = (b) => b.effects.find(fn => fn.toString().includes("buildRequest.current?.abort();") && fn.toString().includes("executed"))();
  nodes(tree).find(n => n.props?.onExecuted).props.onExecuted();
  assert.equal(h.values[3], "executed");
  const after = builder([...h.values]);
  tree = after.render();
  assert.ok(!locked(tree), "inputs unlocked after every leg executed");
  assert.equal(nodes(tree).find(n => n.props?.onExecuted)?.props.allocation, ALLOCATED, "section 05 and its receipts stay");
  invalidate(after);
  assert.deepEqual([after.values[3], after.values[4]], ["executed", ALLOCATED], "an input change keeps section 05");
  // Before execution, an input change still clears the allocation.
  invalidate(h);
  assert.deepEqual([h.values[3], h.values[4]], ["select", null]);
  // The account and network effect clears an executed allocation too.
  after.effects.find(fn => fn.toString().includes("setOnchain(null)"))()(); // run, then clean up its refresh interval
  assert.deepEqual([after.values[3], after.values[4]], ["select", null]);
});

// ---------- Leg run ----------

const OWNER = sdk.Keypair.random().publicKey();
const ACCOUNT = { funded: true, trustline: true, balance: "1000.0000000", xlm: "100.0000000", subentries: 1, lines: { USDC: "1000.0000000" } };
const ALLOCATION = { owner: OWNER, generated_at: "2026-11-11T12:00:00Z", ...usdcSource(200000000n),
  positions: Object.fromEntries(Object.entries({ xlm: .3, xlm_buffer: .025, "etesia-tf": .35, ustry: .3, usdc: .025 }).map(([id, f]) => [id, { allocation_fraction: f }])) };
const POSITION = { shares: 0n, value: 0n, maxWithdraw: 0n, liquid: 0n, paused: false };
const symbolOf = (contract) => [...Object.values(TESTNET.assets), ...Object.values(MAINNET_NET.assets)].find(a => a.address === contract).symbol;
// A scripted client: each signing call reports its envelope, then confirms, fails or ends unknown.
// quote(amountIn, from, to) is a quote's expected output (twice the input by default); quoted lists the quotes asked;
// accepts lists the hook each swap was given for its signing quote.
function client({ outcomes = {}, checks = [], account = ACCOUNT, noQuote = [], limited = [], position = POSITION, quote = (amountIn) => amountIn * 2n, net = TESTNET } = {}) {
  const log = [], quoted = [], accepts = [];
  let n = 0;
  const sign = (name, onSigned) => {
    const signed = { hash: String(++n).repeat(64).slice(0, 64), maxTime: 1000 };
    log.push(name);
    onSigned(signed);
    const outcome = outcomes[name];
    if (outcome === "fail") throw new Error(`${name} failed onchain; only the fee was charged.`);
    if (outcome === "unknown") throw Object.assign(new Error(`Transaction ${signed.hash} outcome unknown`), { unknown: signed });
    return { action: name, hash: signed.hash, ledger: 50 + n, returned: `${n} units` };
  };
  return { log, quoted, accepts, net, SHARES: vaultLib.vaultClient(TESTNET).SHARES, swapReturns: (p) => ({ decimals: 7, unit: symbolOf(p.at(-1)) }),
    vaultError: (err) => err.message, readUsdcLine: async () => account,
    quoteSwap: async (amountIn, p) => { log.push(`quote ${p.map(symbolOf).join("→")}`);
      if (noQuote.includes(symbolOf(p.at(-1)))) throw Object.assign(new Error(`No Soroswap testnet quote for ${p.map(symbolOf).join(" → ")}: Soroswap API 400: No path found`), { noPath: true });
      if (limited.includes(symbolOf(p.at(-1)))) throw Object.assign(new Error(`No Soroswap testnet quote for ${p.map(symbolOf).join(" → ")}: The Soroswap API rate limit was reached. Try again in 1 seconds.`), { noPath: false });
      const amountOut = quote(amountIn, symbolOf(p[0]), symbolOf(p.at(-1)));
      quoted.push([amountIn, symbolOf(p[0]), symbolOf(p.at(-1))]);
      return { amountOut, minOut: amountOut * 9950n / 10000n, quote: {} }; },
    preview: async () => 1000000000000n,
    // lib/vault.ts quotes and builds through the Soroswap API inside swapExactIn (tests/vault.test.cjs).
    swapExactIn: async (owner, amountIn, p, onSigned, floor, accept) => { log.push({ amountIn, floor, to: owner }); accepts.push(accept);
      if (outcomes[`swap ${symbolOf(p.at(-1))}`] === "unquoted") throw Object.assign(new Error(`No Soroswap testnet quote for ${p.map(symbolOf).join(" → ")}: No path found`), { unquoted: true });
      return sign(`swap ${symbolOf(p.at(-1))}`, onSigned); },
    addUsdcTrustline: async (owner, symbol, onSigned) => sign(`trustline ${symbol}`, onSigned),
    deposit: async (owner, amount, onSigned) => sign(`deposit ${amount}`, onSigned),
    withdraw: async (owner, amount, onSigned) => sign(`withdraw ${amount}`, onSigned),
    exitAll: async (owner, onSigned) => sign("redeem all", onSigned),
    readPosition: async () => { log.push("position"); return position; },
    checkTransaction: async (record) => { log.push(`check ${record.hash}`); return checks.shift(); } };
}
function memoryStorage(initial = {}) {
  const data = { "etesia.builder.pending": JSON.stringify(initial) };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
}
async function run(c, states = {}, store = panel.pendingStore(() => memoryStorage()), active, allocation = ALLOCATION) {
  const { legs } = execution.testnetLegs(allocation, TESTNET);
  const updates = [];
  const result = await panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs, states, store, active,
    update: (key, state) => { updates.push([key, state.status]); states[key] = state; } });
  return { legs, states, updates, result, store };
}
const signedCalls = (c) => c.log.filter(e => typeof e === "string" && !e.startsWith("quote") && !e.startsWith("check") && e !== "position");

test("legs run in order, each swap quoted before the run and executed through the API swap with no floor, then the deposit", async () => {
  const c = client();
  const { states, result, store } = await run(c);
  assert.equal(result, true);
  assert.deepEqual(signedCalls(c), ["trustline tRESERVE", "swap XLM", "swap tRESERVE", "deposit 7"]);
  const quoteIndex = c.log.indexOf("quote USDC→XLM"), swap = c.log.find(e => e.amountIn === 65000000n);
  assert.ok(quoteIndex >= 0 && quoteIndex < c.log.indexOf(swap));
  // swapExactIn quotes again and builds right before the signature; only the funding swap has a floor,
  // and every swap carries the hook that holds its signing quote to the price-impact limit.
  assert.deepEqual(swap, { amountIn: 65000000n, floor: 0n, to: OWNER });
  assert.deepEqual(c.accepts.map(a => typeof a), ["function", "function"]);
  assert.ok(Object.values(states).every(s => s.status === "confirmed"));
  // Confirmed legs stay stored with their receipts, so a reload does not forget them.
  assert.deepEqual(store.list(OWNER).map(r => [r.leg, r.outcome.status, r.outcome.receipt.hash]), Object.entries(states).map(([key, s]) => [key, "SUCCESS", s.receipt.hash]));
});

test("a swap without a live quote is not executed, nor its trustline, and the other legs and the deposit still run", async () => {
  const c = client({ noQuote: ["tRESERVE"] });
  const { states, result } = await run(c);
  assert.equal(result, true);
  assert.deepEqual(signedCalls(c), ["swap XLM", "deposit 7"]);
  assert.deepEqual([states["trustline:tRESERVE"].status, states["swap:tRESERVE"].status], ["unavailable", "unavailable"]);
  assert.match(states["swap:tRESERVE"].error, /No Soroswap testnet quote for USDC → tRESERVE/);
  assert.equal(states["vault:etesia-tf"].status, "confirmed");
  const html = render({ plan: planFor({ "swap:tRESERVE": { error: "No Soroswap testnet quote" } }), states });
  assert.ok(html.includes("Not executed · No Soroswap testnet quote for USDC → tRESERVE") && html.includes("A buy the Soroswap API finds no path for is not executed"));
  assert.ok(html.includes("Continue with the remaining legs") && !runButton(html)[1]);
});

test("a quote that fails for any reason but No path found (rate limit, outage, missing key) stops the run before anything is signed", async () => {
  const c = client({ limited: ["tRESERVE"] });
  const states = {};
  const { legs } = execution.testnetLegs(ALLOCATION, TESTNET);
  await assert.rejects(panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs, states, store: null, update: (key, state) => { states[key] = state; } }),
    /rate limit was reached\. Try again in 1 seconds\. Nothing was signed; run again once the Soroswap API answers\./);
  assert.deepEqual([signedCalls(c), states], [[], {}]);
});

// An XLM source of 100 XLM valued at 20 USDC (minimum 19.9): it sells 67.5 XLM, the XLM above its 32.5% target.
const XLM_SOURCE = { ...ALLOCATION, sources: [{ symbol: "XLM", percent: 100, quantity: 1000000000n }], valuation: { XLM: { quantity: 1000000000n, value: 200000000n, minOut: 199000000n } } };

test("a buy whose quote fails at signing is not executed, while a sell's failure stops the run before the buys", async () => {
  const c = client({ outcomes: { "swap tRESERVE": "unquoted" } });
  const { states, result } = await run(c);
  assert.equal(result, true);
  assert.deepEqual([states["swap:tRESERVE"].status, states["vault:etesia-tf"].status], ["unavailable", "confirmed"]);
  assert.match(states["swap:tRESERVE"].error, /No path found/);
  const f = client({ outcomes: { "swap USDC": "unquoted" } });
  const prepared = await panel.prepareRun(f, XLM_SOURCE, TESTNET, null);
  const states2 = {};
  const ok = await panel.runLegs({ client: f, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: prepared.plan.legs, states: states2, store: null,
    update: (key, state) => { states2[key] = state; } });
  assert.equal(ok, false);
  assert.equal(states2["sell:XLM"].status, "failed");
  assert.deepEqual(signedCalls(f), ["trustline tRESERVE"]);
  assert.equal(states2["swap:tRESERVE"], undefined);
});

test("a sell is signed with its share of the valued minimum as its floor; buys have none", async () => {
  const c = client();
  const { legs, states, result } = await run(c, {}, undefined, undefined, XLM_SOURCE);
  assert.equal(result, true);
  const sell = legs.find(l => l.key === "sell:XLM");
  assert.equal(sell.minOut, 199000000n * 675000000n / 1000000000n);
  assert.deepEqual(c.log.filter(e => typeof e === "object").map(e => [e.amountIn, e.floor]), [[675000000n, sell.minOut], [legs.find(l => l.key === "swap:tRESERVE").amountIn, 0n]]);
  assert.deepEqual(signedCalls(c), ["trustline tRESERVE", "swap USDC", "swap tRESERVE", `deposit ${vaultLib.fromUnits(legs.at(-1).amountIn, 7)}`]);
  assert.ok(Object.values(states).every(s => s.status === "confirmed"));
});

test("a sell without a quote stops the run before anything is signed, even when the API finds no path", async () => {
  const c = client({ noQuote: ["USDC"] });
  const states = {};
  const { legs } = execution.testnetLegs(XLM_SOURCE, TESTNET);
  await assert.rejects(panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs, states, store: null, update: (key, state) => { states[key] = state; } }),
    /No Soroswap testnet quote for XLM → USDC: Soroswap API 400: No path found Nothing was signed/);
  assert.deepEqual([signedCalls(c), states], [[], {}]);
});

test("vault withdraw and redeem legs record their signed envelopes like the other legs and run before the buys", async () => {
  const S = 500000000000000n;
  const vaultSource = (percent) => ({ ...ALLOCATION, positions: { xlm: { allocation_fraction: .5 }, xlm_buffer: { allocation_fraction: .025 }, usdc: { allocation_fraction: .475 } },
    sources: [{ symbol: "ETESIA-TF", percent, quantity: S }], valuation: { "ETESIA-TF": { quantity: S, value: 500000000n, minOut: 497500000n, maxWithdraw: 500000000n } } });
  for (const [percent, kind, signed] of [[100, "redeem", "redeem all"], [50, "withdraw", "withdraw 50"]]) {
    const c = client({ position: { ...POSITION, shares: S, maxWithdraw: 500000000n } });
    const { states, store, result } = await run(c, {}, undefined, undefined, vaultSource(percent));
    assert.equal(result, true);
    assert.deepEqual(signedCalls(c), [signed, "swap XLM"]);
    assert.ok(c.log.includes("position"), "the vault position is read for the checks");
    const record = store.list(OWNER).find(r => r.leg === `${kind}:etesia-tf`);
    assert.deepEqual([record.outcome.status, record.action], ["SUCCESS", kind === "redeem" ? "Redeem all · ETESIA-TF redeem_bounded" : "Withdraw · ETESIA-TF withdraw_bounded"]);
    assert.equal(states[`${kind}:etesia-tf`].status, "confirmed");
  }
  // A paused vault refuses the run before any signature.
  const paused = client({ position: { ...POSITION, shares: S, maxWithdraw: 500000000n, paused: true } });
  await assert.rejects(run(paused, {}, undefined, undefined, vaultSource(100)), /The vault is paused/);
  assert.deepEqual(signedCalls(paused), []);
  // A figure the position read left null (brief 15c, 15b-L2) stops the run with its reason before any signature.
  const unread = client({ position: { ...POSITION, shares: S, maxWithdraw: null, maxWithdrawReason: "Not available: Failed to fetch", reasons: {} } });
  await assert.rejects(run(unread, {}, undefined, undefined, vaultSource(100)), { message: "Not available: Failed to fetch" });
  await assert.rejects(panel.prepareRun(unread, vaultSource(100), TESTNET, null), { message: "Not available: Failed to fetch" });
  assert.deepEqual(signedCalls(unread), []);
});

test("a run stops when its panel is gone, and refuses while the store holds a transaction signed outside it", async () => {
  let alive = true;
  const c = client();
  const original = c.addUsdcTrustline;
  c.addUsdcTrustline = async (...args) => { const receipt = await original(...args); alive = false; return receipt; };
  const { result } = await run(c, {}, undefined, () => alive);
  assert.equal(result, false);
  assert.deepEqual(signedCalls(c), ["trustline tRESERVE"]);
  // Another run of an older allocation signed a leg meanwhile: nothing more is signed here.
  const storage = memoryStorage({ [OWNER]: [{ generatedAt: "2026-11-10T00:00:00Z", leg: "swap:XLM", hash: "a".repeat(64), maxTime: 1000, action: "USDC → XLM swap" }] });
  const other = client();
  await assert.rejects(run(other, {}, panel.pendingStore(() => storage)), /a{64} \(USDC → XLM swap\) was signed outside this run/);
  assert.deepEqual(signedCalls(other), []);
});

test("an existing trustline needs no transaction, and a failed swap stops the run before the deposit", async () => {
  const c = client({ outcomes: { "swap XLM": "fail" }, account: { ...ACCOUNT, lines: { ...ACCOUNT.lines, tRESERVE: "0.0000000" } } });
  const { states, result, store } = await run(c);
  assert.equal(result, false);
  assert.deepEqual(signedCalls(c), ["swap XLM"]);
  assert.equal(states["trustline:tRESERVE"].status, "skipped");
  assert.deepEqual([states["swap:XLM"].status, states["swap:XLM"].error], ["failed", "swap XLM failed onchain; only the fee was charged."]);
  assert.equal(states["vault:etesia-tf"], undefined);
  assert.deepEqual(store.list(OWNER), []);
  // Continue runs only the remaining legs.
  const again = client({ account: { ...ACCOUNT, lines: { ...ACCOUNT.lines, tRESERVE: "0" } } });
  await run(again, states);
  assert.deepEqual(signedCalls(again), ["swap XLM", "swap tRESERVE", "deposit 7"]);
});

test("a run is refused before any signature when the checks fail", async () => {
  const c = client({ account: { ...ACCOUNT, balance: "1.0000000" } });
  await assert.rejects(run(c), /Not enough USDC/);
  assert.deepEqual(signedCalls(c), []);
});

const render = (props) => renderToStaticMarkup(React.createElement(panel.ExecutionPanel, { net: TESTNET, owner: OWNER, open: [], earlier: [], storageOk: true,
  running: false, networkError: null, wrongAccount: false, onRun() {}, onCheck() {}, onCheckOpen() {}, ...props }));
const planFor = (quotes = {}, allocation = ALLOCATION) => ({ ...execution.testnetLegs(allocation, TESTNET), quotes, check: null });
const runButton = (html) => /<button class="btn lg"( disabled="")?>.*?<\/button>/.exec(html);

test("an unknown leg blocks Continue until Check status resolves it, and is never signed again meanwhile", async () => {
  const c = client({ outcomes: { "swap XLM": "unknown" } });
  const { states, store } = await run(c);
  assert.equal(states["swap:XLM"].status, "unknown");
  const record = states["swap:XLM"].signed;
  assert.deepEqual(store.list(OWNER).filter(r => !r.outcome), [record]); // kept until it resolves
  const plan = planFor();
  let html = render({ plan, states });
  assert.ok(runButton(html)[1], "run disabled while unknown");
  assert.ok(html.includes("Check status") && html.includes(record.hash));
  // Still pending by the network's clock: it stays unknown and blocking.
  assert.equal(panel.checkedState({ status: "PENDING" }, record).status, "unknown");
  // Resolved as confirmed: the receipt shows and Continue is offered.
  states["swap:XLM"] = panel.checkedState({ status: "SUCCESS", receipt: { action: "x", hash: record.hash, ledger: 99, returned: "1.3 XLM" } }, record);
  html = render({ plan, states });
  assert.ok(!runButton(html)[1] && html.includes("Continue with the remaining legs"));
  // Expired without inclusion: the leg can be signed again; failed onchain: only the fee was charged.
  assert.equal(panel.checkedState({ status: "EXPIRED" }, record).status, "pending");
  assert.match(panel.checkedState({ status: "FAILED" }, record).error, /only the fee was charged/);
});

test("a stored unresolved hash blocks a new run after a reload; a resolved one is cleared", async () => {
  const pending = { generatedAt: "2026-11-10T00:00:00Z", leg: "swap:XLM", hash: "c".repeat(64), maxTime: 1000, action: "USDC → XLM swap", returns: { decimals: 7, unit: "XLM" } };
  const expired = { ...pending, leg: "vault:etesia-tf", hash: "d".repeat(64) };
  const storage = memoryStorage({ [OWNER]: [pending, expired] });
  const store = panel.pendingStore(() => storage);
  const c = client({ checks: [{ status: "PENDING" }, { status: "EXPIRED" }] });
  const prepared = await panel.prepareRun(c, ALLOCATION, TESTNET, store);
  assert.deepEqual(c.log.filter(e => typeof e === "string" && e.startsWith("check")), [`check ${pending.hash}`, `check ${expired.hash}`]);
  assert.deepEqual(prepared.open, [pending]);
  assert.deepEqual(store.list(OWNER), [pending]);
  const html = render({ plan: prepared.plan, states: {}, open: prepared.open, earlier: prepared.earlier });
  assert.ok(runButton(html)[1], "run disabled while a stored hash is unresolved");
  assert.ok(html.includes("Pending transaction") && html.includes(pending.hash) && html.includes("nothing can be signed until it resolves"));
  assert.ok(html.includes(`/tx/${expired.hash}`) && html.includes("expired without being included"));
  // Without browser storage the page says so.
  assert.equal(panel.pendingStore(() => { throw new Error("SecurityError"); }), null);
  assert.ok(render({ plan: prepared.plan, states: {}, storageOk: false }).includes("Browser storage is unavailable"));
});

test("after a reload, legs an earlier allocation executed (or may have) block the rebuilt run until acknowledged", async () => {
  const receipt = { action: "Swap 6.5 USDC → XLM", hash: "1".repeat(64), ledger: 60, returned: "13 XLM" };
  const confirmed = { generatedAt: "2026-11-10T00:00:00Z", leg: "swap:XLM", hash: receipt.hash, maxTime: 1000, action: "USDC → XLM swap", outcome: { status: "SUCCESS", receipt } };
  const old = { generatedAt: "2026-11-10T00:00:00Z", leg: "vault:etesia-tf", hash: "2".repeat(64), maxTime: 1000, action: "ETESIA-TF vault deposit" };
  const storage = memoryStorage({ [OWNER]: [confirmed, old] });
  const store = panel.pendingStore(() => storage);
  // A stored receipt is not checked again; a record past its time bound outside the RPC history may have executed.
  const c = client({ checks: [{ status: "OUTSIDE_HISTORY" }] });
  const prepared = await panel.prepareRun(c, ALLOCATION, TESTNET, store);
  assert.deepEqual(c.log.filter(e => typeof e === "string" && e.startsWith("check")), [`check ${old.hash}`]);
  assert.deepEqual(prepared.open, []);
  assert.deepEqual(prepared.earlier.map(e => e.result.status), ["SUCCESS", "OUTSIDE_HISTORY"]);
  assert.equal(store.list(OWNER).length, 2); // both stay until acknowledged
  let html = render({ plan: prepared.plan, states: {}, earlier: prepared.earlier });
  assert.ok(runButton(html)[1], "run disabled until acknowledged");
  assert.ok(html.includes("earlier allocation") && html.includes("USDC → XLM swap · confirmed in ledger 60 · contract returned 13 XLM") && html.includes("whether it executed is unknown"));
  assert.equal(html.split('class="tx-receipt"').length - 1, 1, "one box for the earlier allocation");
  assert.ok(html.includes("Acknowledge and allow new run") && !html.includes("They are not deducted from this allocation"));
  html = render({ plan: prepared.plan, states: {}, earlier: prepared.earlier.map(e => ({ ...e, acknowledged: true })) });
  assert.ok(!runButton(html)[1] && html.includes("earlier allocation") && !html.includes("Acknowledge and allow new run"));
  // In this run, an unknown leg resolved outside the RPC history is not signed again and does not block.
  assert.equal(panel.checkedState({ status: "OUTSIDE_HISTORY" }, old).status, "untracked");
});

test("an XLM sell keeps the run's XLM back, and section 05 shows the rebalance, current vs target, above the legs", async () => {
  // XLM quoted at 0.2 USDC, linear: no price impact.
  const c = client({ account: { ...ACCOUNT, xlm: "100.0000000" }, quote: (amountIn, from) => from === "XLM" ? amountIn / 5n : amountIn * 2n });
  const prepared = await panel.prepareRun(c, XLM_SOURCE, TESTNET, null);
  const sell = prepared.plan.legs.find(l => l.key === "sell:XLM");
  // Two base reserves, the USDC line, the tRESERVE line and four transactions: 6 XLM kept back.
  assert.deepEqual([sell.kind, sell.amountIn, prepared.plan.xlmKept], ["sell", 675000000n, 60000000n]);
  assert.equal(prepared.plan.check, null);
  const html = render({ plan: prepared.plan, states: {} });
  assert.ok(html.includes("67.5000000 XLM · keeps 6.0000000 XLM back for fees and the account reserve"));
  // The sell shows its quote's minimum, which is what is signed, the USDC the plan counts on (0.5% below) and its price impact.
  assert.deepEqual(prepared.plan.quotes["sell:XLM"], { amountOut: 135000000n, minOut: 134325000n, impactBps: 0, budgeted: 133653375n });
  assert.ok(html.includes("expected 13.5 USDC · minimum 13.4325 USDC · budgeted 13.3653375 USDC · price impact 0.00%"));
  assert.ok(html.indexOf("Rebalance — current vs target") < html.indexOf("Sell · XLM → USDC"));
  assert.ok(html.includes("Current 100 XLM · 20.0000000 USDC → target 6.5000000 USDC") && html.includes("Sell 67.5000000 XLM"));
  assert.ok(html.includes("Buy · USDC → tRESERVE · USTRY stand-in on testnet") && html.includes("Deposit · ETESIA-TF deposit_bounded"));
  assert.ok(html.includes("scaled down to the USDC the sells provide"));
  // A source within tolerance of its target is shown, with no trade.
  const close = { ...ALLOCATION, sources: [{ symbol: "USDC", percent: 100, quantity: 135000000n }, { symbol: "XLM", percent: 50, quantity: 500000000n }],
    valuation: { USDC: { quantity: 135000000n, value: 135000000n, minOut: 135000000n }, XLM: { quantity: 500000000n, value: 65000000n, minOut: 64000000n } } };
  const html2 = render({ plan: planFor({}, close), states: {} });
  assert.ok(html2.includes("Current 50 XLM · 6.5000000 USDC → target 6.5000000 USDC") && html2.includes("Within tolerance, no trade"));
  assert.ok(!html2.includes("sell:XLM") && !html2.includes("swap:XLM"));
});

test("a plan that deposits into the vault shows the audit warning until the vault and its pricing contract both read locked", () => {
  const plan = planFor();
  assert.ok(plan.legs.some(l => l.kind === "vault"));
  const lock = (vault, pricing) => ({ vault: { locked: { ok: true, value: vault, ledger: 1 } }, pricing: { locked: { ok: true, value: pricing, ledger: 1 } } });
  const warned = (props) => render({ plan, states: {}, ...props }).includes("⚠ Audit underway</strong> The external audit of the Etesia vault contracts is not complete yet.");
  assert.deepEqual([warned({}), warned({ status: lock(false, false) }), warned({ status: lock(true, false) }), warned({ status: lock(true, true) })], [true, true, true, false]);
  // Without a vault leg there is no deposit, and no warning.
  const swaps = { ...ALLOCATION, positions: { xlm: { allocation_fraction: .975 }, usdc: { allocation_fraction: .025 } } };
  assert.ok(!render({ plan: planFor({}, swaps), states: {} }).includes("Audit underway"));
});

test("receipts render only for a SUCCESS, as testnet transactions and not simulations", () => {
  const plan = planFor({ "swap:XLM": { amountOut: 130000000n, minOut: 129350000n } });
  const receipt = { action: "Swap 6.5 USDC → XLM", hash: "e".repeat(64), ledger: 77, returned: "13 XLM" };
  const none = render({ plan, states: { "swap:XLM": { status: "submitted", signed: { hash: receipt.hash } }, "vault:etesia-tf": { status: "unknown", signed: { hash: "f".repeat(64) } } } });
  assert.ok(!none.includes("not a simulation") && !none.includes("tx-receipt"));
  const html = render({ plan, states: { "swap:XLM": { status: "confirmed", receipt } } });
  assert.equal((html.match(/class="tx-receipt"/g) || []).length, 1);
  assert.ok(html.includes("Stellar testnet transaction, not a simulation · Buy · USDC → XLM"));
  assert.ok(html.includes("Confirmed in ledger 77 · contract returned 13 XLM"));
  assert.ok(html.includes(`${TESTNET.explorerUrl}/tx/${receipt.hash}`));
  assert.ok(html.includes("Execution — Stellar testnet transactions signed by your wallet · test funds only"));
  assert.ok(html.includes("Soroswap testnet pool quote; testnet prices are not market prices"));
  assert.ok(html.includes("expected 13 XLM · minimum 12.935 XLM"));
  assert.ok(html.includes("Kept as USDC") && !/Simulat/.test(html));
});

test("a finished run reports it once to the Builder and keeps its records for the next build's acknowledgement", () => {
  const plan = planFor();
  const mine = plan.legs.map((leg, i) => ({ generatedAt: ALLOCATION.generated_at, leg: leg.key, hash: String(i + 1).repeat(64), outcome: { status: "SUCCESS", receipt: { hash: String(i + 1).repeat(64), ledger: 1 } } }));
  const mount = (states) => {
    const store = panel.pendingStore(() => memoryStorage({ [OWNER]: mine }));
    const values = [store, plan, states, [], [], null, null, false], effects = [], finished = [];
    const component = load("components/TestnetExecution.jsx", { "@/components/SharesInWallet": load("components/SharesInWallet.jsx"), "@/components/VaultLive": load("components/VaultLive.jsx", { "@/lib/vault": vaultLib }), "@/lib/vault": vaultLib, "@/lib/execution": execution, "@/lib/quant": quant,
      "@/stores/useStellarWalletStore": { __esModule: true, default: (sel) => sel({ address: OWNER, networkError: null }) },
      react: { ...React, useRef: () => ({ current: null }), useMemo: (fn) => fn(), useEffect: (fn) => effects.push(fn),
        useState: () => [values.shift(), () => {}] } }).default;
    component({ allocation: ALLOCATION, net: TESTNET, onFinished: () => finished.push(1) });
    effects.filter(fn => fn.toString().includes("onFinished")).forEach(fn => fn());
    return { finished, kept: store.list(OWNER).map(r => r.hash) };
  };
  const done = Object.fromEntries(plan.legs.map(leg => [leg.key, { status: "confirmed" }]));
  assert.deepEqual(mount(done), { finished: [1], kept: mine.map(r => r.hash) });
  assert.deepEqual(mount({ ...done, [plan.legs.at(-1).key]: { status: "failed" } }), { finished: [], kept: mine.map(r => r.hash) });
});

test("testnet sources are valued at testnet prices, and a sell counts on 0.5% below its quote's minimum", async () => {
  const c = client();
  const valuation = await panel.valueSources(c, [{ symbol: "USDC", percent: 100, quantity: 50000000n }, { symbol: "XLM", percent: 50, quantity: 1000000000n }], null);
  // The scripted quote returns 2× the input with a 0.5% minimum; the sell counts on 0.5% below that minimum.
  assert.deepEqual(valuation.USDC, { quantity: 50000000n, value: 50000000n, minOut: 50000000n });
  // Valued at a one-XLM reference quote, kept with the valuation.
  assert.deepEqual(valuation.XLM, { quantity: 1000000000n, value: 2000000000n, minOut: 1990000000n * 9950n / 10000n, ref: { amountIn: 10000000n, amountOut: 20000000n } });
  assert.deepEqual(c.quoted, [[10000000n, "XLM", "USDC"]]);
});

test("vault shares are valued in proportion to the shares selected, not a rounded percent", async () => {
  // 10 of 81.33 shares worth 81.85 USDC: 10.063937 USDC (12.30% of the value would give 10.067550).
  const position = { shares: 81330000000000n, value: 818500000n, maxWithdraw: 818500000n };
  const { "ETESIA-TF": vault } = await panel.valueSources(client(), [{ symbol: "ETESIA-TF", percent: 10 / 81.33 * 100, quantity: 10000000000000n }], position);
  assert.deepEqual([vault.quantity, vault.value, vault.maxWithdraw], [10000000000000n, 100639370n, 818500000n]);
});

// ---------- Price impact (shallow testnet pools) ----------

// Constant-product pools with the 0.3% fee, reserves in units: quote(amountIn, from, to).
const XLM = 10000000n;
const pools = (...pairs) => (amountIn, from, to) => {
  const pool = pairs.find(p => from in p && to in p);
  return amountIn * 997n * pool[to] / (pool[from] * 1000n + amountIn * 997n);
};
// The dry run's testnet pools: XLM/USDC 65,166 / 8,850 and tRESERVE/USDC about 1,000 / 1,000.
const SHALLOW = pools({ XLM: 65166n * XLM, USDC: 8850n * XLM }, { tRESERVE: 1000n * XLM, USDC: 1000n * XLM });
const DEEP = pools({ XLM: 4500n * XLM, USDC: 900n * XLM }, { tRESERVE: 1000000n * XLM, USDC: 1000000n * XLM });
// An allocation from an XLM source, valued as the build values it.
async function xlmAllocation(c, quantity, fractions) {
  const sources = [{ symbol: "XLM", percent: 100, quantity }];
  return { owner: OWNER, generated_at: ALLOCATION.generated_at, sources, valuation: await panel.valueSources(c, sources, null),
    positions: Object.fromEntries(Object.entries(fractions).map(([id, f]) => [id, { allocation_fraction: f }])) };
}
const RICH = { ...ACCOUNT, xlm: "10115.0000000", lines: { ...ACCOUNT.lines, tRESERVE: "0" } };
// The price-impact problem the panel shows for a plan at the network's default limit.
const planImpact = (plan, net = TESTNET) => panel.impactProblem(plan.legs, plan.quotes, net, execution.impactLimit(net));

test("price impact is 1 − (out/in) / (refOut/refIn) in basis points, rounded up, and only a swap above 2% is refused", () => {
  // Reference 10 XLM → 1.3537369 USDC; 8975.516397 XLM → 1068.5082724 USDC: 12.0605%, shown as 12.07%.
  assert.equal(execution.priceImpactBps(89755163970n, 10685082724n, 100000000n, 13537369n), 1207);
  assert.equal(execution.priceImpactBps(1000n, 980n, 10n, 10n), 200);
  assert.equal(execution.priceImpactBps(1000n, 979n, 10n, 10n), 210);
  assert.equal(execution.priceImpactBps(1000n, 1001n, 10n, 10n), 0); // better than the reference
  assert.deepEqual([execution.referenceIn(TESTNET, 5n, 5n), execution.referenceIn(TESTNET, 10000000n, 10000000n), execution.referenceIn(TESTNET, 99999999n, 99999999n)], [5n, 10000000n, 10000000n]);
  const legs = [{ key: "sell:XLM", kind: "sell", symbol: "XLM" }, { key: "swap:tRESERVE", kind: "swap", symbol: "tRESERVE" }];
  assert.equal(panel.impactProblem(legs, { "sell:XLM": { impactBps: 200 }, "swap:tRESERVE": { impactBps: 0 } }, TESTNET, 200), null);
  assert.equal(panel.impactProblem(legs, { "sell:XLM": { impactBps: 1205 }, "swap:tRESERVE": { impactBps: 3300 } }, TESTNET, 200),
    "Sell · XLM → USDC: price impact 12.05% is above the 2% limit of the shallow testnet pool. Lower the XLM source's amount and rebuild. "
    + "Buy · USDC → tRESERVE · USTRY stand-in on testnet: price impact 33.00% is above the 2% limit of the shallow testnet pool. Lower the sources' amounts and rebuild.");
});

test("XLM is valued at the one-XLM reference rate, so the XLM kept is no longer undervalued by the impact of selling all of it", async () => {
  const c = client({ quote: SHALLOW });
  const quantity = 10115n * XLM;
  const { XLM: valued } = await panel.valueSources(c, [{ symbol: "XLM", percent: 100, quantity }], null);
  const ref = SHALLOW(XLM, "XLM", "USDC");
  assert.deepEqual(c.quoted, [[XLM, "XLM", "USDC"]]);
  assert.deepEqual([valued.value, valued.ref], [quantity * ref / XLM, { amountIn: XLM, amountOut: ref }]);
  // A quote of the whole holding is about 13% lower.
  assert.ok(valued.value * 100n > SHALLOW(quantity, "XLM", "USDC") * 113n);
  // Below one unit, the reference quote is of the selected quantity.
  const small = client({ quote: SHALLOW });
  await panel.valueSources(small, [{ symbol: "XLM", percent: 1, quantity: 5000000n }], null);
  assert.deepEqual(small.quoted, [[5000000n, "XLM", "USDC"]]);
});

test("prepareRun quotes each sell at the amount it sells, counts 0.5% below its minimum, sizes the buys on that and signs the sell with it as its floor", async () => {
  const c = client({ quote: DEEP, account: RICH });
  const allocation = await xlmAllocation(c, 100n * XLM, { xlm: .3, xlm_buffer: .025, "etesia-tf": .35, ustry: .3, usdc: .025 });
  c.quoted.length = 0;
  const { plan } = await panel.prepareRun(c, allocation, TESTNET, null);
  const sell = plan.legs.find(l => l.key === "sell:XLM");
  const quoteMin = DEEP(sell.amountIn, "XLM", "USDC") * 9950n / 10000n;
  assert.deepEqual(c.quoted[0], [sell.amountIn, "XLM", "USDC"]);
  assert.equal(sell.minOut, quoteMin * 9950n / 10000n);
  // The buys are the rebalance with that minimum, not with the valuation's.
  assert.deepEqual(plan.legs, execution.testnetLegs(allocation, TESTNET, { XLM: sell.minOut }).legs);
  assert.notDeepEqual(plan.legs, execution.testnetLegs(allocation, TESTNET).legs);
  const spent = plan.legs.filter(l => l.kind === "swap" || l.kind === "vault").reduce((sum, l) => sum + l.amountIn, 0n);
  assert.equal(spent + plan.kept, sell.minOut);
  // The sell is valued against the build's reference quote, not quoted for one again; the buys against fresh ones.
  assert.ok(!c.quoted.some(([amountIn, from]) => amountIn === XLM && from === "XLM"));
  assert.ok(c.quoted.some(([amountIn, from, to]) => amountIn === XLM && from === "USDC" && to === "tRESERVE"));
  assert.ok(plan.quotes["sell:XLM"].impactBps > 0 && plan.quotes["sell:XLM"].impactBps <= 200, String(plan.quotes["sell:XLM"].impactBps));
  assert.equal(planImpact(plan), null);
  // A leg at or below 2% runs, the sell signed with its minimum as its floor.
  const html = render({ plan, states: {} });
  assert.ok(!runButton(html)[1] && html.includes(`price impact ${(plan.quotes["sell:XLM"].impactBps / 100).toFixed(2)}%`));
  const states = {};
  const ok = await panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: plan.legs, states, store: null, update: (key, state) => { states[key] = state; } });
  assert.equal(ok, true);
  assert.deepEqual(c.log.find(e => typeof e === "object"), { amountIn: sell.amountIn, floor: sell.minOut, to: OWNER });
  // The account already holds the tRESERVE line: its leg needs no transaction.
  assert.deepEqual(signedCalls(c), ["swap USDC", "swap tRESERVE", `deposit ${vaultLib.fromUnits(plan.legs.at(-1).amountIn, 7)}`]);
});

test("a swap above 2% price impact blocks the run with a message naming it, and nothing is signed", async () => {
  // The dry run: 10,115 XLM into XLM and the vault, with a USTRY reserve.
  const c = client({ quote: SHALLOW, account: RICH });
  const allocation = await xlmAllocation(c, 10115n * XLM, { xlm: .1, xlm_buffer: .025, "etesia-tf": .45, ustry: .4, usdc: .025 });
  const { plan } = await panel.prepareRun(c, allocation, TESTNET, null);
  const sell = plan.quotes["sell:XLM"].impactBps, buy = plan.quotes["swap:tRESERVE"].impactBps;
  assert.ok(sell > 1000 && buy > 200, `${sell} ${buy}`);
  const impact = planImpact(plan);
  assert.match(impact, new RegExp(`^Sell · XLM → USDC: price impact ${(sell / 100).toFixed(2)}% is above the 2% limit of the shallow testnet pool\\. Lower the XLM source's amount and rebuild\\. Buy · USDC → tRESERVE · USTRY stand-in on testnet: price impact ${(buy / 100).toFixed(2)}% is above the 2% limit of the shallow testnet pool\\. Lower the sources' amounts and rebuild\\.$`));
  const html = render({ plan, states: {} });
  assert.ok(runButton(html)[1], "run disabled above the limit");
  assert.ok(html.includes(`role="alert" class="data-note" style="color:var(--bad)">Sell · XLM → USDC: price impact ${(sell / 100).toFixed(2)}% is above the 2% limit`));
  assert.ok(html.includes(`· price impact ${(sell / 100).toFixed(2)}%</span>`) && html.includes(`· price impact ${(buy / 100).toFixed(2)}%</span>`));
  // runLegs refuses it too, before any signature.
  const states = {};
  await assert.rejects(panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: plan.legs, states, store: null, update: (key, state) => { states[key] = state; } }),
    (err) => err.message === impact);
  assert.deepEqual([signedCalls(c), states], [[], {}]);
});

test("the run-start re-check stops before signing when a swap's fresh quote is now above 2%", async () => {
  let quote = DEEP;
  const c = client({ quote: (...args) => quote(...args), account: RICH });
  const allocation = await xlmAllocation(c, 100n * XLM, { xlm: .3, xlm_buffer: .025, "etesia-tf": .35, ustry: .3, usdc: .025 });
  const { plan } = await panel.prepareRun(c, allocation, TESTNET, null);
  assert.equal(planImpact(plan), null);
  // The XLM pool drained meanwhile: the fresh quotes, with fresh reference quotes, find the sell above the limit.
  quote = pools({ XLM: 450n * XLM, USDC: 90n * XLM }, { tRESERVE: 1000000n * XLM, USDC: 1000000n * XLM });
  c.quoted.length = 0;
  const states = {};
  await assert.rejects(panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: plan.legs, states, store: null, update: (key, state) => { states[key] = state; } }),
    /^Error: Sell · XLM → USDC: price impact \d+\.\d\d% is above the 2% limit of the shallow testnet pool\. Lower the XLM source's amount and rebuild\.$/);
  assert.ok(c.quoted.some(([amountIn, from]) => amountIn === XLM && from === "XLM"), "a fresh XLM reference quote");
  assert.deepEqual([signedCalls(c), states], [[], {}]);
});

test("a sell whose prepareRun quote fails blocks the plan, so no run starts on a floor from the spot rate", async () => {
  // 1,000 XLM into the shallow XLM pool: the 400 XLM sell is about 0.6% impact, within the limit,
  // but its spot-rate placeholder floor is above what its quote's minimum can meet.
  let fail = false;
  const c = client({ account: RICH, quote: (amountIn, from, to) => {
    if (fail && from === "XLM") { fail = false; throw Object.assign(new Error("The Soroswap API rate limit was reached. Try again in 1 seconds."), { noPath: false }); }
    return SHALLOW(amountIn, from, to); } });
  c.swapExactIn = ((swap) => async (owner, amountIn, p, onSigned, floor) => {
    const minOut = SHALLOW(amountIn, symbolOf(p[0]), symbolOf(p.at(-1))) * 9950n / 10000n;
    if (minOut < floor) throw new Error(`The quote's minimum ${minOut} is now below ${floor}. Rebuild the allocation.`);
    return swap(owner, amountIn, p, onSigned, floor);
  })(c.swapExactIn);
  const allocation = await xlmAllocation(c, 1000n * XLM, { xlm: .575, xlm_buffer: .025, "etesia-tf": .35, ustry: .025, usdc: .025 });
  fail = true;
  await assert.rejects(panel.prepareRun(c, allocation, TESTNET, null),
    { message: "Sell · XLM → USDC has no quote (The Soroswap API rate limit was reached. Try again in 1 seconds.), and the buys are sized on it. Nothing was signed; rebuild the allocation once the Soroswap API answers." });
  assert.deepEqual(signedCalls(c), []);
  // Once the API answers, the sell's floor comes from its own quote and the run signs it.
  const { plan } = await panel.prepareRun(c, allocation, TESTNET, null);
  const sell = plan.legs.find(l => l.key === "sell:XLM");
  assert.ok(plan.quotes["sell:XLM"].impactBps > 50 && planImpact(plan) === null, String(plan.quotes["sell:XLM"].impactBps));
  assert.equal(sell.minOut, plan.quotes["sell:XLM"].budgeted);
  const states = {};
  assert.equal(await panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: plan.legs, states, store: null, update: (key, state) => { states[key] = state; } }), true);
  assert.equal(states["sell:XLM"].status, "confirmed");
});

// The dry run's pools after a top-up at their ratio: same mid, 10× and 100× deeper.
const DEEPENED = pools({ XLM: 651660n * XLM, USDC: 88500n * XLM }, { tRESERVE: 100000n * XLM, USDC: 100000n * XLM });
const DRY_RUN = { xlm: .1, xlm_buffer: .025, "etesia-tf": .45, ustry: .4, usdc: .025 };

test("prepareRun asks for the testnet liquidity top-up of the planned swaps after reading the account and before any quote, so the quotes see the deeper pools", async () => {
  let quote = SHALLOW;
  const c = client({ quote: (...args) => quote(...args), account: RICH });
  const allocation = await xlmAllocation(c, 10115n * XLM, DRY_RUN);
  c.log.length = 0;
  c.readUsdcLine = async () => { c.log.push("account"); return RICH; };
  const reply = { request_id: "f".repeat(64), status: "topped_up", max_impact_bps: 100, swaps: [], reason: null,
    additions: [{ pair: TESTNET.assets.XLM.address, amounts: { [TESTNET.assets.XLM.address]: "77310000000", [TESTNET.usdc.contract]: "10500000000" }, lp_minted: "1", tx_hash: "a".repeat(64), ledger: 7 }] };
  liquidity.calls.length = 0;
  liquidity.reply = async () => { c.log.push("liquidity"); quote = DEEPENED; return reply; };
  try {
    const { plan } = await panel.prepareRun(c, allocation, TESTNET, null);
    const swaps = execution.liquiditySwaps(execution.testnetLegs(allocation, TESTNET).legs);
    assert.deepEqual(swaps.map(s => [s.asset_in, s.asset_out]), [[TESTNET.assets.XLM.address, TESTNET.usdc.contract], [TESTNET.usdc.contract, TESTNET.assets.tRESERVE.address]]);
    assert.deepEqual(liquidity.calls, [{ endpoint: "testnet/liquidity", body: { owner: OWNER, build: ALLOCATION.generated_at, swaps } }]);
    assert.deepEqual(c.log.slice(0, 3), ["account", "liquidity", "quote XLM→USDC"]);
    assert.equal(plan.liquidity, reply);
    // On the deeper pools the dry run's swaps are within the 2% limit.
    assert.equal(planImpact(plan), null);
    const html = render({ plan, states: {} });
    assert.ok(html.includes("Before quoting, Etesia&#x27;s quant service may add testnet liquidity from its own float (account etesia-liquidity) to the Soroswap pools at their current price, so that each swap&#x27;s impact is at most 1%. When a pool&#x27;s price is more than 1% off the oracle price against a swap, it first trades that pool back to the oracle price from the same float (a realign, at most 1,000 USDC a day for Builder runs)."));
    assert.ok(html.includes(`Testnet liquidity · Etesia-supplied, not market depth: <span>added 1050.0000000 USDC + 7731.0000000 XLM to XLM/USDC (tx <a href="${TESTNET.explorerUrl}/tx/${"a".repeat(64)}"`));
    assert.ok(render({ plan: { ...plan, liquidity: { status: "ready", additions: [] } }, states: {} }).includes("Testnet liquidity · Etesia-supplied, not market depth: pools deep enough"));
    // A realign (A102) is labelled as Etesia's own trade to the oracle price, with its transaction, before the additions.
    const realign = { pair: require(path.join(root, "data/testnet-manifest.json")).pairs[0].address /* XLM/USDC */, sold: TESTNET.usdc.contract, bought: TESTNET.assets.XLM.address, amount_in: "1490000000", amount_out: "5990000000", deviation_bps_before: -300, deviation_bps_after: 0, tx_hash: "b".repeat(64), ledger: 6 };
    const realignText = `Etesia&#x27;s testnet realign of the XLM/USDC pool to the oracle price (not market activity): sold 149.0000000 USDC for 599.0000000 XLM, -300 → 0 bps from the oracle price (tx <a href="${TESTNET.explorerUrl}/tx/${"b".repeat(64)}" target="_blank" rel="noreferrer">${"b".repeat(64)}</a>)`;
    const both = render({ plan: { ...plan, liquidity: { ...reply, realigns: [realign] } }, states: {} });
    assert.ok(both.includes(`Testnet liquidity · Etesia-supplied, not market depth: <span>${realignText}</span>; <span>added 1050.0000000 USDC`), both);
    const short = render({ plan: { ...plan, liquidity: { status: "partial", additions: [], realigns: [realign], reason: "pair: realign scaled to 40.0% by the float" } }, states: {} });
    assert.ok(short.includes(`<span>${realignText}</span> · partial: pair: realign scaled to 40.0% by the float; the 2% limit still applies.`), short);
  } finally {
    liquidity.reply = async () => ({ status: "ready", additions: [] });
  }
});

test("a failed liquidity request never throws: the plan reports it unavailable and the 2% limit still decides", async () => {
  const c = client({ quote: SHALLOW, account: RICH });
  const allocation = await xlmAllocation(c, 10115n * XLM, DRY_RUN);
  liquidity.reply = async () => { throw new Error("Testnet liquidity is busy; retry"); };
  try {
    const { plan } = await panel.prepareRun(c, allocation, TESTNET, null);
    assert.deepEqual(plan.liquidity, { status: "unavailable", reason: "Testnet liquidity is busy; retry" });
    assert.match(planImpact(plan), /^Sell · XLM → USDC: price impact \d+\.\d\d% is above the 2% limit/);
    const html = render({ plan, states: {} });
    assert.ok(html.includes("Testnet liquidity · Etesia-supplied, not market depth: unavailable: Testnet liquidity is busy; retry; the 2% limit still applies."));
    assert.ok(runButton(html)[1], "the run stays blocked above the limit");
  } finally {
    liquidity.reply = async () => ({ status: "ready", additions: [] });
  }
  // A run without swaps (USDC into the vault only) asks for nothing.
  liquidity.calls.length = 0;
  const { plan } = await panel.prepareRun(client(), { ...ALLOCATION, positions: { "etesia-tf": { allocation_fraction: .975 }, usdc: { allocation_fraction: .025 } } }, TESTNET, null);
  assert.deepEqual([liquidity.calls, plan.liquidity], [[], null]);
  assert.ok(!render({ plan, states: {} }).includes("Testnet liquidity ·"));
});

test("a wallet network mismatch or another account blocks signing", () => {
  const plan = planFor();
  assert.ok(runButton(render({ plan, states: {}, networkError: "Wallet network mismatch: switch your wallet to Stellar testnet" }))[1]);
  assert.ok(runButton(render({ plan, states: {}, wrongAccount: true }))[1]);
  assert.ok(!runButton(render({ plan, states: {} }))[1]);
});

test("the connect screen describes testnet execution in testnet mode and keeps the mainnet text", () => {
  const h = builder();
  const intro = (network) => text(h.ConnectScreen({ network, onConnect() {}, connecting: false, error: null }));
  assert.match(intro("testnet"), /execute allocations from your testnet balances as wallet-signed testnet transactions/);
  assert.ok(!/simulated vault|preview allocations/.test(intro("testnet")));
  assert.match(intro("mainnet"), /compare the simulated vault, and preview allocations using your wallet balances/);
});

test("mainnet still renders Simulate execution and signs nothing", () => {
  const h = builder();
  const allocation = { requested_assets: ["xlm"], positions: { xlm: { allocation_fraction: .975, notional_usdc: 97.5, quantity: 300 }, usdc: { allocation_fraction: .025, notional_usdc: 2.5, quantity: 2.5 } },
    model_version: "m", market_data_as_of: "2026-09-19T00:00:00Z", portfolio_value_usdc: 100, allocated_sleeve_volatility: null, binding_constraints: [], diagnostics: [], ...usdcSource(1000000000n), usdcUsd: 1 };
  const tree = h.AllocStage({ network: "mainnet", allocation, coins: [], onReset() {} });
  assert.ok(!nodes(tree).some(n => n.type === h.TestnetExecution));
  const simulation = nodes(tree).find(n => n.type === h.ExecutionSimulation);
  assert.ok(renderToStaticMarkup(simulation).includes("Simulate execution"));
  const source = fs.readFileSync(path.join(root, "components/ExecutionSimulation.jsx"), "utf8");
  assert.ok(!/walletKit|signTx|@\/lib\/vault/.test(source));
  assert.ok(nodes(h.AllocStage({ network: "testnet", allocation, coins: [], onReset() {} })).some(n => n.type === h.TestnetExecution));
});

test("the Builder initialises the wallet kit on the active mode's network", () => {
  for (const [search, expected] of [["?network=testnet", TESTNET], ["", network.MAINNET]]) {
    const calls = { init: [] };
    const state = [];
    state[16] = search ? "testnet" : "mainnet";
    const h = builder(state, calls);
    h.render();
    h.effects.find(fn => fn.toString().includes("initWalletKit"))();
    assert.deepEqual(calls.init, [expected]);
  }
});

test("with a mainnet deployment, mainnet mode executes on it: the wallet kit, the execution panel in place of the simulation and the page texts", () => {
  const calls = { init: [] };
  const state = [];
  state[3] = "allocated"; state[4] = ALLOCATED; state[5] = PRODUCTS; state[16] = "mainnet";
  const h = builder(state, calls, LIVE);
  const page = text(h.render());
  h.effects.find(fn => fn.toString().includes("initWalletKit"))();
  assert.deepEqual(calls.init, [MAINNET_NET]);
  const stage = h.AllocStage({ network: "mainnet", allocation: ALLOCATED, coins: [], onReset() {} });
  const panels = nodes(stage).filter(n => n.type === h.TestnetExecution);
  assert.deepEqual(panels.map(n => [n.props.net, n.props.allocation, n.key]), [[MAINNET_NET, ALLOCATED, "mainnet"]]);
  assert.ok(!nodes(stage).some(n => n.type === h.ExecutionSimulation));
  assert.ok(text(stage).includes("Model targets · units at the daily-close marks. The execution below fills at Soroswap Aggregator API quotes and the vault’s share price, so the units received differ."));
  assert.ok(!/Simulated|not executed|testnet/i.test(text(stage)), text(stage));
  for (const line of ["Beta · Quant market data and allocation · Vault returns are simulated · balances, quotes and execution on Stellar mainnet, wallet-signed", "Mainnet holdings · rebalanced below",
    "Executed on Stellar mainnet · wallet-signed", "Live wallet balances · daily quant analytics · simulated vault returns · allocation executed as wallet-signed Stellar mainnet transactions"])
    assert.ok(page.includes(line), line);
  assert.ok(!/Simulated|Simulation only|testnet|Hypothetical|no funds moved/.test(page), page);
  const connect = h.ConnectScreen({ network: "mainnet", onConnect() {}, connecting: false, error: null });
  assert.ok(text(connect).includes("compare the mainnet vault, and execute allocations from your wallet balances as wallet-signed mainnet transactions."));
  assert.ok(text(connect).includes("Network · Stellar Mainnet  ·  Execution · Wallet-signed mainnet transactions"));
  assert.ok(!/simulat|preview|testnet/i.test(text(connect)), text(connect));
  assert.deepEqual(nodes(connect).filter(n => n.type === "button").map(n => n.key), MAINNET_NET.wallets);
});

test("with a mainnet deployment, products with a mainnet market, USDC and the vault are selectable; a product without one is listed, disabled, with the reason", () => {
  const h = builder([], undefined, LIVE);
  const coins = [...PRODUCTS, ...["usdc", "eurc"].map(id => ({ ...PRODUCTS[0], id, tk: id.toUpperCase(), name: id }))];
  for (const coin of coins) {
    const tree = card(h, coin, "mainnet");
    const selectable = coin.id !== "aqua";
    assert.equal(button(tree).props.disabled, !selectable, coin.tk);
    assert.equal(text(tree).includes(`Not selectable on mainnet · no Soroswap mainnet market for ${coin.tk}`), !selectable, coin.tk);
    assert.ok(!/testnet/i.test(text(tree)), coin.tk);
  }
  const reserves = h.CashReservePanel({ network: "mainnet", selected: [], onChange() {}, supported: ["usdc", "eurc", "ustry"], coins: ["usdc", "eurc", "ustry"].map(id => ({ id, tk: id.toUpperCase() })) });
  assert.deepEqual(nodes(reserves).filter(n => n.type === "input").map(n => n.props.disabled), [false, false, true]);
  assert.ok(text(reserves).includes("Not selectable on mainnet · no Soroswap mainnet market for USTRY") && !/stand-in|testnet/.test(text(reserves)));
  // AQUA stays in the universe list, and its card ignores clicks.
  const state = [];
  state[5] = PRODUCTS; state[16] = "mainnet";
  const page = builder(state, undefined, LIVE);
  const aqua = nodes(page.render()).find(n => n.props?.coin?.id === "aqua");
  assert.ok(aqua);
  aqua.props.onToggle();
  assert.deepEqual(page.values[0], []);
});

test("with a mainnet deployment, a reserve without a mainnet market blocks the build, and switching networks drops the allocation at once", () => {
  const coins = [...PRODUCTS, ...["usdc", "eurc", "ustry"].map(id => ({ ...PRODUCTS[0], id, tk: id.toUpperCase(), name: id }))];
  const reserveValid = (reserves, registry) => {
    const state = [];
    state[5] = coins; state[13] = reserves; state[14] = ["usdc", "eurc", "ustry"]; state[16] = "mainnet";
    return nodes(builder(state, undefined, registry).render()).find(n => n.props && "reserveValid" in n.props).props.reserveValid;
  };
  // The fixture deployment has no USTRY market: the default reserve cannot be bought there.
  assert.deepEqual([reserveValid(["ustry"], LIVE), reserveValid(["eurc"], LIVE), reserveValid(["ustry"], vaults)], [false, true, true]);
  // An allocation never reaches the other network's execution panel.
  const state = [];
  state[3] = "allocated"; state[4] = ALLOCATED; state[5] = coins; state[16] = "mainnet";
  const h = builder(state, undefined, LIVE);
  nodes(h.render()).find(n => n.props?.onNetwork).props.onNetwork("testnet");
  assert.deepEqual([h.values[16], h.values[4]], ["testnet", null]);
});

test("once the vault deposit leg is confirmed, the panel shows how to add the share token to a wallet", () => {
  const plan = planFor();
  const deposit = plan.legs.find((leg) => leg.kind === "vault");
  assert.ok(deposit, "the fixture allocation deposits into the vault");
  const confirmed = (keys) => Object.fromEntries(keys.map((key, i) => [key, { status: "confirmed", receipt: { hash: String(i + 1).repeat(64), ledger: 1 } }]));
  const others = plan.legs.filter((leg) => leg !== deposit).map((leg) => leg.key);
  for (const states of [{}, confirmed(others), { ...confirmed(others), [deposit.key]: { status: "submitted" } }])
    assert.ok(!render({ plan, states }).includes("Your vault shares in your wallet"), JSON.stringify(states));
  // The deposit leg alone decides: shown with only the deposit confirmed (a buy with no path may stay unexecuted).
  assert.ok(render({ plan, states: confirmed([deposit.key]) }).includes("Your vault shares in your wallet"));
  const html = render({ plan, states: confirmed(plan.legs.map((leg) => leg.key)) });
  const note = html.indexOf("Your vault shares in your wallet");
  assert.ok(note > 0 && html.indexOf(TESTNET.vault, note) > note);
  // At the bottom of the panel, after the receipts.
  assert.ok(note > html.lastIndexOf("Stellar testnet transaction, not a simulation"));
  // An earlier allocation's deposit that succeeded (e.g. after a rebuild or a reload) still shows it; its other legs do not.
  const earlierLeg = (leg, status) => ({ record: { leg, action: leg, hash: "e".repeat(64) }, result: { status, receipt: { hash: "e".repeat(64), ledger: 1 } } });
  assert.ok(render({ plan, states: {}, earlier: [earlierLeg(deposit.key, "SUCCESS")] }).includes("Your vault shares in your wallet"));
  for (const entry of [earlierLeg(deposit.key, "FAILED"), earlierLeg("swap:XLM", "SUCCESS")])
    assert.ok(!render({ plan, states: {}, earlier: [entry] }).includes("Your vault shares in your wallet"), JSON.stringify(entry));
});

// ---------- Price impact and limit on a mainnet network ----------

test("impactLimit: the network's default, a chosen limit rounded and held between 1 bps and the ceiling, the default for a non-finite one; on testnet always 200", () => {
  const { impactLimit } = execution;
  assert.deepEqual([impactLimit(MAINNET_NET), impactLimit(MAINNET_NET, 300), impactLimit(MAINNET_NET, 149.6), impactLimit(MAINNET_NET, 10000)], [100, 300, 150, 500]);
  assert.deepEqual([impactLimit(MAINNET_NET, 0), impactLimit(MAINNET_NET, -5)], [1, 1]);
  assert.deepEqual([impactLimit(MAINNET_NET, NaN), impactLimit(MAINNET_NET, Infinity), impactLimit(MAINNET_NET, null)], [100, 100, 100]);
  assert.deepEqual([undefined, 50, 300, 10000, NaN].map((chosen) => impactLimit(TESTNET, chosen)), [200, 200, 200, 200, 200]);
});

// Sells of 0.00995 BTC and 0.1 ETH. Reference-sized quotes are linear at 50,000 USDC per BTC and
// 3,000 USDC per ETH; the sells themselves return loss[symbol] bps less.
const BTC_SELL = 99500n, ETH_SELL = 1000000n;
const sellQuote = (loss) => (amountIn, from) => from === "BTC" ? amountIn * 50000n * (amountIn === BTC_SELL ? 10000n - loss.BTC : 10000n) / 10000n
  : from === "ETH" ? amountIn * 3000n * (amountIn === ETH_SELL ? 10000n - loss.ETH : 10000n) / 10000n : amountIn * 2n;
const SELLS = { owner: OWNER, generated_at: ALLOCATION.generated_at, positions: { xlm: { allocation_fraction: .975 }, usdc: { allocation_fraction: .025 } },
  sources: [{ symbol: "BTC", percent: 100, quantity: BTC_SELL }, { symbol: "ETH", percent: 100, quantity: ETH_SELL }],
  valuation: { BTC: { quantity: BTC_SELL, value: 4975000000n, minOut: 4950000000n }, ETH: { quantity: ETH_SELL, value: 3000000000n, minOut: 2985000000n } } };
const HOLDER = { ...ACCOUNT, lines: { ...ACCOUNT.lines, BTC: "1.0000000", ETH: "1.0000000" } };

test("a sell of less than one ETH or BTC reports its known price impact, not zero, and is refused above the limit", async () => {
  const loss = { BTC: 216n, ETH: 150n };
  const c = client({ net: MAINNET_NET, quote: sellQuote(loss), account: HOLDER });
  const { legs } = execution.testnetLegs(SELLS, MAINNET_NET);
  assert.deepEqual(legs.map((leg) => leg.key), ["sell:BTC", "sell:ETH", "swap:XLM"]);
  const quotes = await panel.quoteLegs(c, legs);
  assert.deepEqual([quotes["sell:BTC"].impactBps, quotes["sell:ETH"].impactBps, quotes["swap:XLM"].impactBps], [216, 150, 0]);
  // Under the testnet rule (no referenceUsdc) a sell of less than one unit is its own reference and reads 0.
  const { referenceUsdc, ...oneUnit } = MAINNET_NET.soroswap;
  const unitRule = await panel.quoteLegs(client({ net: { ...MAINNET_NET, soroswap: oneUnit }, quote: sellQuote(loss) }), legs);
  assert.deepEqual([unitRule["sell:BTC"].impactBps, unitRule["sell:ETH"].impactBps], [0, 0]);
  // Refused at the default 1% limit and at 2%, with the message naming the limit; nothing is signed.
  const at = (limitBps) => panel.impactProblem(legs, quotes, MAINNET_NET, limitBps);
  assert.equal(at(100), "Sell · BTC → USDC: price impact 2.16% is above the 1% price-impact limit. Lower the BTC source's amount and rebuild or raise the limit (at most 5%). "
    + "Sell · ETH → USDC: price impact 1.50% is above the 1% price-impact limit. Lower the ETH source's amount and rebuild or raise the limit (at most 5%).");
  assert.equal(at(200), "Sell · BTC → USDC: price impact 2.16% is above the 2% price-impact limit. Lower the BTC source's amount and rebuild or raise the limit (at most 5%).");
  assert.equal(at(300), null);
  const runAt = (limitBps, d = c) => { const states = {}; return [panel.runLegs({ client: d, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs, states, store: null, limitBps, update: (key, state) => { states[key] = state; } }), states]; };
  for (const limitBps of [undefined, 200]) {
    const [result, states] = runAt(limitBps);
    await assert.rejects(result, (err) => err.message === at(limitBps ?? 100));
    assert.deepEqual([signedCalls(c), states], [[], {}]);
  }
  // At 3% it is signed.
  const [result, states] = runAt(300);
  assert.equal(await result, true);
  assert.deepEqual(signedCalls(c), ["swap USDC", "swap USDC", "swap XLM"]);
  assert.ok(Object.values(states).every((s) => s.status === "confirmed"));
  // A limit asked above the ceiling is held at 5%: a 6% swap is refused whatever is asked.
  assert.equal(execution.impactLimit(MAINNET_NET, 10000), 500);
  const steep = client({ net: MAINNET_NET, quote: sellQuote({ BTC: 600n, ETH: 150n }), account: HOLDER });
  const [refused, none] = runAt(10000, steep);
  await assert.rejects(refused, { message: "Sell · BTC → USDC: price impact 6.00% is above the 5% price-impact limit. Lower the BTC source's amount and rebuild." });
  assert.deepEqual([signedCalls(steep), none], [[], {}]);
});

test("on a mainnet network prepareRun asks for no liquidity top-up; a buy with no route is unavailable, nor its trustline added, while the other legs run; a sell without a quote stops the run unsigned", async () => {
  const allocation = { ...ALLOCATION, positions: Object.fromEntries(Object.entries({ eth: .3, btc: .3, xlm: .375, usdc: .025 }).map(([id, f]) => [id, { allocation_fraction: f }])) };
  const c = client({ net: MAINNET_NET, noQuote: ["BTC"] });
  liquidity.calls.length = 0;
  const { plan } = await panel.prepareRun(c, allocation, MAINNET_NET, null);
  assert.deepEqual([liquidity.calls, plan.liquidity], [[], null]);
  assert.deepEqual(plan.legs.map((leg) => leg.key), ["trustline:ETH", "trustline:BTC", "swap:ETH", "swap:BTC", "swap:XLM"]);
  assert.match(plan.quotes["swap:BTC"].error, /No path found/);
  const html = render({ net: MAINNET_NET, plan, states: {} });
  assert.ok(html.includes("Buy · USDC → BTC") && html.includes("Unavailable · No Soroswap") && !runButton(html)[1]);
  const states = {};
  assert.equal(await panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: plan.legs, states, store: null, update: (key, state) => { states[key] = state; } }), true);
  assert.deepEqual(signedCalls(c), ["trustline ETH", "swap ETH", "swap XLM"]);
  assert.deepEqual([states["trustline:BTC"].status, states["swap:BTC"].status], ["unavailable", "unavailable"]);
  // A sell without a quote: the plan is refused, and so is a run of its legs, before any signature.
  const unquoted = client({ net: MAINNET_NET, noQuote: ["USDC"], account: HOLDER });
  await assert.rejects(panel.prepareRun(unquoted, SELLS, MAINNET_NET, null), /^Error: Sell · BTC → USDC has no quote \(.*No path found\), and the buys are sized on it\. Nothing was signed/);
  const none = {};
  await assert.rejects(panel.runLegs({ client: unquoted, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: execution.testnetLegs(SELLS, MAINNET_NET).legs, states: none, store: null, update: (key, state) => { none[key] = state; } }),
    /No path found Nothing was signed/);
  assert.deepEqual([signedCalls(unquoted), none, liquidity.calls], [[], {}, []]);
});

test("on a mainnet network the panel offers the price-impact limit, names the aggregator and venues, shows each swap's expected output, minimum and price impact, and says nothing of testnet", async () => {
  const c = client({ net: MAINNET_NET, quote: sellQuote({ BTC: 216n, ETH: 150n }), account: HOLDER });
  const { plan } = await panel.prepareRun(c, SELLS, MAINNET_NET, null);
  const html = render({ net: MAINNET_NET, plan, states: {}, limitBps: 100, limitText: "1" });
  assert.ok(html.includes(`Execution — Stellar mainnet transactions signed by your wallet</h4>`));
  assert.ok(html.includes(`<label>Price-impact limit (%) <input type="number" step="0.1" min="0.01" max="5" value="1"/></label> This run&#x27;s limit is 1%. A swap whose price impact is above it is not signed. Default 1%, at most 5%.`), html);
  assert.ok(html.includes(`over soroswap, aqua, sushi, comet and invokes swap_exact_in on the aggregator ${MAINNET_NET.soroswap.aggregator}`));
  assert.ok(html.includes("The aggregator&#x27;s fee is taken from the input and is inside the quoted output") && html.includes("reference quote worth about 10 USDC"));
  assert.ok(html.includes(`Contract ${MAINNET_NET.soroswap.aggregator} · Soroswap Aggregator API quote`));
  assert.ok(new RegExp(`expected 486\\.754 USDC · minimum [\\d.]+ USDC · budgeted [\\d.]+ USDC · price impact 2\\.16%`).test(html), html);
  assert.ok(!/testnet/i.test(html), html);
  // At the default 1% the two sells block the run; at 3% it can start.
  assert.ok(runButton(html)[1] && html.includes("price impact 2.16% is above the 1% price-impact limit"));
  const raised = render({ net: MAINNET_NET, plan, states: {}, limitBps: 300 });
  assert.ok(!runButton(raised)[1] && !raised.includes("% price-impact limit."), raised);
  // The control reports the text typed, including an empty field.
  const asked = [];
  const tree = panel.ExecutionPanel({ net: MAINNET_NET, owner: OWNER, plan, states: {}, open: [], earlier: [], storageOk: true, running: false, networkError: null, wrongAccount: false, limitBps: 100, limitText: "1", onLimit: (text) => asked.push(text) });
  for (const value of ["3", ""]) nodes(tree).find((n) => n.type === "input").props.onChange({ target: { value } });
  assert.deepEqual(asked, ["3", ""]);
  // On testnet the limit is fixed: no control.
  assert.ok(!render({ plan: planFor(), states: {} }).includes("Price-impact limit"));
});

test("on a mainnet network a source is valued at a reference quote worth about 10 USDC, sized by a quote of its whole quantity", async () => {
  const c = client({ net: MAINNET_NET, quote: sellQuote({ BTC: 216n, ETH: 150n }) });
  const { BTC } = await panel.valueSources(c, [{ symbol: "BTC", percent: 100, quantity: BTC_SELL }], null);
  // 0.00995 BTC is quoted at 486.754 USDC, so the reference is 0.0002044 BTC (about 10 USDC) at 50,000 USDC per BTC.
  assert.deepEqual(c.quoted, [[BTC_SELL, "BTC", "USDC"], [2044n, "BTC", "USDC"]]);
  assert.deepEqual([BTC.value, BTC.ref], [BTC_SELL * 50000n, { amountIn: 2044n, amountOut: 2044n * 50000n }]);
  // A source worth less than 10 USDC is its own reference: one quote.
  const small = client({ net: MAINNET_NET, quote: sellQuote({ BTC: 216n, ETH: 150n }) });
  await panel.valueSources(small, [{ symbol: "BTC", percent: 1, quantity: 1000n }], null);
  assert.deepEqual(small.quoted, [[1000n, "BTC", "USDC"]]);
});

test("an unfunded account is told to fund it on the network the run executes on", async () => {
  const unfunded = { ...ACCOUNT, funded: false };
  const TESTNET_TEXT = "This account is not funded on testnet yet. Fund it with testnet XLM (Friendbot) first.", MAINNET_TEXT = "This account is not funded on mainnet yet. Fund it with XLM first.";
  const { legs } = execution.testnetLegs(ALLOCATION, TESTNET);
  assert.deepEqual([execution.testnetCheck(legs, unfunded), execution.testnetCheck(legs, unfunded, null, "testnet"), execution.testnetCheck(legs, unfunded, null, "mainnet")], [TESTNET_TEXT, TESTNET_TEXT, MAINNET_TEXT]);
  // prepareRun and runLegs each pass their network.
  const allocation = { ...ALLOCATION, positions: Object.fromEntries(Object.entries({ eth: .3, btc: .3, xlm: .375, usdc: .025 }).map(([id, f]) => [id, { allocation_fraction: f }])) };
  const c = client({ net: MAINNET_NET, account: unfunded });
  const { plan } = await panel.prepareRun(c, allocation, MAINNET_NET, null);
  assert.equal(plan.check, MAINNET_TEXT);
  await assert.rejects(panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs: plan.legs, states: {}, store: null, update() {} }), { message: MAINNET_TEXT });
  assert.deepEqual(signedCalls(c), []);
  const t = client({ account: unfunded });
  assert.equal((await panel.prepareRun(t, ALLOCATION, TESTNET, null)).plan.check, TESTNET_TEXT);
  await assert.rejects(run(t), { message: TESTNET_TEXT });
});

// The execution panel as the Builder mounts it, with stubbed hooks: state[i] replaces its i-th useState
// (0: the pending store, 8: the price-impact limit field as typed). Returns every useState value and the panel element.
function mountPanel(net, state = [], storage = memoryStorage()) {
  const values = [];
  const component = load("components/TestnetExecution.jsx", { "@/components/SharesInWallet": load("components/SharesInWallet.jsx"), "@/components/VaultLive": load("components/VaultLive.jsx", { "@/lib/vault": vaultLib }), "@/lib/vault": vaultLib, "@/lib/execution": execution, "@/lib/quant": quant,
    "@/stores/useStellarWalletStore": { __esModule: true, default: (sel) => sel({ address: OWNER, networkError: null }) },
    react: { ...React, useRef: () => ({ current: null }), useMemo: (fn) => fn(), useEffect() {},
      useState: (init) => { const i = values.length; values.push(i in state ? state[i] : typeof init === "function" ? init() : init); return [values[i], () => {}]; } } },
    { window: { localStorage: storage } }).default;
  return { values, element: component({ allocation: ALLOCATION, net }) };
}

test("signed envelopes are stored per network: testnet keeps its key, and neither network lists the other's records for the same owner", () => {
  const storage = memoryStorage();
  const [testnetStore] = mountPanel(TESTNET, [], storage).values, [mainnetStore] = mountPanel(MAINNET_NET, [], storage).values;
  testnetStore.put(OWNER, { generatedAt: ALLOCATION.generated_at, leg: "swap:XLM", hash: "a".repeat(64) });
  assert.deepEqual(mainnetStore.list(OWNER), []);
  mainnetStore.put(OWNER, { generatedAt: ALLOCATION.generated_at, leg: "sell:BTC", hash: "b".repeat(64) });
  assert.deepEqual([testnetStore.list(OWNER).map(r => r.hash), mainnetStore.list(OWNER).map(r => r.hash)], [["a".repeat(64)], ["b".repeat(64)]]);
  assert.deepEqual(Object.keys(storage.data).sort(), ["etesia.builder.pending", "etesia.builder.pending.mainnet"]);
  assert.deepEqual(JSON.parse(storage.data["etesia.builder.pending"])[OWNER].map(r => r.hash), ["a".repeat(64)]);
  // The testnet panel reads what pendingStore() stored under the existing key.
  assert.deepEqual(panel.pendingStore(() => storage).list(OWNER), testnetStore.list(OWNER));
  mainnetStore.drop(OWNER, "a".repeat(64));
  assert.equal(testnetStore.list(OWNER).length, 1);
});

test("the price-impact limit field shows what is typed: empty or invalid applies the default, above the ceiling the ceiling, and the panel states the applied limit", async () => {
  const c = client({ net: MAINNET_NET, quote: sellQuote({ BTC: 216n, ETH: 150n }), account: HOLDER });
  const { plan } = await panel.prepareRun(c, SELLS, MAINNET_NET, null);
  const field = (typed) => { const state = []; if (typed !== undefined) state[8] = typed; return mountPanel(MAINNET_NET, state).element.props; };
  // The sells' price impacts are 2.16% and 1.50%.
  for (const [typed, applied, blocked] of [[undefined, 1, true], ["", 1, true], ["abc", 1, true], ["2", 2, true], ["3", 3, false], ["9", 5, false]]) {
    const props = field(typed);
    assert.equal(props.limitText, typed ?? "1");
    assert.equal(execution.impactLimit(MAINNET_NET, props.limitBps), applied * 100, String(typed));
    const html = render({ ...props, plan, states: {} });
    assert.ok(html.includes(`value="${typed ?? "1"}"/></label> This run&#x27;s limit is ${applied}%. A swap whose price impact is above it is not signed. Default 1%, at most 5%.`), html);
    assert.equal(!!runButton(html)[1], blocked, String(typed));
    assert.equal(html.includes(`is above the ${applied}% price-impact limit`), blocked, String(typed));
  }
  // The run checks the applied limit too: a swap above it is refused before any signature.
  const { legs } = execution.testnetLegs(SELLS, MAINNET_NET);
  const runAt = (d, typed) => panel.runLegs({ client: d, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs, states: {}, store: null, limitBps: field(typed).limitBps, update() {} });
  await assert.rejects(runAt(c, ""), /price impact 2\.16% is above the 1% price-impact limit/);
  const steep = client({ net: MAINNET_NET, quote: sellQuote({ BTC: 600n, ETH: 150n }), account: HOLDER });
  await assert.rejects(runAt(steep, "9"), { message: "Sell · BTC → USDC: price impact 6.00% is above the 5% price-impact limit. Lower the BTC source's amount and rebuild." });
  assert.deepEqual([signedCalls(c), signedCalls(steep)], [[], []]);
  assert.equal(await runAt(c, "3"), true);
});

// ---------- The price-impact limit at the signature ----------

// Swaps to or from symbol go through the real lib/vault.ts swapExactIn; the client's other legs stay scripted. Its
// Soroswap API quotes at signing(amountIn, from, to) and builds the router swap of the quote, and its RPC confirms
// that swap. calls records each API call and each signature.
function realSwaps(c, symbol, signing) {
  const calls = { api: [], signed: 0 };
  const i128 = (value) => sdk.nativeToScVal(BigInt(value), { type: "i128" });
  class Server { async sendTransaction() { return { status: "PENDING" }; } async pollTransaction() { return { status: "SUCCESS", ledger: 99, returnValue: i128(1) }; } }
  const reply = (body) => new Response(JSON.stringify(body), { status: 201 });
  const lib = load("lib/vault.ts", { "@stellar/stellar-sdk": { ...sdk, rpc: { ...sdk.rpc, Server } }, "@/lib/network": network, "@/lib/quant": {},
    "@/components/stellar/walletKit": { signTx: async (xdr) => { calls.signed++; return xdr; } } }, { fetch: async (url, options) => {
    const body = JSON.parse(options.body);
    calls.api.push(url);
    if (url === "/api/soroswap/build") return reply({ xdr: new sdk.TransactionBuilder(new sdk.Account(body.from, "1"), { fee: "100000", networkPassphrase: c.net.passphrase })
      .addOperation(new sdk.Contract(c.net.router).call("swap_exact_tokens_for_tokens", i128(body.quote.amountIn), i128(body.quote.otherAmountThreshold),
        sdk.nativeToScVal([body.quote.assetIn, body.quote.assetOut].map((a) => sdk.Address.fromString(a))), sdk.Address.fromString(body.from).toScVal(), sdk.nativeToScVal(1n, { type: "u64" })))
      .setTimeout(180).build().toXDR() });
    const out = signing(BigInt(body.amount), symbolOf(body.assetIn), symbolOf(body.assetOut));
    return reply({ assetIn: body.assetIn, assetOut: body.assetOut, tradeType: "EXACT_IN", amountIn: body.amount, amountOut: String(out), otherAmountThreshold: String(out * 9950n / 10000n) });
  } });
  const real = lib.vaultClient(c.net).swapExactIn, scripted = c.swapExactIn;
  c.swapExactIn = (owner, amountIn, p, ...rest) => [p[0], p.at(-1)].map(symbolOf).includes(symbol) ? real(owner, amountIn, p, ...rest) : scripted(owner, amountIn, p, ...rest);
  return calls;
}
// Run the legs with a memory store: the result, the leg states and the store.
async function runStored(c, legs) {
  const states = {}, store = panel.pendingStore(() => memoryStorage());
  const result = await panel.runLegs({ client: c, owner: OWNER, generatedAt: ALLOCATION.generated_at, legs, states, store, update: (key, state) => { states[key] = state; } });
  return { result, states, store };
}
// The leg at key failed with message and nothing of it was built, signed or stored; the legs before it stay
// confirmed and stored, and the run stopped there.
function stoppedAt(legs, key, { result, states, store }, calls, message) {
  const at = legs.findIndex((l) => l.key === key);
  assert.ok(at > 0, key);
  assert.equal(result, false);
  assert.deepEqual([states[key].status, states[key].error], ["failed", message]);
  assert.deepEqual([calls.api, calls.signed], [["/api/soroswap/quote"], 0]);
  assert.ok(legs.slice(0, at).every((l) => states[l.key].status === "confirmed"), JSON.stringify(Object.keys(states)));
  assert.ok(legs.slice(at + 1).every((l) => states[l.key] === undefined));
  assert.deepEqual(store.list(OWNER).map((r) => [r.leg, r.outcome.status]), legs.slice(0, at).map((l) => [l.key, "SUCCESS"]));
}
const BUYS = { ...ALLOCATION, ...usdcSource(5000000000n), positions: { eth: { allocation_fraction: .5 }, xlm: { allocation_fraction: .475 }, usdc: { allocation_fraction: .025 } } };

test("a buy whose quote at the signature is above the price-impact limit is not built or signed and stops the run; the legs before it stay confirmed", async () => {
  // The run-start quotes are at the reference rate (impact 0); the real swapExactIn's own quote is 10% below it.
  for (const [net, allocation, symbol, limit] of [[MAINNET_NET, BUYS, "XLM", "1% price-impact limit. Lower the sources' amounts and rebuild or raise the limit (at most 5%)."],
    [TESTNET, ALLOCATION, "tRESERVE", "2% limit of the shallow testnet pool. Lower the sources' amounts and rebuild."]]) {
    const c = client({ net });
    const calls = realSwaps(c, symbol, (amountIn) => amountIn * 18n / 10n);
    const { legs } = execution.testnetLegs(allocation, net);
    const key = `swap:${symbol}`;
    stoppedAt(legs, key, await runStored(c, legs), calls, `${panel.legLabel(legs.find((l) => l.key === key))}: price impact 10.00% is above the ${limit} This leg was not signed.`);
  }
});

test("a sell whose quote at the signature still covers its floor but is above the price-impact limit is not built or signed and stops the run", async () => {
  // The price rose since the valuation: the run-start quotes and the fresh reference quotes are at the new rate,
  // and the sell's signing quote is back at the valued rate, so its minimum still covers the floor.
  const testnet = client({ quote: (amountIn, from) => from === "XLM" ? amountIn / 4n : amountIn * 2n });
  const testnetCalls = realSwaps(testnet, "XLM", (amountIn) => amountIn * 21n / 100n);
  const testnetLegs = execution.testnetLegs(XLM_SOURCE, TESTNET).legs;
  assert.ok(testnetLegs[1].amountIn * 21n / 100n * 9950n / 10000n >= testnetLegs[1].minOut);
  stoppedAt(testnetLegs, "sell:XLM", await runStored(testnet, testnetLegs), testnetCalls,
    "Sell · XLM → USDC: price impact 16.00% is above the 2% limit of the shallow testnet pool. Lower the XLM source's amount and rebuild. This leg was not signed.");
  const mainnet = client({ net: MAINNET_NET, account: HOLDER, quote: (amountIn, from) => from === "ETH" ? amountIn * 3200n : from === "BTC" ? amountIn * 50000n : amountIn * 2n });
  const mainnetCalls = realSwaps(mainnet, "ETH", (amountIn) => amountIn * 3000n);
  const mainnetLegs = execution.testnetLegs(SELLS, MAINNET_NET).legs;
  assert.equal(mainnetLegs[1].amountIn * 3000n * 9950n / 10000n, mainnetLegs[1].minOut); // exactly at the floor
  stoppedAt(mainnetLegs, "sell:ETH", await runStored(mainnet, mainnetLegs), mainnetCalls,
    "Sell · ETH → USDC: price impact 6.25% is above the 1% price-impact limit. Lower the ETH source's amount and rebuild or raise the limit (at most 5%). This leg was not signed.");
});

test("a swap whose quote at the signature is within the price-impact limit is built, signed and confirmed, and the run signs every leg", async () => {
  // 1% below the reference rate, under the testnet's 2% limit.
  const c = client();
  const calls = realSwaps(c, "tRESERVE", (amountIn) => amountIn * 198n / 100n);
  const { legs } = execution.testnetLegs(ALLOCATION, TESTNET);
  const { result, states, store } = await runStored(c, legs);
  assert.equal(result, true);
  assert.deepEqual([calls.api, calls.signed], [["/api/soroswap/quote", "/api/soroswap/build"], 1]);
  assert.ok(legs.every((l) => states[l.key].status === "confirmed"));
  assert.deepEqual(store.list(OWNER).map((r) => r.leg), legs.map((l) => l.key));
});
