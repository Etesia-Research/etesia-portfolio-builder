#!/usr/bin/env node
// Testnet only: runs the Builder's own vault client (lib/vault.ts, loaded as the tests load it, with the real SDK)
// outside the browser. The wallet kit is replaced by the Stellar CLI, which signs with a named identity
// (`stellar tx sign --sign-with-key`); no secret is read here. Without --yes it only reads and previews.
//
//   node scripts/headless-vault.cjs <identity> status
//   node scripts/headless-vault.cjs <identity> trustline|deposit <USDC>|withdraw <USDC> [--yes]
//   node scripts/headless-vault.cjs <identity> report <USDC> [--yes]
//
// STELLAR_CONFIG_HOME names the folder that holds the identity; the `stellar` on PATH signs.
// report is the vault page's failed-withdraw report (lib/vault.ts reportWithdraw): it simulates the withdraw (never
// signed), then signs the report's SEP-53 message with `stellar message sign` and sends it straight to the quant
// service as the Builder's proxy does (app/api/quant/[...path]/route.ts): ETESIA_API_URL, bearer ETESIA_API_KEY,
// X-Etesia-Client "shared" (no X-Real-IP here). Without --yes it shows the message and the request only.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const sdk = require("@stellar/stellar-sdk");
const root = path.join(__dirname, "..");

function load(file, imports = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, resolveJsonModule: true },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(name => imports[name] ?? require(name), module, module.exports);
  return module.exports;
}
const cli = (...args) => execFileSync("stellar", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop();
const show = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

async function main() {
  const [identity, mode, amount] = process.argv.slice(2).filter(a => a !== "--yes");
  const yes = process.argv.includes("--yes");
  if (!identity || !["status", "trustline", "deposit", "withdraw", "report"].includes(mode) || (["deposit", "withdraw", "report"].includes(mode) && !amount))
    throw new Error("usage: headless-vault.cjs <identity> status|trustline|deposit <USDC>|withdraw <USDC>|report <USDC> [--yes]");
  const network = load("lib/network.ts", { "@/data/testnet-manifest.json": require(path.join(root, "data/testnet-manifest.json")), "@/data/mainnet-manifest.json": require(require("node:path").join(__dirname, "../data/mainnet-manifest.json")) });
  const net = network.TESTNET;
  if (net.passphrase !== sdk.Networks.TESTNET) throw new Error("Refuse: testnet only");
  const owner = cli("keys", "public-key", identity);
  const signed = [];
  let message = null;
  const base = process.env.ETESIA_API_URL?.trim() || "https://$ETESIA_API_URL";
  const upstream = (endpoint) => new URL(`/v1/${endpoint}`, base.includes("://") ? base : `https://${base}`);
  const headers = (key) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Etesia-Client": "shared" });
  const lib = load("lib/vault.ts", {
    "@/lib/network": network,
    "@/components/stellar/walletKit": {
      signTx: async (xdr, passphrase) => {
        if (!yes || mode === "report" || passphrase !== sdk.Networks.TESTNET) throw new Error("not signed: run with --yes, on testnet, not in report mode");
        return cli("tx", "sign", xdr, "--sign-with-key", identity, "--network", "testnet");
      },
      // The CLI prints the 64-byte SEP-53 signature as padded base64, the string the wallet kit's signedMessage is.
      signMessage: async (text) => {
        console.log(`SEP-53 message:\n${message = text}`);
        if (!yes) throw new Error("not signed");
        return cli("message", "sign", text, "--sign-with-key", identity);
      },
    },
    "@/lib/quant": { quantRequest: async (endpoint, body) => {
      if (!process.env.ETESIA_API_URL || !process.env.ETESIA_API_KEY) throw new Error("set ETESIA_API_URL and ETESIA_API_KEY");
      const method = body === undefined ? "GET" : "POST";
      const response = await fetch(upstream(endpoint), { method, headers: headers(process.env.ETESIA_API_KEY),
        body: body === undefined ? undefined : JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(35000) });
      const result = await response.json().catch(() => null);
      console.log(`${method} ${upstream(endpoint)} -> ${response.status}`, show(result));
      if (!response.ok) throw Object.assign(new Error(`quant answered ${response.status}`), { status: response.status });
      return result;
    } },
  });
  const client = lib.vaultClient(net);
  console.log(`vault ${net.vault} on ${net.label}; owner ${identity} ${owner}`);
  const state = async () => ({ usdc: await client.readUsdcLine(owner), position: await client.readPosition(owner) });
  console.log("before", show(await state()));
  if (mode === "status") return;
  if (mode === "report") {
    // The withdraw the report stands for, simulated; signTx refuses in this mode, so reaching it means it passed.
    const failed = await client.withdraw(owner, amount).catch((err) => err);
    console.log(`withdraw ${amount} USDC, simulated:`, /^not signed/.test(failed?.message) ? "passes (the vault pays it now)" : client.vaultError(failed));
    try {
      const answer = await client.reportWithdraw(owner, lib.toUnits(amount, net.usdc.decimals));
      if (["accepted", "open", "acting"].includes(answer?.status)) await client.readWithdrawReport(answer.id);
    } catch (err) {
      if (yes || !message) throw err;
      const f = Object.fromEntries(message.split("\n").slice(3).map((line) => line.split(": ")));
      console.log("nothing signed or sent; with --yes:", show({ method: "POST", url: String(upstream(`${net.indexer}/withdraw-reports`)), headers: headers("<ETESIA_API_KEY>"),
        body: { owner: f.owner, amount: f.amount, expires: Number(f.expires), nonce: f.nonce, signature: "<base64 SEP-53 signature, 64 bytes>" } }));
    }
    return;
  }
  if (mode !== "trustline") console.log(`preview_${mode}(${amount} USDC):`, String(await client.preview(mode, amount)), "share units");
  if (!yes) return console.log("nothing signed; rerun with --yes to sign and send");
  const onSigned = (envelope) => { signed.push(envelope); console.log("signed", show(envelope)); };
  const receipt = mode === "trustline" ? await client.addUsdcTrustline(owner, "USDC", onSigned) : await client[mode](owner, amount, onSigned);
  console.log("receipt", show(receipt));
  console.log("after", show(await state()));
}
main().catch((err) => { console.error("failed:", err?.message ?? err); process.exit(1); });
