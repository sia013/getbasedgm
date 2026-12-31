// Shared GM verification + storage for the serverless API.
//
// A GM is recorded only after onchain verification against Base mainnet.
// Two kinds are accepted:
//  1. Contract GM (current): successful receipt, from == claimed address,
//     to == GM contract, value 0, calldata starts with the gm() selector
//     (0xc0129d43, from contracts/GM.abi.json) and ends with the ERC-8021
//     attribution suffix, and the receipt carries the contract's
//     GM(address,uint64,uint64,uint256) event for the claimed address.
//  2. Legacy self-send GM (pre-contract): to == from, value 0, calldata
//     starts with "GM" (0x474d) and ends with the attribution suffix.
//     (The first real GM carried "GM ☀️" + suffix, so we check
//     prefix+suffix, not one exact payload.)
//
// Storage adapter: Vercel Blob (one JSON blob per GM, keyed by tx hash,
// which also gives dedupe). If no Blob token is configured the API reports
// configured:false and the UI degrades honestly — no fake global data.

import { put, list } from "@vercel/blob";

const BUILDER_CODE = "bc_a1j4j2er";
const RPC_URL = process.env.BASE_RPC_URL || "https://mainnet.base.org";

function erc8021Suffix(code) {
  let hex = "";
  for (let i = 0; i < code.length; i++) {
    hex += code.charCodeAt(i).toString(16).padStart(2, "0");
  }
  return hex + code.length.toString(16).padStart(2, "0") + "00" + "8021".repeat(8);
}

export const GM_SUFFIX = erc8021Suffix(BUILDER_CODE);

// GMOnBase, deployed by the builder's main address
// (deploy tx 0xddc84c33be158dd4d02d5057851710f2e1ada91e86c8d2e6b9cd95105350f056).
export const GM_CONTRACT = "0x252d1b8e53e3098607f53402f0616a6c63c66b97";
const GM_SELECTOR = "0xc0129d43"; // gm()
// keccak256("GM(address,uint64,uint64,uint256)")
const GM_EVENT_TOPIC = "0xc590835eda6667fc8dcb6a7c90f48b7acb749107cb2b80cee48fa8205d732650";

export function storageConfigured() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "getbasedgm/1.0" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error("Base RPC error " + res.status);
  const body = await res.json();
  if (body.error) throw new Error("Base RPC: " + (body.error.message || "error"));
  return body.result;
}

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

// Returns { ok:true, record } or { ok:false, status, error }.
export async function verifyGmTx(hash, claimedAddress) {
  if (!HASH_RE.test(hash || "")) return { ok: false, status: 400, error: "Invalid transaction hash." };
  if (!ADDR_RE.test(claimedAddress || "")) return { ok: false, status: 400, error: "Invalid address." };
  const address = claimedAddress.toLowerCase();
  const txHash = hash.toLowerCase();

  const [tx, receipt] = await Promise.all([
    rpc("eth_getTransactionByHash", [txHash]),
    rpc("eth_getTransactionReceipt", [txHash]),
  ]);
  if (!tx || !receipt) return { ok: false, status: 404, error: "Transaction not found or not confirmed yet on Base." };
  if (receipt.status !== "0x1") return { ok: false, status: 422, error: "Transaction did not succeed on Base." };
  if ((tx.from || "").toLowerCase() !== address) return { ok: false, status: 422, error: "Transaction sender does not match the claimed address." };
  if (BigInt(tx.value || "0x0") !== 0n) return { ok: false, status: 422, error: "GM must carry 0 ETH." };
  const input = (tx.input || "").toLowerCase();
  if (!input.endsWith(GM_SUFFIX)) return { ok: false, status: 422, error: "Calldata is missing this app's attribution suffix." };

  const to = (tx.to || "").toLowerCase();
  let extra = {};
  if (to === GM_CONTRACT) {
    if (!input.startsWith(GM_SELECTOR)) return { ok: false, status: 422, error: "Calldata is not a gm() call." };
    const userTopic = "0x" + address.slice(2).padStart(64, "0");
    const log = (receipt.logs || []).find(
      (l) =>
        (l.address || "").toLowerCase() === GM_CONTRACT &&
        l.topics &&
        (l.topics[0] || "").toLowerCase() === GM_EVENT_TOPIC &&
        (l.topics[1] || "").toLowerCase() === userTopic
    );
    if (!log) return { ok: false, status: 422, error: "No GM event from the contract for this address." };
    // Event data: streak (uint64), total (uint64), timestamp (uint256).
    const data = (log.data || "0x").slice(2);
    if (data.length >= 192) {
      extra = {
        kind: "contract",
        streak: Number(BigInt("0x" + data.slice(0, 64))),
        total: Number(BigInt("0x" + data.slice(64, 128))),
      };
    } else {
      extra = { kind: "contract" };
    }
  } else if (to === address) {
    if (!input.startsWith("0x474d")) return { ok: false, status: 422, error: "Calldata does not start with GM." };
    extra = { kind: "legacy" };
  } else {
    return { ok: false, status: 422, error: "GM must call the GM contract (or be a legacy self-transaction)." };
  }

  const block = await rpc("eth_getBlockByNumber", [tx.blockNumber, false]);
  const at = block ? parseInt(block.timestamp, 16) * 1000 : Date.now();
  return {
    ok: true,
    record: { hash: txHash, address, at, blockNumber: parseInt(tx.blockNumber, 16), ...extra },
  };
}

