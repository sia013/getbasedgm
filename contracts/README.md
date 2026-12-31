# GM smart contract

**Deployed on Base mainnet:** `0x252d1b8e53e3098607f53402f0616a6c63c66b97`
- Deployer: `0x1598c1F14d4563D0F2A27d9c125E43e73Bac3e55`
- Deploy tx: `0xddc84c33be158dd4d02d5057851710f2e1ada91e86c8d2e6b9cd95105350f056` (block 77695364, gas used 367,887)
- Runtime code matches the compiled `GMOnBase` code except the IPFS metadata hash (Remix compile).
- Basescan: https://basescan.org/address/0x252d1b8e53e3098607f53402f0616a6c63c66b97
- The app's GM button calls `gm()` on this contract (ERC-8021 attribution suffix appended when simulation allows); server validation checks the `GM` event. Source verification on Basescan is still to do (see below).


`GM.sol` contains `GMOnBase`: a minimal, no-funds GM contract for Base.

- `gm()` — once per UTC day per address; tracks streak + lifetime total
- `hasGMedToday(address)`, `getStreak(address)`, `userStats(address)`,
  `globalStats()`, `totalGMs()`, `totalUsers()`
- Event: `GM(address indexed user, uint64 streak, uint64 total, uint256 timestamp)`
- No owner, no admin, no payable/receive/withdraw, no external calls.
  The contract can never hold or move funds.

Compiled with solc 0.8.28, optimizer 200 runs, no warnings.
Deployed code: 1,455 bytes. Local-EVM (ganache) tests: 14/14 passed
(`node compile-and-test.mjs` after `npm install` in this folder) —
first GM, same-day revert, streak increment, streak lapse/reset,
global counters, event emission, plain-ETH rejection.
Local deployment used 367,887 gas; at recent Base gas prices that is
well under one US cent (gas price varies — check before confirming).

Files: `GM.sol` (source), `GM.abi.json`, `GM.bytecode.txt`
(deployment bytecode), `compile-and-test.mjs`.

## Deploy it yourself (recommended: Remix)

You deploy from your own main wallet so the deployer on Basescan is you.
Never share your seed phrase or private key with anyone — deployment only
needs your wallet to sign one transaction.

1. Open https://remix.ethereum.org and create a file `GM.sol`; paste the
   contents of this folder's `GM.sol`.
2. Solidity Compiler tab: compiler `0.8.28`, optimization **on**, 200 runs.
   Compile `GMOnBase`.
3. Deploy & Run tab: Environment = **Browser Extension** (your wallet; older Remix called this Injected Provider),
   make sure the wallet is on **Base** (chain 8453) and the selected
   account is your main address `0x1598…3e55`.
4. Select contract `GMOnBase`, click **Deploy**, confirm in your wallet.
5. Copy the deployed contract address and send it to Muse — the app's GM
   button will then be wired to call `gm()` on your contract (with the
   attribution suffix appended, as now), and the feed/leaderboard can read
   streaks from chain.

Alternative for later: an in-app "Deploy GM contract" button that sends the
deployment transaction from the connected wallet. Remix is recommended for
the first deploy because you can read the exact source you are deploying.

## Verify on Basescan

1. Open the contract on https://basescan.org → **Contract** → **Verify
   and Publish**.
2. Compiler `0.8.28`, optimization **Yes**, 200 runs, license MIT.
3. Paste the same `GM.sol` source (single file, no imports, no constructor
   arguments). Submit — it should verify as an exact match.
