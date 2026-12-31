# GM Hub on Base ☀️

A small non-custodial DeFi hub on [Base](https://base.org): say GM onchain every day, swap, lend/borrow, and provide liquidity — straight from your wallet.

**Live app:** https://getbasedgm.vercel.app
**GM contract (verified):** [0x252d1b8e53e3098607f53402f0616a6c63c66b97](https://basescan.org/address/0x252d1b8e53e3098607f53402f0616a6c63c66b97)

## Features

- **Daily GM** — one onchain GM per UTC day per wallet via the `GMOnBase` contract, with streaks, lifetime totals, a global feed and leaderboard. A GM is recorded in the feed only after server-side onchain verification (successful receipt, sender match, contract event), deduped by tx hash.
- **Swap** — Uniswap v3 on Base (direct contract integration, no API key): QuoterV2 quotes across fee tiers and two-hop routes, SwapRouter02 execution, slippage controls, minimum-received and price-impact warnings. Tokens: ETH, USDC, WETH, cbBTC, DAI.
- **Earn** — Aave V3 lend/borrow on Base: live market data (supply/borrow APY, LTV, liquidation threshold), position view with health factor, health-factor previews with hard blocks on dangerous actions. Assets: ETH/WETH, USDC, cbBTC.
- **Liquidity** — Uniswap v3 full-range positions on ETH/USDC, cbBTC/USDC and ETH/cbBTC pools: create, increase, decrease/remove, collect fees, with impermanent-loss disclosure.
- **Dark mode**, mobile-friendly, English UI. No build step.

## Safety model

- **Non-custodial** — funds move directly between your wallet and the Uniswap/Aave/GM contracts. The app never holds tokens.
- **Exact-amount approvals only**, as separate labelled steps. Never unlimited.
- **Simulation before signing** — every action is `eth_call`-simulated first, with re-quotes/re-reads before execution.
- **Clear risk warnings** — slippage, price impact, health factor and liquidation risk are shown before you confirm.
- The GM contract holds no funds and has no admin/owner functions.

## Tech

- Static front end: `index.html`, `swap.js`, `earn.js`, `liquidity.js` (vanilla JS, injected wallet, Base mainnet 8453).
- Serverless API: `api/gm.js` + `lib/gm.js` (Vercel Functions), GM records in Vercel Blob (one JSON blob per verified GM).
- Contract: `contracts/GM.sol` (`GMOnBase`, Solidity 0.8.28, optimizer 200), compiled and tested locally (`contracts/compile-and-test.mjs`).

## Run / deploy

Static files can be served by any static host; the feed/leaderboard API needs Vercel (or compatible serverless) with a Vercel Blob store connected. The API reads the Blob token from the `BLOB_READ_WRITE_TOKEN` environment variable (name only — set your own value in your deployment). Without it, the app still works and the feed degrades gracefully.

```bash
npm install        # @vercel/blob for the API
# deploy with Vercel, or serve index.html locally for the front end
```

## License

MIT — see [LICENSE](LICENSE). Not financial advice; DeFi carries risk, including liquidation and impermanent loss.
