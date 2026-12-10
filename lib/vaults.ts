// Vault registry: one entry per vault, with its deployment on each network
// built from that network's manifest (lib/network.ts vaultNetwork), or null
// while the vault is not deployed there. Vault pages live at
// /<slug>/<network> (app/[vault]/[network]); adding a vault is one entry.
//
// Deploying Etesia-TF on mainnet is configuration only: copy its manifest to
// data/mainnet-manifest.json and set
//   mainnet: vaultNetwork(mainnetManifest, { ...MAINNET, wallets, rpcUrl, explorerUrl, faucetUrl: null, indexer, soroswap: OWN_MAINNET.soroswap },
//     { <the manifest's markets>, ...OWN_MAINNET.markets }, OWN_MAINNET.assets)
// (lib/network.ts). app/api/soroswap/[step]/route.ts serves every network that
// has a deployment in this registry, so its swaps then go through the Soroswap API.
// vaultNetwork() rejects a manifest whose passphrase is not mainnet's.
//
// Setting a deployment does not open deposits: `deposits` is the deposit flow's
// own switch per network (hardening item V14). Mainnet deposits stay off until
// the test short is closed (plan D9-13); turning them on is the release that
// also brings the card and the factsheet to the launch list (D9-10).

import { TESTNET, type VaultNetworkConfig } from "@/lib/network";

export const NETWORKS = ["mainnet", "testnet"] as const;
export type Network = (typeof NETWORKS)[number];

export type Vault = {
  slug: string;
  name: string;
  coin: string; // quant universe id of the vault's catalog card
  factsheet: string;
  strategy: string;
  // The card's sentence once mainnet deposits are open (the launch list, D9-10).
  launchStrategy: string;
  // The long/short paragraph of the vault page (D7-24).
  longShort: string;
  networks: Record<Network, VaultNetworkConfig | null>;
  // Whether the deposit flow is open on each network (V14), whatever `networks` holds.
  deposits: Record<Network, boolean>;
};

export const VAULTS: Vault[] = [
  {
    slug: "stellar_tf_vault", name: "Etesia-TF", coin: "etesia-tf", factsheet: "/stellar_tf_vault",
    strategy: "A systematic, long-only trend-following strategy with risk-parity allocation across XLM, AQUA, ETH and BTC. Capital outside the trend positions is held in USTRY reserves and USDC and XLM buffers.",
    // Wording approved by the user in piece 15 ("Full copy (Recommended)").
    launchStrategy: "A systematic trend-following strategy with risk-parity allocation across XLM and AQUA, long only in AQUA, with an XLM short through one Blend pool. Capital outside the trend positions is held in USTRY reserves and USDC and XLM buffers.",
    longShort: "Etesia-TF follows a systematic trend strategy on XLM and AQUA. AQUA is held long only. XLM can be held long, or short: the vault can borrow XLM from one Blend pool against USDC collateral and sell it. Capital outside these positions is held in USTRY and USDC, part of the USDC supplied to Blend. A withdrawal is paid only from the vault's USDC on hand and the USDC collateral it can release, up to the maximum shown; while a short is open, its debt bound can lower that maximum. For more, ask the keeper to free USDC, then withdraw again.",
    networks: { mainnet: null, testnet: TESTNET },
    deposits: { mainnet: false, testnet: true },
  },
];

export const findVault = (slug: string) => VAULTS.find((vault) => vault.slug === slug);
// The card's sentence: the launch list once mainnet deposits are open (D9-10).
export const cardStrategy = (vault: Vault) => vault.deposits.mainnet ? vault.launchStrategy : vault.strategy;
// Whether a deployment's deposit flow is open: its vault's switch on its network.
export const depositsOpen = (net: VaultNetworkConfig) =>
  VAULTS.some((vault) => NETWORKS.some((network) => vault.networks[network]?.vault === net.vault && vault.networks[network]?.passphrase === net.passphrase && vault.deposits[network]));
export const isNetwork = (value: string): value is Network => (NETWORKS as readonly string[]).includes(value);
export const vaultHref = (vault: Vault, network: Network) => `/${vault.slug}/${network}`;
// The Builder's mode from its query string: mainnet unless ?network=testnet.
export const builderNetwork = (search: string): Network => new URLSearchParams(search).get("network") === "testnet" ? "testnet" : "mainnet";
export const builderHref = (network: Network) => network === "mainnet" ? "/" : `/?network=${network}`;
