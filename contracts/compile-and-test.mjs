// Compiles GM.sol with solc (optimizer on, 200 runs), writes GM.abi.json +
// GM.bytecode.txt, then runs logic tests on a local ganache EVM.
// Usage: node compile-and-test.mjs
import solc from "solc";
import ganache from "ganache";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "GM.sol"), "utf8");

const input = {
  language: "Solidity",
  sources: { "GM.sol": { content: source } },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
};
const out = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = (out.errors || []).filter((e) => e.severity === "error");
const warnings = (out.errors || []).filter((e) => e.severity !== "error");
if (warnings.length) console.log("warnings:", warnings.map((w) => w.message));
if (errors.length) { console.error(errors); process.exit(1); }
const c = out.contracts["GM.sol"].GMOnBase;
const abi = c.abi;
const bytecode = "0x" + c.evm.bytecode.object;
const deployedSize = c.evm.deployedBytecode.object.length / 2;
writeFileSync(join(here, "GM.abi.json"), JSON.stringify(abi, null, 2) + "\n");
writeFileSync(join(here, "GM.bytecode.txt"), bytecode + "\n");
console.log(`compiled OK · solc ${solc.version()} · deployment bytecode ${(bytecode.length - 2) / 2} bytes · deployed code ${deployedSize} bytes`);
console.log("functions:", abi.filter((x) => x.type === "function").map((x) => x.name).join(", "));

// --- local EVM tests ---
const provider = ganache.provider({ logging: { quiet: true } });
let id = 0;
const rpc = (method, params) => provider.request({ method, params });
const accounts = await rpc("eth_accounts", []);
const [alice, bob] = accounts;

// minimal ABI helpers
const sel = {};
for (const item of abi) {
  if (item.type !== "function") continue;
  const sig = `${item.name}(${item.inputs.map((i) => i.type).join(",")})`;
  // keccak via ganache's web3? use sha3 from provider: eth_call to precompile not available; hardcode via solc? compute with js-sha3 if present in ganache deps
  sel[item.name] = sig;
}
// js-sha3 ships with ganache's dependency tree
const sha3 = (await import("js-sha3")).default;
const keccak256 = sha3 && sha3.keccak256;
let selector;
if (keccak256) {
  selector = (sig) => "0x" + keccak256(sig).slice(0, 8);
} else {
  // fallback: known selectors computed offline are not available; fail loudly
  throw new Error("keccak256 not available for selectors");
}
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const addrWord = (a) => a.toLowerCase().slice(2).padStart(64, "0");
const call = async (to, data, from) => rpc("eth_call", [{ to, data, from }, "latest"]);
const send = async (from, to, data) => {
  const hash = await rpc("eth_sendTransaction", [{ from, to, data, gas: "0x30000" }]);
  let receipt = null;
  while (!receipt) receipt = await rpc("eth_getTransactionReceipt", [hash]);
  return receipt;
};
const words = (hex) => {
  const out = [];
  for (let i = 2; i + 64 <= hex.length; i += 64) out.push(BigInt("0x" + hex.slice(i, i + 64)));
  return out;
};

let passed = 0, failed = 0;
const check = (name, cond) => { console.log((cond ? "PASS" : "FAIL") + " " + name); cond ? passed++ : failed++; };

// deploy
const deployHash = await rpc("eth_sendTransaction", [{ from: alice, data: bytecode, gas: "0x100000" }]);
let deployReceipt = null;
while (!deployReceipt) deployReceipt = await rpc("eth_getTransactionReceipt", [deployHash]);
const addr = deployReceipt.contractAddress;
console.log("deployed locally at", addr, "· deploy gas used", Number(BigInt(deployReceipt.gasUsed)));
check("deploy succeeds", deployReceipt.status === "0x1");

// day 0: alice GMs
let r = await send(alice, addr, selector(sel.gm));
check("alice first gm succeeds", r.status === "0x1");
check("gm event emitted", r.logs.length === 1);
let stats = words(await call(addr, selector(sel.userStats) + addrWord(alice), alice));
check("alice total=1 streak=1", stats[2] === 1n && stats[1] === 1n);
check("hasGMedToday alice = true", BigInt(await call(addr, selector(sel.hasGMedToday) + addrWord(alice), alice)) === 1n);

// same day again -> revert (eth_call should throw / send receipt status 0)
let reverted = false;
try { await call(addr, selector(sel.gm), alice); } catch { reverted = true; }
check("second gm same day reverts", reverted);

// bob GMs same day
r = await send(bob, addr, selector(sel.gm));
check("bob first gm succeeds", r.status === "0x1");
let g = words(await call(addr, selector(sel.globalStats), alice));
check("globalStats gms=2 users=2", g[0] === 2n && g[1] === 2n);

// next UTC day: alice streak -> 2
await rpc("evm_increaseTime", [86400]);
await rpc("evm_mine", []);
check("streak still current next morning (yesterday)", BigInt(await call(addr, selector(sel.getStreak) + addrWord(alice), alice)) === 1n);
r = await send(alice, addr, selector(sel.gm));
stats = words(await call(addr, selector(sel.userStats) + addrWord(alice), alice));
check("alice streak=2 total=2 next day", stats[1] === 2n && stats[2] === 2n);

// skip two days: streak lapses to 0, next gm resets to 1
await rpc("evm_increaseTime", [2 * 86400]);
await rpc("evm_mine", []);
check("lapsed streak reads 0", BigInt(await call(addr, selector(sel.getStreak) + addrWord(alice), alice)) === 0n);
r = await send(alice, addr, selector(sel.gm));
stats = words(await call(addr, selector(sel.userStats) + addrWord(alice), alice));
check("streak resets to 1 after gap, total=3", stats[1] === 1n && stats[2] === 3n);
g = words(await call(addr, selector(sel.globalStats), alice));
check("globalStats gms=4 users=2", g[0] === 4n && g[1] === 2n);

// no payable: sending ETH with gm() must revert; plain ETH transfer must revert
let ethReverted = false;
try {
  const h = await rpc("eth_sendTransaction", [{ from: bob, to: addr, value: "0x1", gas: "0x30000" }]);
  let rec = null; while (!rec) rec = await rpc("eth_getTransactionReceipt", [h]);
  ethReverted = rec.status === "0x0";
} catch { ethReverted = true; }
check("contract rejects plain ETH (holds no funds)", ethReverted);

console.log(`\n${passed} passed, ${failed} failed`);
await provider.disconnect();
process.exit(failed ? 1 : 0);