const PREFIX = "gms/";

export async function recordGm(record) {
  const pathname = PREFIX + record.hash + ".json";
  const existing = await list({ prefix: pathname, limit: 1 });
  if (existing.blobs.some((b) => b.pathname === pathname)) {
    return { recorded: false, duplicate: true };
  }
  try {
    await put(pathname, JSON.stringify(record), {
      access: "public",
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: false,
      cacheControlMaxAge: 60,
    });
  } catch (e) {
    // A concurrent write of the same hash is a duplicate, not an error.
    if (/already exists|overwrite/i.test(String(e && e.message))) {
      return { recorded: false, duplicate: true };
    }
    throw e;
  }
  return { recorded: true, duplicate: false };
}

export async function listGms(limit = 1000) {
  const { blobs } = await list({ prefix: PREFIX, limit });
  const records = [];
  const batch = 25;
  for (let i = 0; i < blobs.length; i += batch) {
    const slice = blobs.slice(i, i + batch);
    const fetched = await Promise.all(
      slice.map(async (b) => {
        try {
          const r = await fetch(b.url, { headers: { "User-Agent": "getbasedgm/1.0" } });
          if (!r.ok) return null;
          const rec = await r.json();
          if (!rec || !HASH_RE.test(rec.hash || "") || !ADDR_RE.test(rec.address || "")) return null;
          return {
            hash: rec.hash.toLowerCase(),
            address: rec.address.toLowerCase(),
            at: Number(rec.at) || 0,
            blockNumber: rec.blockNumber || null,
            kind: rec.kind || "legacy",
            streak: Number(rec.streak) || null,
            total: Number(rec.total) || null,
          };
        } catch {
          return null;
        }
      })
    );
    records.push(...fetched.filter(Boolean));
  }
  // Dedupe by hash just in case, newest first.
  const seen = new Set();
  return records
    .filter((r) => (seen.has(r.hash) ? false : (seen.add(r.hash), true)))
    .sort((a, b) => b.at - a.at);
}

function utcDayKey(ts) {
  const d = new Date(ts);
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0");
}

export function buildLeaderboard(records) {
  const byAddress = new Map();
  for (const r of records) {
    let entry = byAddress.get(r.address);
    if (!entry) {
      entry = { address: r.address, total: 0, days: new Set(), lastGmAt: 0 };
      byAddress.set(r.address, entry);
    }
    entry.total++;
    entry.days.add(utcDayKey(r.at));
    if (r.at > entry.lastGmAt) entry.lastGmAt = r.at;
  }
  const rows = [...byAddress.values()].map((e) => {
    // Current streak in UTC days, alive until end of today (UTC).
    let streak = 0;
    const d = new Date();
    if (!e.days.has(utcDayKey(d.getTime()))) d.setUTCDate(d.getUTCDate() - 1);
    while (e.days.has(utcDayKey(d.getTime()))) {
      streak++;
      d.setUTCDate(d.getUTCDate() - 1);
    }
    return { address: e.address, total: e.total, streak, lastGmAt: e.lastGmAt };
  });
  rows.sort((a, b) => b.total - a.total || b.streak - a.streak || b.lastGmAt - a.lastGmAt);
  return rows;
}

// Prefer onchain streaks from the GM contract when readable. Record totals
// already include contract GMs recorded via this API, so totals stay as
// counted; streak becomes max(record-derived, onchain) so pre-contract
// legacy streaks are not lost. Failures leave rows unchanged.
export async function enrichLeaderboard(rows) {
  try {
    const enriched = await Promise.all(
      rows.map(async (row) => {
        try {
          // userStats(address) -> (lastDay, streak, total)
          const data = "0x8a65d874" + row.address.slice(2).padStart(64, "0");
          const out = await rpc("eth_call", [{ to: GM_CONTRACT, data }, "latest"]);
          const hex = (out || "0x").slice(2);
          if (hex.length < 192) return row;
          const onchainStreak = Number(BigInt("0x" + hex.slice(64, 128)));
          const onchainTotal = Number(BigInt("0x" + hex.slice(128, 192)));
          return {
            ...row,
            streak: Math.max(row.streak, onchainStreak),
            total: Math.max(row.total, onchainTotal),
            onchainStreak,
            onchainTotal,
          };
        } catch {
          return row;
        }
      })
    );
    enriched.sort((a, b) => b.total - a.total || b.streak - a.streak || b.lastGmAt - a.lastGmAt);
    return enriched;
  } catch {
    return rows;
  }
}
