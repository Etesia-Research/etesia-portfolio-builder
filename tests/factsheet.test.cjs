const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const { renderToStaticMarkup } = require("react-dom/server");

const network = loadTs("lib/network.ts", { "@/data/testnet-manifest.json": require(path.join(__dirname, "../data/testnet-manifest.json")), "@/data/mainnet-manifest.json": require(require("node:path").join(__dirname, "../tests/fixtures/mainnet-draft.json")) });
const vaults = loadTs("lib/vaults.ts", { "@/lib/network": network });
function loadTs(file, imports) {
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(name => imports[name] ?? require(name), module, module.exports);
  return module.exports;
}

function pageWith(weights, report, registry = vaults) {
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../app/stellar_tf_vault/page.tsx"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", "process", "fetch", code)(name => name === "@/lib/vaults" ? registry : require(name), module, module.exports,
    { env: { ETESIA_API_URL: "quant.example.test", ETESIA_API_KEY: "private-test-key" } },
    async url => {
      const data = String(url).endsWith("/weights") ? weights : report;
      return data ? Response.json(data) : new Response("private upstream error", { status: 503 });
    });
  return Object.assign(module.exports.default, { metadata: module.exports.metadata });
}

const snapshot = {
  status: "valid", market_data_as_of: "2026-09-19T00:00:00Z", decision_time: "2026-09-19T01:00:00Z",
  weights: { xlm: .25, aqua: .25, eth: .25, btc: .25 },
  allocation_fractions: { xlm: 0, aqua: 0, eth: 0, btc: 0, ustry: .95, usdc: .025, xlm_buffer: .025 },
  parameters: { proprietary: "private-model-parameter" },
};
const report = {
  run_id: "a".repeat(20), start: "2020-01-01", end: "2026-09-19", published_at: "2026-09-19T12:00:00Z",
  stale: true, metrics: { cagr: null, sharpe: 0, annualized_volatility: null, maximum_drawdown: .2, blocked_decisions: 10 },
};

test("factsheet preserves zero allocation, null metrics and stale report dates without exposing research parameters", async () => {
  const html = renderToStaticMarkup(await pageWith(snapshot, report)());
  assert.match(html, /0\.00%/);
  assert.match(html, /95\.00%/);
  assert.match(html, /<dd>0\.00<\/dd>/);
  assert.match(html, /<dd>—<\/dd>/);
  assert.match(html, /Stale report/);
  assert.match(html, new RegExp(`/api/quant/vault/backtests/${report.run_id}/files/pdf`));
  assert.doesNotMatch(html, /private-test-key|private-model-parameter|private upstream error/);
  assert.match(html, /href="\/stellar_tf_vault\/mainnet"/);
  assert.match(html, /href="\/stellar_tf_vault\/testnet"/);
});

test("blocked and unavailable allocations never become zero holdings, while reports fail independently", async () => {
  const blocked = renderToStaticMarkup(await pageWith({ ...snapshot, status: "blocked" }, report)());
  assert.match(blocked, /latest model allocation is blocked/);
  assert.doesNotMatch(blocked.split('id="research"')[0], /95\.00%|0\.00%/);
  assert.match(blocked, /Historical workbook/);
  const unavailable = renderToStaticMarkup(await pageWith(null, null)());
  assert.match(unavailable, /Current allocations are temporarily unavailable/);
  assert.match(unavailable, /backtest report is temporarily unavailable/);
  assert.doesNotMatch(unavailable, /files\/pdf|files\/xlsx|private upstream error/);
  const allocationOnly = renderToStaticMarkup(await pageWith(snapshot, null)());
  assert.match(allocationOnly, /95\.00%/);
  assert.match(allocationOnly, /backtest report is temporarily unavailable/);
});

test("the release that opens mainnet deposits brings the factsheet universe to the launch list: XLM and AQUA, with USTRY and USDC; no XLM buffer", async () => {
  const launch = (open) => ({ ...vaults, findVault: (slug) => ({ ...vaults.findVault(slug), deposits: { mainnet: open, testnet: true } }) });
  const universe = (html) => [...html.split('class="factsheet-universe"')[1].split("</table>")[0].matchAll(/<span>(\w+)<small>/g)].map(m => m[1]);
  const before = renderToStaticMarkup(await pageWith(snapshot, report, launch(false))());
  assert.deepEqual(universe(before), ["XLM", "AQUA", "ETH", "BTC"]);
  assert.match(before, /Four selected assets\./);
  assert.match(before, /ETH and BTC research uses underlying asset price history/);
  const after = renderToStaticMarkup(await pageWith(snapshot, report, launch(true))());
  assert.deepEqual(universe(after), ["XLM", "AQUA"]);
  assert.match(after, /Two selected assets\./);
  assert.doesNotMatch(after, /ETH|BTC|Ethereum|Bitcoin/);
  for (const sleeve of ["XLM · trend", "AQUA · trend", "USTRY · reserve", "USDC · settlement buffer + Blend lending"]) assert.ok(after.includes(sleeve), sleeve);
  // The XLM buffer left the vault's targets (t3-map-v2): no row and no sentence for it, whatever the snapshot holds.
  for (const html of [before, after]) assert.ok(!html.includes("network fee") && !html.includes("XLM support"), html);
  // A211: the two long-only sentences are replaced at the same release.
  assert.ok(before.includes("without taking short positions") && !after.includes("without taking short positions"));
  assert.ok(after.includes("AQUA is held long only; XLM can also be held short, borrowed from one Blend pool."));
  // D9-09: the gate on the engine's shorts is lifted; the header names the long/short vault, and no sentence says the shorts are off.
  assert.ok(after.includes("A systematic, long/short approach to digital assets.") && after.includes("Systematic · long/short"));
  assert.ok(!after.includes("not enabled yet") && !after.includes("long-only approach") && !after.includes("Systematic · long-only"));
  const description = (open) => { const page = pageWith(snapshot, report, launch(open)); return page.metadata.description; };
  assert.match(description(false), /long-only trend strategy/);
  assert.equal(description(true), "Explore the Etesia-TF trend strategy, long only in AQUA and long or short in XLM, its selected universe, risk-parity allocation and historical research reports.");
  // The vault is live: no sentence calls the page a preview or the vault not operating.
  assert.ok(after.includes("Vault live on Stellar mainnet · simulated backtest") && after.includes("This research is not the vault&#x27;s actual results"), after);
  assert.ok(!after.includes("Under construction") && !after.includes("not an operating vault"));
  // As released, mainnet deposits are on: the factsheet shows the launch list.
  assert.deepEqual(universe(renderToStaticMarkup(await pageWith(snapshot, report)())), ["XLM", "AQUA"]);
});

test("a negative XLM fraction is the short: labelled so and counted by its size", async () => {
  const short = { ...snapshot, allocation_fractions: { xlm: -.2, aqua: .1, ustry: .4, usdc: .675, xlm_buffer: .025 } };
  const html = renderToStaticMarkup(await pageWith(short, report)());
  assert.ok(html.includes("XLM · short") && !html.includes("XLM · trend"), html);
  assert.ok(html.includes("<strong>30.00%</strong><span>allocated to trend positions"), html);
  assert.ok(html.includes("width:20%"), html);
});
