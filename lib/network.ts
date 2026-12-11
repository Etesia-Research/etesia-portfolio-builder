// Network configuration for the Builder routes.
//
// doc-checked: developers.stellar.org "Networks" (passphrases, public RPC and
//   Horizon endpoints for testnet). The testnet values come from the copied
//   pre-reset deployment manifest (data/testnet-manifest.json, sha256
//   67baa8579f4b7c88d90d917f536e267d06c66db00e6f1b7215f1389b984ed3a7, copied
//   from etesia-vault/deploy/testnet/t3-vault-r2.json), so the vault
//   and USDC ids cannot drift from the deployed contracts, and the manifest's
//   passphrase must match the network it is used on.

import manifest from "@/data/testnet-manifest.json";
import mainnetManifest from "@/data/mainnet-manifest.json";

export type ManifestAsset = {
  address: string;
  symbol: string;
  kind: string;
  decimals: number;
  classic?: string;
  stand_in?: string;
};

export type NetworkConfig = {
  label: string;
  passphrase: string;
  horizonUrl: string;
  // Wallet display kinds offered on this network (see walletKit.ts).
  wallets: readonly string[];
};

// A deployed vault on one network: its manifest's contracts plus that
// network's endpoints. Only vaultNetwork() builds one, from a manifest.
export type VaultNetworkConfig = NetworkConfig & {
  epoch: string;
  rpcUrl: string;
  explorerUrl: string;
  faucetUrl: string | null;
  // Quant API path of the vault's indexed views.
  indexer: string;
  vault: string;
  // The manifest's pricing contract (provider.id) and DeFindex adapter
  // (adapter.id, null while the manifest names none). The status panel reads
  // their state from the chain.
  pricing: string;
  adapter: string | null;
  usdc: { contract: string; code: string; issuer: string; decimals: number };
  assets: Record<string, ManifestAsset>;
  // The manifest's Soroswap router: the contract every API-built testnet swap
  // must invoke (lib/vault.ts checks the built transaction before signing).
  router: string;
  // Soroswap Aggregator API settings of this network's swaps. The Builder's
  // /api/soroswap route forces protocols and slippageBps from here.
  soroswap: {
    network: "testnet" | "mainnet"; protocols: string[]; slippageBps: number;
    // Set: the API builds every swap as swap_exact_in on this Aggregator v3
    // contract, and quotes labelled "aggregator" or "router" are both accepted.
    // Absent: the manifest router's swap_exact_tokens_for_tokens, "router" quotes only.
    aggregator?: string;
    // Price-impact limit a run starts with: a swap above the limit is not signed.
    impactLimitBps: number;
    // Hard ceiling of the limit: above impactLimitBps the Builder user may raise
    // the limit for a run up to it; equal to it, the limit is fixed.
    impactLimitMaxBps: number;
    // USDC units of value of the reference quote that price impact is measured
    // against. Absent: one whole unit of the asset sold, or the swap's amount if smaller.
    referenceUsdc?: bigint;
  };
  // Universe id -> manifest symbol of the asset bought for it on this network.
  // Only these products have a market here; the vault and USDC need none.
  markets: Record<string, string>;
};

// Every network's deployment manifest has the shape of the testnet one.
export type Manifest = typeof manifest;
export type Endpoints = NetworkConfig & Pick<VaultNetworkConfig, "rpcUrl" | "explorerUrl" | "faucetUrl" | "indexer" | "soroswap">;

export const MAINNET: NetworkConfig = {
  label: "Stellar mainnet",
  passphrase: "Public Global Stellar Network ; September 2015",
  horizonUrl: "https://horizon.stellar.org",
  wallets: ["Freighter", "Albedo", "xBull", "Lobstr Vault", "HOT Wallet"],
};

// The flagship vault of a manifest on the given network. A manifest for
// another network is rejected, so one network's contracts never get another's passphrase.
// The own entries join the manifest's assets, which stay exactly the manifest's,
// so an own entry may not repeat a manifest symbol or address.
// Each market must name an asset of the manifest or an own entry.
export function vaultNetwork(source: Manifest, network: Endpoints, markets: Record<string, string> = {}, own: ManifestAsset[] = []): VaultNetworkConfig {
  if (source.passphrase !== network.passphrase)
    throw new Error(`Manifest passphrase "${source.passphrase}" is not ${network.label}`);
  const listed = source.assets as ManifestAsset[];
  for (const asset of own)
    if (listed.some((entry) => entry.symbol === asset.symbol || entry.address === asset.address))
      throw new Error(`Own asset ${asset.symbol} is already a manifest asset`);
  // Asset registry keyed by symbol, generated from the manifest at build time.
  const assets: Record<string, ManifestAsset> = Object.fromEntries(
    [...listed, ...own].map((asset) => [asset.symbol, asset])
  );
  const [usdcCode, usdcIssuer] = (assets.USDC.classic ?? "").split(":");
  if (assets.USDC.address !== source.vaults.flagship.usdc || !usdcIssuer)
    throw new Error("Manifest USDC does not match the flagship vault");
  for (const symbol of Object.values(markets))
    if (!assets[symbol]) throw new Error(`Market asset ${symbol} is not in the manifest`);
  return {
    ...network,
    epoch: source.network_epoch,
    vault: source.vaults.flagship.id,
    pricing: source.provider.id,
    adapter: (source as Manifest & { adapter?: { id: string } }).adapter?.id ?? null,
    usdc: { contract: assets.USDC.address, code: usdcCode, issuer: usdcIssuer, decimals: assets.USDC.decimals },
    assets,
    router: source.aggregator_config.soroswap_router,
    markets,
  };
}

