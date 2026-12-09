# Production hardening list

The items the Portfolio Builder closes or dispositions before it serves mainnet (task D7-24). Each item has one state:

- **Closed** — done in the code of this repository, with the test or the observation that shows it.
- **Dispositioned** — decided not to change, with the reason.
- **Waiting** — not done yet, with what it waits for: the user's approval, the revision of the vault contract, the mainnet deployment, or the test short.

Figures marked *observed* were read through the Soroswap API or Horizon, read-only; the route read and the transaction shapes are in `doc/t3-sessions/handoff-14/` of the workspace. The Soroswap API reports no ledger on a quote.

## Mainnet swaps of the Builder's own products

The Builder keeps its product list on mainnet. ETH, BTC, SHX and the EURC cash reserve are not held by the vault, so their trades are swaps that the user signs, through the Soroswap aggregator and not through the vault.

| # | Item | State | Evidence, or what it waits for |
| --- | --- | --- | --- |
| S1 | Mainnet entries of the Builder's own for ETH, BTC, SHX and EURC, beside the copied vault manifest, which stays equal to the vault's. An own entry that repeats a manifest symbol or address is rejected. | Closed | `lib/network.ts` (`OWN_MAINNET`, `vaultNetwork`); `tests/vaults.test.cjs` |
| S2 | Each own entry's contract id is the one of its classic code and issuer. | Closed | `tests/vaults.test.cjs`; *observed* on Horizon: the four assets' `contract_id` equal the registry's |
| S3 | The swap route asks mainnet quotes over the four Soroban venues only (soroswap, aqua, sushi, comet), at 0.5% slippage, and builds only a quote of that shape: every route and every hop on those venues, no classic DEX, no Curve, no gasless trustline, the minimum no lower than the API's. | Closed | `app/api/soroswap/[step]/route.ts`; `tests/soroswap.test.cjs`, where every recorded quote of the route read passes (`tests/fixtures/mainnet-route-read.json`) |
| S4 | The route accepts the quotes that the API labels `aggregator` and those it labels `router`. *Observed:* on mainnet a quote routed through Soroswap pools alone comes back as `router` (three EURC quotes of the route read), carries the same fee and is built as the same `swap_exact_in` call on the aggregator. | Closed | `tests/soroswap.test.cjs`; `handoff-14/build-shape.json` |
| S5 | Before the wallet is asked to sign, the built transaction is checked to be the quoted swap and nothing else: one operation, `swap_exact_in` on the network's aggregator, for the connected account, the quote's two assets and input amount, the quote's minimum, hops on the four venues only; one authorization entry, the account's own, that covers that call and the single transfer of the input amount to the aggregator; a time bound within the API's 180 seconds; a fee within the cap. | Closed | `lib/vault.ts` (`checkBuilt`, `isAggregatorSwap`); `tests/vault.test.cjs`; *observed:* two fresh unsigned builds of the API pass it (`handoff-14/live-check-result.json`) |
| S6 | The aggregator's address is the one of the mainnet manifest. Today it is taken from the Soroswap documentation (“Aggregator v3”) and from the API (`GET /api/mainnet/aggregator`, *observed*), which agree: `CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4`. | Waiting | The mainnet manifest (address and code hash); marked “to be confirmed against the manifest” in `lib/network.ts` |
| S7 | Price impact is measured against a reference quote of the same pair and direction worth about 10 USDC, on mainnet. The earlier measure used one whole unit, or the swap's own amount if smaller, and so read no impact for a sell of less than one ETH or BTC. | Closed | `lib/execution.ts` (`referenceIn`); `tests/execution.test.cjs`; `tests/allocation.test.cjs`, “a sell of less than one ETH or BTC reports its known price impact, not zero, and is refused above the limit” |
| S8 | The price-impact limit is a configuration entry of the network: a value a run starts with and a ceiling. A swap above the limit is not signed, and the message names the limit. Where the ceiling is above the starting value, the Builder user can change the limit for a run, and the code never goes above the ceiling. | Closed | `lib/network.ts`, `lib/execution.ts` (`impactLimit`), `components/TestnetExecution.jsx` (`impactProblem`); `tests/allocation.test.cjs` |
| S9 | The mainnet values of the limit: 100 bps to start with, editable by the Builder user for a run up to a ceiling of 500 bps; the slippage allowance stays 0.5%. The user's decision, in answer to the proposed 200 bps. | Closed | `handoff-14/proposal.md` (the proposal as sent and the answers); `lib/network.ts` (`OWN_MAINNET`) |
| S10 | Each swap leg shows its expected output, its minimum and its price impact before signing, with the network's own wording. | Closed | `components/TestnetExecution.jsx` (`ExecutionPanel`); `tests/allocation.test.cjs` |
| S11 | A product with no route stays in the list and is shown as unavailable: its buy and its trustline are not executed and the other legs run; a sell with no quote stops the run before anything is signed. | Closed | `components/TestnetExecution.jsx` (`runLegs`); `tests/allocation.test.cjs` |
| S12 | The aggregator's own errors are reported in words (paused, route refused, output below the minimum). | Closed | `lib/vault.ts` (`AGGREGATOR_ERRORS`); `tests/vault.test.cjs` |
| S13 | The aggregator's fee is taken from the input and is inside the quoted output; the execution text says so. *Observed:* 10 bps on every quote of the route read. | Closed | `components/TestnetExecution.jsx` |
| S14 | The testnet liquidity top-up is asked for on testnet only. | Closed | `components/TestnetExecution.jsx` (`prepareRun`); `tests/allocation.test.cjs` |
| S15 | The fee cap of an API-built swap (1 XLM) holds on mainnet. *Observed:* the two built transactions carry fees of 47,285 and 107,256 stroops. | Dispositioned | Unchanged; `handoff-14/build-shape.json` |
| S16 | The four issuers do not require authorization of a trustline. *Observed* on Horizon at ledger 65,910,887: `auth_required` false for all four; EURC is revocable by its issuer, SHX's flags are immutable. | Dispositioned | No change; a holder of EURC carries the issuer's right to freeze |
| S17 | The classic DEX is not a route, and Curve is not a venue. All four products have a route over the four Soroban venues at every size read. | Dispositioned | Reading 20 of the plan; the user can ask for a classic-DEX path |
| S18 | The quote call behind the mainnet simulation asks other venues (soroswap, phoenix, aqua, sdex) than the execution path. | Waiting | A change in the quant service, described in the handoff of this stage |
| S19 | The mainnet page runs the execution in place of the simulation as soon as the registry holds a mainnet deployment, and keeps the simulation until then: holdings read from the deployment's assets, sources valued at execution quotes when built, wallet signing on mainnet, the page's mainnet wording, the account check's mainnet wording, and a limit field that can be typed in (the limit applied is stated beside it). | Closed | `components/PortfolioBuilder.jsx` (`executionNet`), `components/TestnetExecution.jsx`, `lib/execution.ts` (`testnetCheck`); `tests/allocation.test.cjs`, `tests/balances.test.cjs`. It takes effect with the vault's mainnet registry entry (mainnet deployment); until then the swap route serves testnet only, so no mainnet swap can be built |
| S20 | The production Soroswap API key's plan carries a run's quotes. *Observed:* the present key allows a burst of 5 requests and 1 request a second; a leg asks for two quotes before the run and two at signing. | Waiting | The mainnet deployment (production services) |
| S21 | The tests run from one command. | Closed | `package.json` (`test`) |
| S22 | A signed transaction that could still be included is recorded for its own network only. An address is the same on both networks, so a record shared between them could be judged expired by the other network and dropped, which would lift the guard against signing a leg twice. | Closed | `components/TestnetExecution.jsx` (`pendingStore`, the panel keyed by network); `tests/allocation.test.cjs` |
| S23 | An allocation built on one network never reaches the other network's execution: it is dropped when the network is switched. A cash reserve with no market on the execution network blocks the build. | Closed | `components/PortfolioBuilder.jsx` (`selectNetwork`, `reserveValid`); `tests/allocation.test.cjs` |
| S24 | A mainnet build has no cap on its capital. The 100 USDC cap of a testnet build belongs to the testnet liquidity Etesia supplies; on mainnet the price-impact limit (S10, S11) refuses a swap the pools cannot carry. | Dispositioned | The user can ask for a cap |
| S25 | Before a build, the amount fields on mainnet show the daily-close value; the build values the sources at execution quotes (S19). A one-unit quote of ETH or BTC is far above the pools' depth, and the API key allows one request a second (S20). | Dispositioned | The page says so beside the fields |

