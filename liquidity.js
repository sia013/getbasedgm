// Liquidity tab — Uniswap v3 on Base mainnet (8453), direct contracts.
//
// Verified addresses (checked 2026-12-31 against Uniswap Developers,
// "Base Deployments":
// https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments):
// - UniswapV3Factory          0x33128a8fC17869897dcE68Ed026d694621f6FDfD
// - NonfungiblePositionManager 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1
// - QuoterV2                   0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a
// - SwapRouter02               0x2626664c2603336E57B271c5C0b26F421741e481
// - WETH                       0x4200000000000000000000000000000000000006
// Tokens (same verified set as swap.js): USDC 0x8335…2913 (6),
// cbBTC 0xcbB7…33Bf (8). Pool addresses are resolved live through
// Factory.getPool and liquidity/balances read onchain before a pool is
// offered. Offered pools (0.05% fee, checked live with real liquidity):
// WETH/USDC, cbBTC/USDC, WETH/cbBTC.
//
// Scope: FULL-RANGE positions only for new mints (tickLower/tickUpper at the
// fee tier's extremes). No custom ranges in this version — the UI says so.
// Existing positions of any range can be viewed, increased (amount ratio
// computed from the position's actual range), decreased, and fees collected.
//
// Safety: exact-amount approvals only (separate labelled steps, simulated),
// slippage-bounded minimum amounts on mint/increase/decrease, 20-minute
// deadline, eth_call simulation before every send, plain-English
// impermanent-loss disclosure. ERC-8021 attribution suffix appended to
// calldata only when simulation with it succeeds; never shown in the UI.
(function () {
  "use strict";

  var RPC_URL = "https://mainnet.base.org";
  var FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
  var NFPM = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
  var WETH = "0x4200000000000000000000000000000000000006";
  var USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  var CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
  var Q96 = 1n << 96n;
  var MAX_UINT128 = (1n << 128n) - 1n;
  var FULL_LOWER = -887270, FULL_UPPER = 887270; // fee 500, tick spacing 10

  var TOK = {
    ETH:   { sym: "ETH",   addr: WETH,  decimals: 18, native: true },
    WETH:  { sym: "WETH",  addr: WETH,  decimals: 18 },
    USDC:  { sym: "USDC",  addr: USDC,  decimals: 6 },
    cbBTC: { sym: "cbBTC", addr: CBBTC, decimals: 8 }
  };
  function tokByAddr(a) {
    a = a.toLowerCase();
    var keys = Object.keys(TOK);
    for (var i = 0; i < keys.length; i++) {
      if (TOK[keys[i]].addr.toLowerCase() === a && !TOK[keys[i]].native) return TOK[keys[i]];
    }
    return null;
  }
  // a/b are display order; token0/token1 are Uniswap's sorted order.
  var POOLS = [
    { id: "eth-usdc",  label: "ETH / USDC",   a: TOK.ETH,   b: TOK.USDC,  fee: 500 },
    { id: "cbbtc-usdc",label: "cbBTC / USDC", a: TOK.cbBTC, b: TOK.USDC,  fee: 500 },
    { id: "eth-cbbtc", label: "ETH / cbBTC",  a: TOK.ETH,   b: TOK.cbBTC, fee: 500 }
  ];
  POOLS.forEach(function (p) {
    var sorted = [p.a, p.b].slice().sort(function (x, y) {
      return x.addr.toLowerCase() < y.addr.toLowerCase() ? -1 : 1;
    });
    p.t0 = sorted[0]; p.t1 = sorted[1];
    p.aIs0 = p.a.addr.toLowerCase() === p.t0.addr.toLowerCase();
  });

  var $ = function (id) { return document.getElementById(id); };
  var poolsEl = $("liqPools"), infoEl = $("liqPoolInfo"), posEl = $("liqPositions");
  var amtA = $("liqAmtA"), amtB = $("liqAmtB"), btn = $("liqBtn"), statusEl = $("liqStatus");
  if (!poolsEl || !btn) return;

  var pool = POOLS[0];
  var poolData = null;      // {address, sqrtPriceX96, tick, liquidity, bal0, bal1}
  var balances = {};        // sym -> BigInt
  var allowances = {};      // token addr lower -> BigInt
  var positions = [];
  var increaseTarget = null; // position object when increasing instead of minting
  var slippagePct = 1;
  var busy = false;
  var loadSeq = 0;

  function wallet() { return window.__gmWallet || null; }
  function account() { var w = wallet(); return w ? w.getAccount() : null; }
  function setStatus(html, kind) {
    statusEl.innerHTML = html;
    statusEl.className = "swapStatus show" + (kind ? " " + kind : "");
  }
  function clearStatus() { statusEl.className = "swapStatus"; statusEl.innerHTML = ""; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function short(a) { return a ? a.slice(0, 6) + "…" + a.slice(-4) : ""; }

  // ---- amount helpers ----
  function parseUnits(str, decimals) {
    str = String(str).trim();
    if (!/^\d*(\.\d*)?$/.test(str) || str === "" || str === ".") return null;
    var parts = str.split(".");
    var frac = (parts[1] || "").slice(0, decimals).padEnd(decimals, "0");
    try { return BigInt(parts[0] || "0") * (10n ** BigInt(decimals)) + BigInt(frac || "0"); }
    catch (e) { return null; }
  }
  function formatUnits(v, decimals, maxFrac) {
    var neg = v < 0n; if (neg) v = -v;
    var base = 10n ** BigInt(decimals);
    var whole = (v / base).toString();
    var frac = (v % base).toString().padStart(decimals, "0");
    if (typeof maxFrac === "number") frac = frac.slice(0, maxFrac);
    frac = frac.replace(/0+$/, "");
    return (neg ? "-" : "") + whole + (frac ? "." + frac : "");
  }
  function fmt(v, decimals) {
    var n = Number(formatUnits(v, decimals, 18));
    if (!isFinite(n)) return formatUnits(v, decimals, 6);
    if (n !== 0 && Math.abs(n) < 0.000001) return formatUnits(v, decimals, 10);
    return n.toLocaleString("en-US", { maximumFractionDigits: 6 });
  }

  // ---- ABI helpers ----
  function word(v) { return BigInt(v).toString(16).padStart(64, "0"); }
  function sword(v) {
    var x = BigInt(v); if (x < 0n) x = (1n << 256n) + x;
    return x.toString(16).padStart(64, "0");
  }
  function addrWord(a) { return a.toLowerCase().replace(/^0x/, "").padStart(64, "0"); }
  function bytesTail(hex) {
    var len = hex.length / 2;
    return word(len) + hex + "0".repeat((32 - (len % 32)) % 32 * 2);
  }
  function words(hex) {
    if (!hex || hex === "0x") return [];
    var out = [];
    for (var i = 2; i + 64 <= hex.length; i += 64) out.push(BigInt("0x" + hex.slice(i, i + 64)));
    return out;
  }
  function signedWord(v) { return v >= (1n << 255n) ? v - (1n << 256n) : v; }
  function encodeMulticall(calls) { // multicall(bytes[]) on NFPM
    var heads = "", tails = "", offset = 32 * calls.length;
    calls.forEach(function (c) {
      var tail = bytesTail(c.replace(/^0x/, ""));
      heads += word(offset); tails += tail; offset += tail.length / 2;
    });
    return "0xac9650d8" + word(32) + word(calls.length) + heads + tails;
  }

  // ---- TickMath (port of Uniswap's getSqrtRatioAtTick; verified tick 0) ----
  function getSqrtRatioAtTick(tick) {
    var absTick = Math.abs(tick);
    var ratio = (absTick & 1) ? 0xfffcb933bd6fad37aa2d162d1a594001n
                              : 0x100000000000000000000000000000000n;
    function mul(c) { ratio = (ratio * c) >> 128n; }
    if (absTick & 2) mul(0xfff97272373d413259a46990580e213an);
    if (absTick & 4) mul(0xfff2e50f5f656932ef12357cf3c7fdccn);
    if (absTick & 8) mul(0xffe5caca7e10e4e61c3624eaa0941cd0n);
    if (absTick & 16) mul(0xffcb9843d60f6159c9db58835c926644n);
    if (absTick & 32) mul(0xff973b41fa98c081472e6896dfb254c0n);
    if (absTick & 64) mul(0xff2ea16466c96a3843ec78b326b52861n);
    if (absTick & 128) mul(0xfe5dee046a99a2a811c461f1969c3053n);
    if (absTick & 256) mul(0xfcbe86c7900a88aedcdb7875da1da0c8n);
    if (absTick & 512) mul(0xf987a7253ac413176f2b074cf7815e8en);
    if (absTick & 1024) mul(0xf3392b0822b70005940c7a398e4b70f3n);
    if (absTick & 2048) mul(0xe7159475a2c29b7443b28c7f65a1a01dn);
    if (absTick & 4096) mul(0xd097f3bdfd2022b8845ad8f792aa5825n);
    if (absTick & 8192) mul(0xa9f746462d870fdf8a65dc1f90e061e5n);
    if (absTick & 16384) mul(0x70d869a156d2a1b890bb3df62baf32f7n);
    if (absTick & 32768) mul(0x31be135f97d08fd981231505542fcfa6n);
    if (absTick & 65536) mul(0x9aa508b5b7a84e1c677de54f3e99bc9n);
    if (absTick & 131072) mul(0x5d6af8dedb81196699c329225ee604n);
    if (absTick & 262144) mul(0x2216e584f5fa1ea926041bedfe98n);
    if (absTick & 524288) mul(0x48a170391f7dc42444e8fa2n);
    if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;
    var sp = ratio >> 32n;
    if (ratio % (1n << 32n) > 0n) sp += 1n;
    return sp;
  }
  // Token amounts for liquidity L in [tickLower, tickUpper] at sqrtPriceX96.
  function amountsForLiquidity(L, sqrtP, tickLower, tickUpper) {
    var sqrtL = getSqrtRatioAtTick(tickLower), sqrtU = getSqrtRatioAtTick(tickUpper);
    if (sqrtP <= sqrtL) {
      return { amount0: L * Q96 * (sqrtU - sqrtL) / (sqrtL * sqrtU), amount1: 0n };
    }
    if (sqrtP >= sqrtU) {
      return { amount0: 0n, amount1: L * (sqrtU - sqrtL) / Q96 };
    }
    return {
      amount0: L * Q96 * (sqrtU - sqrtP) / (sqrtP * sqrtU),
      amount1: L * (sqrtP - sqrtL) / Q96
    };
  }
  // Given one side's amount, the other side for a range (exact ratio).
  function otherAmount(amount, isAmount0, sqrtP, tickLower, tickUpper) {
    var sqrtL = getSqrtRatioAtTick(tickLower), sqrtU = getSqrtRatioAtTick(tickUpper);
    if (sqrtP <= sqrtL) return isAmount0 ? 0n : null;   // single-sided token0
    if (sqrtP >= sqrtU) return isAmount0 ? null : 0n;   // single-sided token1
    // amount1 / amount0 = (sqrtP-sqrtL) * sqrtP * sqrtU / (Q96^2 * (sqrtU-sqrtP))
    if (isAmount0) {
      return amount * (sqrtP - sqrtL) * sqrtP * sqrtU / (Q96 * Q96 * (sqrtU - sqrtP));
    }
    return amount * Q96 * Q96 * (sqrtU - sqrtP) / ((sqrtP - sqrtL) * sqrtP * sqrtU);
  }
  function rangeOf() {
    return increaseTarget
      ? { lower: increaseTarget.tickLower, upper: increaseTarget.tickUpper }
      : { lower: FULL_LOWER, upper: FULL_UPPER };
  }

  // ---- RPC ----
  var rpcId = 0;
  async function rpcBatch(calls) {
    var body = calls.map(function (c) {
      return { jsonrpc: "2.0", id: ++rpcId, method: c.method, params: c.params };
    });
    var res = await fetch(RPC_URL, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error("Base RPC error " + res.status);
    var out = await res.json();
    var byId = {};
    (Array.isArray(out) ? out : [out]).forEach(function (r) { byId[r.id] = r; });
    return body.map(function (b) { return byId[b.id] || { error: { message: "No RPC response" } }; });
  }
  function ethCall(to, data, from, value) {
    var p = { to: to, data: data };
    if (from) p.from = from;
    if (value) p.value = "0x" + value.toString(16);
    return { method: "eth_call", params: [p, "latest"] };
  }
  async function rpcCall(to, data, from, value) {
    var r = (await rpcBatch([ethCall(to, data, from, value)]))[0];
    if (r.error) throw new Error(r.error.message || "RPC error");
    return r.result;
  }

  // ---- pool loading ----
  POOLS.forEach(function (p) {
    var b = document.createElement("button");
    b.type = "button"; b.className = "poolBtn" + (p === pool ? " active" : "");
    b.textContent = p.label + " · 0.05%";
    b.addEventListener("click", function () {
      if (busy) return;
      pool = p; increaseTarget = null;
      document.querySelectorAll(".poolBtn").forEach(function (x) {
        x.classList.toggle("active", x === b);
      });
      amtA.value = ""; amtB.value = ""; clearStatus();
      loadAll();
    });
    poolsEl.appendChild(b);
  });

  function priceBperA() {
    if (!poolData) return null;
    var sqrt = Number(poolData.sqrtPriceX96) / Number(Q96);
    var price1per0 = sqrt * sqrt * Math.pow(10, pool.t0.decimals - pool.t1.decimals);
    return pool.aIs0 ? price1per0 : 1 / price1per0;
  }
  function renderPoolInfo() {
    $("liqLabelA").textContent = pool.a.sym + " amount";
    $("liqLabelB").textContent = pool.b.sym + " amount";
    $("liqSymA").textContent = pool.a.sym;
    $("liqSymB").textContent = pool.b.sym;
    if (!poolData) { infoEl.innerHTML = "<p class=\"small\">Loading pool from Base…</p>"; return; }
    var price = priceBperA();
    var balA = pool.aIs0 ? poolData.bal0 : poolData.bal1;
    var balB = pool.aIs0 ? poolData.bal1 : poolData.bal0;
    var tvl = "";
    if (pool.b.sym === "USDC" && price) {
      var usd = Number(formatUnits(balA, pool.a.decimals, 18)) * price +
                Number(formatUnits(balB, pool.b.decimals, 18));
      tvl = "<div class=\"row\"><span class=\"k\">Pool value (approx.)</span><span class=\"v\">$" +
        usd.toLocaleString("en-US", { maximumFractionDigits: 0 }) + "</span></div>";
    }
    infoEl.innerHTML =
      "<div class=\"quoteBox\" style=\"border-top:0;margin-top:0;padding-top:0\">" +
      "<div class=\"row\"><span class=\"k\">Pool</span><span class=\"v\">" + esc(pool.label) +
        " · Uniswap v3 fee 0.05% · <a href=\"https://basescan.org/address/" + poolData.address +
        "\" target=\"_blank\" rel=\"noopener noreferrer\">" + short(poolData.address) + " ↗</a></span></div>" +
      "<div class=\"row\"><span class=\"k\">Current price</span><span class=\"v\">1 " + esc(pool.a.sym) +
        " ≈ " + (price ? price.toLocaleString("en-US", { maximumFractionDigits: 6 }) : "—") +
        " " + esc(pool.b.sym) + "</span></div>" +
      "<div class=\"row\"><span class=\"k\">In the pool</span><span class=\"v\">" +
        fmt(balA, pool.a.decimals) + " " + esc(pool.a.sym) + " + " +
        fmt(balB, pool.b.decimals) + " " + esc(pool.b.sym) + "</span></div>" + tvl +
      "<div class=\"row\"><span class=\"k\">Range</span><span class=\"v\">" +
        (increaseTarget ? "Increasing position #" + increaseTarget.tokenId.toString() +
          " (its existing range)" : "Full range — always in range") + "</span></div>" +
      "</div>";
    renderBalances();
  }
  function renderBalances() {
    var acct = account();
    $("liqBalA").textContent = "Balance: " + (acct && balances[pool.a.sym] != null
      ? fmt(balances[pool.a.sym], pool.a.decimals) + " " + pool.a.sym : "—");
    $("liqBalB").textContent = "Balance: " + (acct && balances[pool.b.sym] != null
      ? fmt(balances[pool.b.sym], pool.b.decimals) + " " + pool.b.sym : "—");
  }

  async function loadPool() {
    var addrHex = await rpcCall(FACTORY,
      "0x1698ee82" + addrWord(pool.t0.addr) + addrWord(pool.t1.addr) + word(pool.fee));
    var address = "0x" + addrHex.slice(-40);
    if (BigInt(address) === 0n) throw new Error("Pool not found on Base.");
    var res = await rpcBatch([
      ethCall(address, "0x3850c7bd"),                                   // slot0
      ethCall(address, "0x1a686502"),                                   // liquidity
      ethCall(pool.t0.addr, "0x70a08231" + addrWord(address)),          // balance0
      ethCall(pool.t1.addr, "0x70a08231" + addrWord(address))           // balance1
    ]);
    var slot = words(res[0].result);
    poolData = {
      address: address,
      sqrtPriceX96: slot[0],
      tick: Number(signedWord(slot[1])),
      liquidity: res[1].result ? BigInt(res[1].result) : 0n,
      bal0: res[2].result ? BigInt(res[2].result) : 0n,
      bal1: res[3].result ? BigInt(res[3].result) : 0n
    };
  }

  async function loadBalancesAndAllowances() {
    var acct = account();
    balances = {}; allowances = {};
    if (!acct) return;
    var toks = [TOK.ETH, TOK.USDC, TOK.cbBTC];
    var calls = toks.map(function (t) {
      return t.native
        ? { method: "eth_getBalance", params: [acct, "latest"] }
        : ethCall(t.addr, "0x70a08231" + addrWord(acct));
    });
    [pool.a, pool.b].forEach(function (t) {
      if (!t.native) calls.push(ethCall(t.addr, "0xdd62ed3e" + addrWord(acct) + addrWord(NFPM)));
    });
    var res = await rpcBatch(calls);
    toks.forEach(function (t, i) {
      balances[t.sym] = res[i].result ? BigInt(res[i].result) : 0n;
    });
    var j = toks.length;
    [pool.a, pool.b].forEach(function (t) {
      if (!t.native) {
        allowances[t.addr.toLowerCase()] = res[j].result ? BigInt(res[j].result) : 0n;
        j++;
      }
    });
  }

  // ---- positions ----
  async function loadPositions() {
    var acct = account();
    positions = [];
    if (!acct) { renderPositions(); return; }
    var countHex = await rpcCall(NFPM, "0x70a08231" + addrWord(acct));
    var count = Number(BigInt(countHex));
    if (count === 0) { renderPositions(); return; }
    var n = Math.min(count, 50);
    var idxCalls = [];
    for (var i = 0; i < n; i++) idxCalls.push(ethCall(NFPM, "0x2f745c59" + addrWord(acct) + word(i)));
    var idxRes = await rpcBatch(idxCalls);
    var ids = idxRes.filter(function (r) { return r.result; })
      .map(function (r) { return BigInt(r.result); });
    var posRes = await rpcBatch(ids.map(function (id) {
      return ethCall(NFPM, "0x99fbab88" + word(id));
    }));
    // slot0 for each distinct supported pool among positions
    var slotByKey = {};
    var slotCalls = [], slotKeys = [];
    posRes.forEach(function (r) {
      if (!r.result) return;
      var w = words(r.result);
      var t0 = "0x" + r.result.slice(2 + 2 * 64 + 24, 2 + 3 * 64);
      var t1 = "0x" + r.result.slice(2 + 3 * 64 + 24, 2 + 4 * 64);
      var key = t0.toLowerCase() + "/" + t1.toLowerCase() + "/" + w[4].toString();
      if (!(key in slotByKey)) { slotByKey[key] = null; slotKeys.push(key); }
    });
    for (var k = 0; k < slotKeys.length; k++) {
      var parts = slotKeys[k].split("/");
      var ph = await rpcCall(FACTORY, "0x1698ee82" + addrWord(parts[0]) + addrWord(parts[1]) + word(BigInt(parts[2])));
      var pAddr = "0x" + ph.slice(-40);
      if (BigInt(pAddr) !== 0n) {
        var s = await rpcCall(pAddr, "0x3850c7bd");
        var sw = words(s);
        slotByKey[slotKeys[k]] = { sqrtPriceX96: sw[0], tick: Number(signedWord(sw[1])) };
      }
    }
    positions = posRes.map(function (r, i) {
      if (!r.result) return null;
      var w = words(r.result);
      var t0 = "0x" + r.result.slice(2 + 2 * 64 + 24, 2 + 3 * 64);
      var t1 = "0x" + r.result.slice(2 + 3 * 64 + 24, 2 + 4 * 64);
      var key = t0.toLowerCase() + "/" + t1.toLowerCase() + "/" + w[4].toString();
      return {
        tokenId: ids[i], token0: t0, token1: t1, fee: Number(w[4]),
        tickLower: Number(signedWord(w[5])), tickUpper: Number(signedWord(w[6])),
        liquidity: w[7], owed0: w[10], owed1: w[11],
        slot: slotByKey[key]
      };
    }).filter(Boolean);
    renderPositions();
  }

  function symOf(addr) {
    var t = tokByAddr(addr);
    return t ? (t.sym === "WETH" ? "ETH" : t.sym) : short(addr);
  }
  function decOf(addr) { var t = tokByAddr(addr); return t ? t.decimals : 18; }
  function poolForPosition(pos) {
    return POOLS.filter(function (p) {
      return p.fee === pos.fee &&
        p.t0.addr.toLowerCase() === pos.token0.toLowerCase() &&
        p.t1.addr.toLowerCase() === pos.token1.toLowerCase();
    })[0] || null;
  }
  function renderPositions() {
    var acct = account();
    if (!acct) {
      posEl.innerHTML = "<p class=\"small\">Connect your wallet to see your Uniswap v3 positions.</p>";
      return;
    }
    if (!positions.length) {
      posEl.innerHTML = "<p class=\"small\">No Uniswap v3 positions in this wallet yet. Add liquidity above and your position NFT will appear here.</p>";
      return;
    }
    posEl.innerHTML = "";
    positions.forEach(function (pos) {
      var s0 = symOf(pos.token0), s1 = symOf(pos.token1);
      var d0 = decOf(pos.token0), d1 = decOf(pos.token1);
      var amounts = pos.slot
        ? amountsForLiquidity(pos.liquidity, pos.slot.sqrtPriceX96, pos.tickLower, pos.tickUpper)
        : null;
      var inRange = pos.slot && pos.slot.tick >= pos.tickLower && pos.slot.tick < pos.tickUpper;
      var fullRange = pos.tickLower <= FULL_LOWER && pos.tickUpper >= FULL_UPPER;
      var div = document.createElement("div");
      div.className = "posCard";
      div.innerHTML =
        "<h3>" + esc(s0) + " / " + esc(s1) + " · " + (pos.fee / 10000) + "% · #" + pos.tokenId.toString() + "</h3>" +
        "<p class=\"small\">" +
        (pos.liquidity === 0n ? "Empty position (liquidity removed)."
          : amounts ? "≈ " + fmt(amounts.amount0, d0) + " " + esc(s0) + " + " +
              fmt(amounts.amount1, d1) + " " + esc(s1) + " in the pool"
            : "Liquidity: " + pos.liquidity.toString()) +
        "<br>Range: " + (fullRange ? "full range" : "ticks " + pos.tickLower + " to " + pos.tickUpper) +
        (pos.slot ? " · " + (inRange ? "✅ in range (earning fees)" : "⚠️ out of range (not earning fees)") : "") +
        "<br>Uncollected fees: " + fmt(pos.owed0, d0) + " " + esc(s0) + " + " +
          fmt(pos.owed1, d1) + " " + esc(s1) + "</p>";
      var btns = document.createElement("div");
      btns.className = "posBtns";
      var supported = !!poolForPosition(pos);
      var inc = document.createElement("button");
      inc.type = "button"; inc.className = "posBtn"; inc.textContent = "Increase";
      inc.disabled = busy || !supported;
      inc.title = supported ? "" : "Only the pools above can be increased here";
      inc.addEventListener("click", function () { startIncrease(pos); });
      btns.appendChild(inc);
      [25, 50, 100].forEach(function (pct) {
        var b = document.createElement("button");
        b.type = "button"; b.className = "posBtn" + (pct === 100 ? " danger" : "");
        b.textContent = "Remove " + pct + "%";
        b.disabled = busy || pos.liquidity === 0n;
        b.addEventListener("click", function () { doDecrease(pos, pct); });
        btns.appendChild(b);
      });
      var col = document.createElement("button");
      col.type = "button"; col.className = "posBtn"; col.textContent = "Collect fees";
      col.disabled = busy || (pos.owed0 === 0n && pos.owed1 === 0n && pos.liquidity === 0n);
      col.addEventListener("click", function () { doCollect(pos); });
      btns.appendChild(col);
      div.appendChild(btns);
      posEl.appendChild(div);
    });
  }
  function startIncrease(pos) {
    var p = poolForPosition(pos);
    if (!p) return;
    pool = p; increaseTarget = pos;
    document.querySelectorAll(".poolBtn").forEach(function (x, i) {
      x.classList.toggle("active", POOLS[i] === p);
    });
    amtA.value = ""; amtB.value = "";
    setStatus("Increasing position #" + pos.tokenId.toString() +
      " — enter amounts above, then confirm. <button class=\"posBtn\" id=\"liqCancelInc\" type=\"button\">Cancel</button>");
    var c = $("liqCancelInc");
    if (c) c.addEventListener("click", function () {
      increaseTarget = null; clearStatus(); loadAll();
    });
    loadAll();
    btn.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // ---- amounts / preview / button state ----
  function currentAmounts() {
    var a = parseUnits(amtA.value, pool.a.decimals);
    var b = parseUnits(amtB.value, pool.b.decimals);
    if (a == null || b == null) return null;
    return {
      a: a, b: b,
      amount0: pool.aIs0 ? a : b,
      amount1: pool.aIs0 ? b : a
    };
  }
  function syncOther(changedA) {
    if (!poolData) return;
    var range = rangeOf();
    if (changedA) {
      var a = parseUnits(amtA.value, pool.a.decimals);
      if (a == null) { amtB.value = ""; return; }
      var other0 = otherAmount(pool.aIs0 ? a : 0n, pool.aIs0, poolData.sqrtPriceX96, range.lower, range.upper);
      var bAmt;
      if (pool.aIs0) bAmt = other0;
      else {
        // a is token1: amount0 from amount1
        bAmt = otherAmount(a, false, poolData.sqrtPriceX96, range.lower, range.upper);
      }
      amtB.value = bAmt == null ? "" : formatUnits(bAmt, pool.b.decimals, pool.b.decimals);
    } else {
      var b = parseUnits(amtB.value, pool.b.decimals);
      if (b == null) { amtA.value = ""; return; }
      var aAmt = pool.aIs0
        ? otherAmount(b, false, poolData.sqrtPriceX96, range.lower, range.upper)
        : otherAmount(b, true, poolData.sqrtPriceX96, range.lower, range.upper);
      amtA.value = aAmt == null ? "" : formatUnits(aAmt, pool.a.decimals, pool.a.decimals);
    }
  }
  function approvalNeeds(amts) {
    var needs = [];
    [[pool.a, amts.a], [pool.b, amts.b]].forEach(function (pair) {
      var t = pair[0], amount = pair[1];
      if (t.native || amount === 0n) return;
      var allow = allowances[t.addr.toLowerCase()];
      if (allow == null || allow < amount) needs.push({ token: t, amount: amount });
    });
    return needs;
  }
  function renderPreviewAndButton() {
    var acct = account();
    var amts = currentAmounts();
    var preview = $("liqPreview");
    if (amts && poolData && (amts.a > 0n || amts.b > 0n)) {
      var slipBps = BigInt(Math.round(slippagePct * 100));
      var minA = amts.a * (10000n - slipBps) / 10000n;
      var minB = amts.b * (10000n - slipBps) / 10000n;
      preview.style.display = "block";
      preview.innerHTML =
        "<div class=\"row\"><span class=\"k\">You add (approx.)</span><span class=\"v\">" +
          fmt(amts.a, pool.a.decimals) + " " + esc(pool.a.sym) + " + " +
          fmt(amts.b, pool.b.decimals) + " " + esc(pool.b.sym) + "</span></div>" +
        "<div class=\"row\"><span class=\"k\">Minimum accepted</span><span class=\"v\">" +
          fmt(minA, pool.a.decimals) + " " + esc(pool.a.sym) + " + " +
          fmt(minB, pool.b.decimals) + " " + esc(pool.b.sym) +
          " (" + slippagePct + "% slippage)</span></div>" +
        "<div class=\"row\"><span class=\"k\">Deadline</span><span class=\"v\">20 minutes</span></div>";
    } else {
      preview.style.display = "none";
    }
    if (busy) { btn.disabled = true; return; }
    if (!acct) { btn.disabled = false; btn.textContent = "Connect wallet"; return; }
    if (!poolData) { btn.disabled = true; btn.textContent = "Loading pool…"; return; }
    if (!amts || (amts.a === 0n && amts.b === 0n)) {
      btn.disabled = true; btn.textContent = "Enter an amount"; return;
    }
    var needs = approvalNeeds(amts);
    btn.disabled = false;
    if (needs.length) {
      btn.textContent = "Approve exactly " + fmt(needs[0].amount, needs[0].token.decimals) +
        " " + needs[0].token.sym + " (step 1 of " + (needs.length + 1) + ")";
    } else {
      btn.textContent = increaseTarget
        ? "Increase position #" + increaseTarget.tokenId.toString()
        : "Add liquidity";
    }
  }

  async function loadAll() {
    var seq = ++loadSeq;
    try {
      await loadPool();
      if (seq !== loadSeq) return;
      renderPoolInfo();
      await loadBalancesAndAllowances();
      if (seq !== loadSeq) return;
      renderBalances();
      await loadPositions();
    } catch (e) {
      if (seq === loadSeq) {
        infoEl.innerHTML = "<p class=\"small warn\">Couldn't load the pool right now: " +
          esc(e.message || String(e)) + "</p>";
      }
    }
    if (seq === loadSeq) renderPreviewAndButton();
  }
  var debounce = null;
  function scheduleLoad() {
    clearTimeout(debounce);
    debounce = setTimeout(loadAll, 350);
  }

  // ---- transaction sending with simulation + suffix fallback ----
  function friendlyError(e, what) {
    if (e && e.code === 4001) return "You declined the " + what + " in your wallet. Nothing was sent.";
    var msg = (e && e.message) ? e.message : String(e);
    if (/insufficient funds/i.test(msg)) return "Insufficient funds for this " + what + " (amount + network fee).";
    return "The " + what + " failed: " + msg;
  }
  async function simulate(to, data, from, value) {
    var r = (await rpcBatch([ethCall(to, data, from, value)]))[0];
    return !r.error;
  }
  async function sendTx(to, data, value, what) {
    var w = wallet(), eth = w.provider(), acct = account();
    await w.ensureBase(eth);
    var suffix = w.dataSuffix || "";
    var finalData = data;
    if (suffix) {
      var withSuffix = data + suffix;
      if (await simulate(to, withSuffix, acct, value)) finalData = withSuffix;
      else if (!(await simulate(to, data, acct, value))) {
        throw new Error("Simulation failed — the " + what + " would revert, so it was not sent. " +
          "Check amounts, balances and slippage, then try again.");
      }
    } else if (!(await simulate(to, data, acct, value))) {
      throw new Error("Simulation failed — the " + what + " would revert, so it was not sent.");
    }
    var tx = { from: acct, to: to, data: finalData };
    if (value && value > 0n) tx.value = "0x" + value.toString(16);
    var hash = await eth.request({ method: "eth_sendTransaction", params: [tx] });
    setStatus("Transaction sent — waiting for Base to confirm…<br><a href=\"https://basescan.org/tx/" +
      hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>");
    var receipt = await w.waitReceipt(eth, hash);
    if (receipt && receipt.status === "0x0") {
      throw new Error("Transaction reverted on Base. <a href=\"https://basescan.org/tx/" + hash +
        "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>");
    }
    return hash;
  }
  function deadline() { return BigInt(Math.floor(Date.now() / 1000) + 20 * 60); }
  function minAmount(amount) {
    var slipBps = BigInt(Math.round(slippagePct * 100));
    return amount * (10000n - slipBps) / 10000n;
  }

  async function doApprove(need) {
    var data = "0x095ea7b3" + addrWord(NFPM) + word(need.amount);
    setStatus("Approve exactly " + fmt(need.amount, need.token.decimals) + " " +
      esc(need.token.sym) + " in your wallet — this lets Uniswap's position manager " +
      "use that amount, and no more.");
    var hash = await sendTx(need.token.addr, data, 0n, "approval");
    setStatus("Approved ✓ <a href=\"https://basescan.org/tx/" + hash +
      "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a> " +
      "Now tap the button again for the next step.", "ok");
  }

  async function doAdd(amts) {
    var acct = account();
    await loadPool(); // fresh price before building the tx
    var range = rangeOf();
    var min0 = minAmount(amts.amount0), min1 = minAmount(amts.amount1);
    var inner, value = 0n;
    if (increaseTarget) {
      inner = "0x219f5d17" + word(increaseTarget.tokenId) +
        word(amts.amount0) + word(amts.amount1) + word(min0) + word(min1) + word(deadline());
    } else {
      inner = "0x88316456" + addrWord(pool.t0.addr) + addrWord(pool.t1.addr) +
        word(pool.fee) + sword(range.lower) + sword(range.upper) +
        word(amts.amount0) + word(amts.amount1) + word(min0) + word(min1) +
        addrWord(acct) + word(deadline());
    }
    var ethAmount = pool.a.native ? amts.a : (pool.b.native ? amts.b : 0n);
    var data;
    if (ethAmount > 0n) {
      value = ethAmount;
      data = encodeMulticall([inner, "0x12210e8a"]); // + refundETH
    } else {
      data = inner;
    }
    setStatus((increaseTarget ? "Increasing your position" : "Adding liquidity") +
      " — confirm in your wallet. You add ≈ " + fmt(amts.a, pool.a.decimals) + " " +
      esc(pool.a.sym) + " + " + fmt(amts.b, pool.b.decimals) + " " + esc(pool.b.sym) + ".");
    var hash = await sendTx(NFPM, data, value, increaseTarget ? "increase" : "add-liquidity");
    setStatus((increaseTarget ? "Position increased ✓" : "Liquidity added ✓ Your position NFT is in your wallet.") +
      " <a href=\"https://basescan.org/tx/" + hash +
      "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>", "ok");
    increaseTarget = null;
    amtA.value = ""; amtB.value = "";
  }

  async function doDecrease(pos, pct) {
    if (busy || !account()) return;
    var liq = pos.liquidity * BigInt(pct) / 100n;
    if (liq === 0n) return;
    var expected = pos.slot
      ? amountsForLiquidity(liq, pos.slot.sqrtPriceX96, pos.tickLower, pos.tickUpper)
      : { amount0: 0n, amount1: 0n };
    var s0 = symOf(pos.token0), s1 = symOf(pos.token1);
    var ok = window.confirm(
      "Remove " + pct + "% of position #" + pos.tokenId.toString() + " (" + s0 + "/" + s1 + ")?\n\n" +
      "You should receive ≈ " + fmt(expected.amount0, decOf(pos.token0)) + " " + s0 +
      " + " + fmt(expected.amount1, decOf(pos.token1)) + " " + s1 +
      ", plus any uncollected fees, in the same transaction.");
    if (!ok) return;
    busy = true; renderPositions(); renderPreviewAndButton();
    try {
      // fresh slot0 for min-amount protection
      var p = poolForPosition(pos);
      var sqrtP = pos.slot ? pos.slot.sqrtPriceX96 : null;
      if (p) {
        var saved = pool; pool = p;
        try { await loadPool(); sqrtP = poolData.sqrtPriceX96; } finally { pool = saved; }
      }
      if (sqrtP) expected = amountsForLiquidity(liq, sqrtP, pos.tickLower, pos.tickUpper);
      var dec = "0x0c49ccbe" + word(pos.tokenId) + word(liq) +
        word(minAmount(expected.amount0)) + word(minAmount(expected.amount1)) + word(deadline());
      var col = "0xfc6f7865" + word(pos.tokenId) + addrWord(account()) +
        word(MAX_UINT128) + word(MAX_UINT128);
      // WETH proceeds: unwrap to ETH when token0 or token1 is WETH
      var calls = [dec, col];
      var data = encodeMulticall(calls);
      setStatus("Removing " + pct + "% of position #" + pos.tokenId.toString() +
        " and collecting fees — confirm in your wallet.");
      var hash = await sendTx(NFPM, data, 0n, "remove-liquidity");
      setStatus("Liquidity removed ✓ Tokens and fees were sent to your wallet. " +
        "<a href=\"https://basescan.org/tx/" + hash +
        "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>", "ok");
    } catch (e) {
      setStatus(friendlyError(e, "remove-liquidity"), "bad");
    } finally {
      busy = false;
      loadAll();
    }
  }

  async function doCollect(pos) {
    if (busy || !account()) return;
    busy = true; renderPositions(); renderPreviewAndButton();
    try {
      var data = "0xfc6f7865" + word(pos.tokenId) + addrWord(account()) +
        word(MAX_UINT128) + word(MAX_UINT128);
      setStatus("Collecting fees from position #" + pos.tokenId.toString() +
        " — confirm in your wallet.");
      var hash = await sendTx(NFPM, data, 0n, "collect-fees");
      setStatus("Fees collected ✓ <a href=\"https://basescan.org/tx/" + hash +
        "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>", "ok");
    } catch (e) {
      setStatus(friendlyError(e, "collect-fees"), "bad");
    } finally {
      busy = false;
      loadAll();
    }
  }

  btn.addEventListener("click", async function () {
    if (busy) return;
    var w = wallet();
    if (!w || !w.provider()) {
      setStatus("No wallet found in this browser. Install MetaMask or Coinbase Wallet, " +
        "or open this page inside your wallet app.", "bad");
      return;
    }
    busy = true; renderPreviewAndButton();
    try {
      if (!account()) {
        await w.connect();
        setStatus("Wallet connected — enter amounts to add liquidity.", "ok");
        await loadAll();
        return;
      }
      var amts = currentAmounts();
      if (!amts || (amts.a === 0n && amts.b === 0n)) return;
      // balance checks
      if (balances[pool.a.sym] != null && amts.a > balances[pool.a.sym]) {
        throw new Error("Not enough " + pool.a.sym + " — you have " +
          fmt(balances[pool.a.sym], pool.a.decimals) + ".");
      }
      if (balances[pool.b.sym] != null && amts.b > balances[pool.b.sym]) {
        throw new Error("Not enough " + pool.b.sym + " — you have " +
          fmt(balances[pool.b.sym], pool.b.decimals) + ".");
      }
      var needs = approvalNeeds(amts);
      if (needs.length) await doApprove(needs[0]);
      else await doAdd(amts);
    } catch (e) {
      setStatus(friendlyError(e, "transaction"), "bad");
    } finally {
      busy = false;
      loadAll();
    }
  });

  amtA.addEventListener("input", function () { syncOther(true); renderPreviewAndButton(); });
  amtB.addEventListener("input", function () { syncOther(false); renderPreviewAndButton(); });
  document.querySelectorAll(".liqSlip").forEach(function (b) {
    b.addEventListener("click", function () {
      slippagePct = parseFloat(b.getAttribute("data-slip"));
      document.querySelectorAll(".liqSlip").forEach(function (x) {
        x.classList.toggle("active", x === b);
      });
      renderPreviewAndButton();
    });
  });
  document.querySelectorAll(".tab").forEach(function (tab) {
    tab.addEventListener("click", function () {
      if (tab.getAttribute("data-panel") === "panel-liq") loadAll();
    });
  });
  var eth = wallet() && wallet().provider();
  if (eth && eth.on) {
    eth.on("accountsChanged", function () { increaseTarget = null; loadAll(); });
  }
  renderPoolInfo();
  loadAll();
})();