export const TESTNET = vaultNetwork(manifest, {
  label: "Stellar testnet",
  passphrase: "Test SDF Network ; September 2015",
  horizonUrl: "https://horizon-testnet.stellar.org",
  // Only wallets that report their network or accept a pinned passphrase.
  wallets: ["Freighter", "xBull"],
  rpcUrl: "https://soroban-testnet.stellar.org",
  explorerUrl: "https://stellar.expert/explorer/testnet",
  faucetUrl: "https://testnet.blend.capital",
  indexer: "vaults/flagship",
  // Testnet quotes come only from Soroswap pools (soroswap-docs api/quickstart
  // "Testnet"); GET /protocols?network=testnet returned ["soroswap","sdex"] on
  // 2026-11-11. 50 bps is the 0.5% bound of every other leg.
  // The shallow testnet pools keep a fixed 2% price-impact limit.
  soroswap: { network: "testnet", protocols: ["soroswap"], slippageBps: 50, impactLimitBps: 200, impactLimitMaxBps: 200 },
}, { xlm: "XLM", ustry: "tRESERVE" });

// The Builder's own mainnet entries for the products its list offers and the
// vault's manifest does not hold. Their swaps are signed by the user and go
// through the Soroswap aggregator, not through the vault. Contract ids and
// issuers are those of lib/assets.ts ASSET_CONTRACTS.
// The aggregator address is from soroswap-docs "Aggregator v3" and
// GET /api/mainnet/aggregator; mainnetDeployment refuses a mainnet manifest that names another.
// The venue list is the four Soroban venues, without Curve and without the
// classic DEX (soroswap-docs aggregator/supported-amms, api/sdex). The
// price-impact limit defaults to 100 bps and the Builder user may raise it for
// a run up to the 500 bps ceiling; the reference quote is worth 10 USDC.
export const OWN_MAINNET: { assets: ManifestAsset[]; markets: Record<string, string>; soroswap: VaultNetworkConfig["soroswap"] } = {
  assets: [
    { address: "CBH4M45TQBLDPXOK6L7VYKMEJWFITBOL64BN3WDAIIDT4LNUTWTTOCKF", symbol: "ETH", kind: "Builder product", decimals: 7, classic: "ETH:GBFXOHVAS43OIWNIO7XLRJAHT3BICFEIKOJLZVXNT572MISM4CMGSOCC" },
    { address: "CAO7DDJNGMOYQPRYDY5JVZ5YEK4UQBSMGLAEWRCUOTRMDSBMGWSAATDZ", symbol: "BTC", kind: "Builder product", decimals: 7, classic: "BTC:GDPJALI4AZKUU2W426U5WKMAT6CN3AJRPIIRYR2YM54TL2GDWO5O2MZM" },
    { address: "CCKCKCPHYVXQD4NECBFJTFSCU2AMSJGCNG4O6K4JVRE2BLPR7WNDBQIQ", symbol: "SHX", kind: "Builder product", decimals: 7, classic: "SHX:GDSTRSHXHGJ7ZIVRBXEYE5Q74XUVCUSEKEBR7UCHEUUEK72N7I7KJ6JH" },
    { address: "CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV", symbol: "EURC", kind: "Builder product", decimals: 7, classic: "EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2" },
  ],
  markets: { eth: "ETH", btc: "BTC", shx: "SHX", eurc: "EURC" },
  soroswap: { network: "mainnet", protocols: ["soroswap", "aqua", "sushi", "comet"], slippageBps: 50, aggregator: "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4", impactLimitBps: 100, impactLimitMaxBps: 500, referenceUsdc: BigInt(100000000) },
};

// The vault's mainnet deployment, from data/mainnet-manifest.json: a byte copy of a
// manifest of etesia-vault/deploy/mainnet/ (tests/vaults.test.cjs checks the copy).
// Deploying is replacing that file with the deployed manifest; no code changes. While
// the copy names no flagship vault (the draft of 2026-12-09), there is no deployment
// and the mainnet vault page says "not deployed".
// The RPC is public and needs no key, since the browser calls it: mainnet.sorobanrpc.com,
// which the Stellar docs name for reads without a signup ("RPC providers"). Lobstr is
// not offered: its module cannot report its network, so the check would block every signature.
// The indexed views and the withdraw reports go to the mainnet quant service (the
// "mainnet/" prefix of app/api/quant/[...path]/route.ts).
export const MAINNET_ENDPOINTS: Endpoints = {
  ...MAINNET,
  wallets: MAINNET.wallets.filter((kind) => kind !== "Lobstr Vault"),
  rpcUrl: "https://mainnet.sorobanrpc.com",
  explorerUrl: "https://stellar.expert/explorer/public",
  faucetUrl: null,
  indexer: "mainnet/vaults/flagship",
  soroswap: OWN_MAINNET.soroswap,
};
// The launch list's markets and the Builder's own; the swaps go to the manifest's
// aggregator, which must be the Aggregator v3 of OWN_MAINNET (hardening item S6).
export function mainnetDeployment(source: unknown): VaultNetworkConfig | null {
  const deployed = source as Manifest & { vaults?: { flagship?: { id?: string } } };
  if (!deployed.vaults?.flagship?.id) return null;
  if (deployed.aggregator !== OWN_MAINNET.soroswap.aggregator)
    throw new Error(`Mainnet manifest aggregator ${deployed.aggregator} is not Soroswap's Aggregator v3 ${OWN_MAINNET.soroswap.aggregator}`);
  return vaultNetwork(deployed, MAINNET_ENDPOINTS, { xlm: "XLM", aqua: "AQUA", ustry: "USTRY", ...OWN_MAINNET.markets }, OWN_MAINNET.assets);
}
export const MAINNET_VAULT = mainnetDeployment(mainnetManifest);