## The vault on mainnet

| # | Item | State | Evidence, or what it waits for |
| --- | --- | --- | --- |
| V1 | Messages for the revision's errors. | Waiting | The revision of the vault contract |
| V2 | Dashboard with live vault metrics: NAV, share price, holdings, supply, collateral, debt, health factor, short size, each with its ledger and a stated refresh interval. | Waiting | The revision |
| V3 | Rebalance history with transaction hashes. | Waiting | The revision |
| V4 | Contract status panel: addresses, WASM hash, upgradable or locked, upgrade authority, with explorer links. | Waiting | The revision; the mainnet deployment for the addresses and the hash |
| V5 | The “audit underway” warning, shown with the deposit flow until the lock. | Waiting | The revision |
| V6 | A withdraw above `max_withdraw` shows the maximum, and the owner and the amount are reported to the backend. | Waiting | The revision |
| V7 | No button for `redeem_in_kind`. | Waiting | The revision |
| V8 | Long/short copy. | Waiting | The revision |
| V9 | The flows exercised on testnet against the revision. | Waiting | The revision on testnet |
| V10 | The vault's mainnet registry entry, from the copied mainnet manifest with its checksum. | Waiting | The mainnet deployment |
| V11 | Mainnet endpoints of the entry: RPC, explorer, indexer path; wallets offered on mainnet. | Waiting | The mainnet deployment |
| V12 | The production URL serves mainnet data, and displayed metrics equal onchain reads at a recorded ledger. | Waiting | The mainnet deployment |
| V13 | The mainnet deposit flow goes live. | Waiting | The test short closed |

## Kept as it is

| # | Item | State | Reason |
| --- | --- | --- | --- |
| K1 | The Soroswap API key stays on the server; the route forwards only allowlisted fields and passes the API's status codes through. | Dispositioned | Already so; `tests/soroswap.test.cjs` |
| K2 | A signed transaction that could still be included is never signed again; its hash is stored until it resolves. | Dispositioned | Already so; `tests/execution.test.cjs` |
| K3 | The package release-age rule of `pnpm-workspace.yaml` stays on. | Dispositioned | No dependency was added or updated |
| K4 | The testnet check of a built swap (the router call) is unchanged. | Dispositioned | Test funds only; the mainnet check is S5 |
| K5 | The `partner` argument of the built swap is not checked. *Observed:* the API passes its key's partner id with 0 bps, and the fee taken is 10 bps. | Dispositioned | The fee comes out of the input before routing, and the checked minimum is what the account receives at least, so a different fee cannot take more than the 0.5% between the expected output and the minimum |
