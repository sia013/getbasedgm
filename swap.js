// Swap tab — Uniswap v3 on Base mainnet (8453), direct contract integration.
//
// Route chosen over the Uniswap Trading API: no API key / extra account
// needed, quotes come from the onchain QuoterV2 via eth_call, execution goes
// through SwapRouter02 wrapped in multicall(deadline, [...]) so every swap
// carries a deadline. Only a small, verified token set is offered.
//
// Verified addresses (checked 2026-12-31):
// - SwapRouter02 0x2626664c2603336E57B271c5C0b26F421741e481 and
//   QuoterV2     0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a and
//   WETH         0x4200000000000000000000000000000000000006
//   Source: Uniswap Developers, "Base Deployments"
//   https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments
// - USDC 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (6 decimals, read onchain)
//   Source: Circle, "USDC contract addresses"
//   https://developers.circle.com/stablecoins/usdc-contract-addresses
// - cbBTC 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf (8 decimals, read onchain)
//   Source: Coinbase Help (cbBTC on Base)
//   https://help.coinbase.com/en/coinbase/trading-and-funding/loan/loan-backup
// - DAI 0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb (18 decimals, read onchain)
//   Source: Coinbase Wallet token page for DAI on Base
//   https://wallet.coinbase.com/price/dai-base-0x50c5725949a6f0c72e6c4a641f24049a917db0cb
//
// Safety: exact-amount approvals only (never unlimited), slippage-bounded
// minimum received, 20-minute deadline, eth_call simulation before sending,
// re-quote right before execution. The ERC-8021 attribution suffix is
// appended to swap calldata only when simulation with the suffix succeeds;
// otherwise the swap is sent without it rather than risking a revert.
(function () {
  "use strict";

  var RPC_URL = "https://mainnet.base.org";
  var ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
  var QUOTER = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
  var WETH = "0x4200000000000000000000000000000000000006";
  var ADDRESS_THIS = "0x0000000000000000000000000000000000000002";
  var FEE_TIERS = [100, 500, 3000, 10000];

  var TOKENS = [
    { sym: "ETH",   name: "Ether",              addr: WETH, decimals: 18, native: true },
    { sym: "USDC",  name: "USD Coin",           addr: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    { sym: "WETH",  name: "Wrapped Ether",      addr: WETH, decimals: 18 },
    { sym: "cbBTC", name: "Coinbase Wrapped BTC", addr: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8 },
    { sym: "DAI",   name: "Dai Stablecoin",     addr: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", decimals: 18 }
  ];
  function token(sym) { return TOKENS.filter(function (t) { return t.sym === sym; })[0]; }

  var $ = function (id) { return document.getElementById(id); };
  var fromAmt = $("fromAmt"), toAmt = $("toAmt"), fromTok = $("fromTok"), toTok = $("toTok");
  var swapBtn = $("swapBtn"), statusEl = $("swapStatus");
  if (!fromAmt || !swapBtn) return;

  TOKENS.forEach(function (t) {
    [fromTok, toTok].forEach(function (sel) {
      var o = document.createElement("option");
      o.value = t.sym; o.textContent = t.sym;
      sel.appendChild(o);
    });
  });
  fromTok.value = "ETH"; toTok.value = "USDC";

  var slippagePct = 0.5;
  var quote = null;          // { amountIn, amountOut, minOut, route, path, feeLabel, impactPct, gasEth }
  var allowance = null;      // BigInt or null when not applicable/unknown
  var balances = {};         // sym -> BigInt
  var quoteSeq = 0;
  var busy = false;

  function wallet() { return window.__gmWallet || null; }
  function account() { var w = wallet(); return w ? w.getAccount() : null; }

  function setStatus(html, kind) {
    statusEl.innerHTML = html;
    statusEl.className = "swapStatus show" + (kind ? " " + kind : "");
  }
  function clearStatus() { statusEl.className = "swapStatus"; statusEl.innerHTML = ""; }

  // ---- amount helpers (BigInt, no float money math) ----
  function parseUnits(str, decimals) {
    str = String(str).trim();
    if (!/^\d*(\.\d*)?$/.test(str) || str === "" || str === ".") return null;
    var parts = str.split(".");
    var whole = parts[0] || "0";
    var frac = (parts[1] || "").slice(0, decimals).padEnd(decimals, "0");
    try { return BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(frac || "0"); }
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

  // ---- ABI encoding helpers ----
  function word(v) { return BigInt(v).toString(16).padStart(64, "0"); }
  function addrWord(a) { return a.toLowerCase().replace(/^0x/, "").padStart(64, "0"); }
  function bytesTail(hex) { // hex without 0x
    var len = hex.length / 2;
    var padded = hex + "0".repeat((32 - (len % 32)) % 32 * 2);
    return word(len) + padded;
  }
  function encodeQuoteSingle(tIn, tOut, amountIn, fee) {
    return "0xc6a5026a" + addrWord(tIn) + addrWord(tOut) + word(amountIn) + word(fee) + word(0);
  }
  function encodeQuotePath(pathHex, amountIn) {
    return "0xcdca1753" + word(64) + word(amountIn) + bytesTail(pathHex);
  }
  function encodeExactInputSingle(tIn, tOut, fee, recipient, amountIn, minOut) {
    return "0x04e45aaf" + addrWord(tIn) + addrWord(tOut) + word(fee) +
      addrWord(recipient) + word(amountIn) + word(minOut) + word(0);
  }
  function encodeExactInput(pathHex, recipient, amountIn, minOut) {
    return "0xb858183f" + word(128) + addrWord(recipient) + word(amountIn) + word(minOut) + bytesTail(pathHex);
  }
  function encodeUnwrap(minOut, recipient) {
    return "0x49404b7c" + word(minOut) + addrWord(recipient);
  }
  function encodeRefund() { return "0x12210e8a"; }
  function encodeMulticall(deadline, calls) {
    // multicall(uint256,bytes[])
    var heads = "", tails = "", offset = 32 * calls.length;
    calls.forEach(function (c) {
      var tail = bytesTail(c.replace(/^0x/, ""));
      heads += word(offset);
      tails += tail;
      offset += tail.length / 2;
    });
    return "0x5ae401dc" + word(deadline) + word(64) + word(calls.length) + heads + tails;
  }
  function pathHex(tokens, fees) {
    var hex = "";
    tokens.forEach(function (t, i) {
      hex += t.replace(/^0x/, "").toLowerCase();
      if (i < fees.length) hex += fees[i].toString(16).padStart(6, "0");
    });
    return hex;
  }

  // ---- RPC (read-only; quotes work before connecting) ----
  var rpcId = 0;
  async function rpcBatch(calls) {
    var body = calls.map(function (c) {
      return { jsonrpc: "2.0", id: ++rpcId, method: c.method, params: c.params };
    });
    var res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error("Base RPC error " + res.status);
    var out = await res.json();
    var byId = {};
    (Array.isArray(out) ? out : [out]).forEach(function (r) { byId[r.id] = r; });
    return body.map(function (b) { return byId[b.id] || { error: { message: "No RPC response" } }; });
  }
  async function rpc(method, params) {
    var r = (await rpcBatch([{ method: method, params: params }]))[0];
    if (r.error) throw new Error(r.error.message || "RPC error");
    return r.result;
  }
  function firstWord(hex) {
    if (!hex || hex === "0x") return null;
    return BigInt("0x" + hex.slice(2, 66));
  }

  // Candidate routes: direct pools at every fee tier, plus two-hop routes
  // through WETH and USDC. Best quoted output wins.
  function candidateRoutes(tIn, tOut) {
    var routes = [];
    FEE_TIERS.forEach(function (fee) {
      routes.push({ tokens: [tIn, tOut], fees: [fee] });
    });
    [WETH, token("USDC").addr].forEach(function (mid) {
      if (mid.toLowerCase() === tIn.toLowerCase() || mid.toLowerCase() === tOut.toLowerCase()) return;
      FEE_TIERS.forEach(function (f1) {
        FEE_TIERS.forEach(function (f2) {
          routes.push({ tokens: [tIn, mid, tOut], fees: [f1, f2] });
        });
      });
    });
    return routes;
  }
  function routeLabel(route, fromSym, toSym) {
    var symOf = function (a) {
      var t = TOKENS.filter(function (x) { return x.addr.toLowerCase() === a.toLowerCase() && !x.native; })[0];
      return t ? t.sym : a.slice(0, 6) + "…";
    };
    var names = route.tokens.map(function (a, i) {
      if (i === 0) return fromSym;
      if (i === route.tokens.length - 1) return toSym;
      return symOf(a);
    });
    var fees = route.fees.map(function (f) { return (f / 10000) + "%"; }).join(" + ");
    return names.join(" → ") + " · Uniswap v3 fee " + fees;
  }

  async function fetchQuote(amountIn, from, to) {
    var routes = candidateRoutes(from.addr, to.addr);
    var calls = routes.map(function (r) {
      var data = r.fees.length === 1
        ? encodeQuoteSingle(r.tokens[0], r.tokens[1], amountIn, r.fees[0])
        : encodeQuotePath(pathHex(r.tokens, r.fees), amountIn);
      return { method: "eth_call", params: [{ to: QUOTER, data: data }, "latest"] };
    });
    var results = await rpcBatch(calls);
    var best = null;
    results.forEach(function (r, i) {
      if (r.error || !r.result) return;
      var out = firstWord(r.result);
      if (out === null || out <= 0n) return;
      if (!best || out > best.amountOut) {
        best = { amountOut: out, route: routes[i] };
      }
    });
    return best;
  }

  async function refreshBalances() {
    var acct = account();
    if (!acct) {
      $("fromBal").textContent = "Balance: —";
      $("toBal").textContent = "Balance: —";
      return;
    }
    var calls = TOKENS.map(function (t) {
      return t.native
        ? { method: "eth_getBalance", params: [acct, "latest"] }
        : { method: "eth_call", params: [{ to: t.addr, data: "0x70a08231" + addrWord(acct) }, "latest"] };
    });
    try {
      var results = await rpcBatch(calls);
      TOKENS.forEach(function (t, i) {
        var r = results[i];
        balances[t.sym] = (!r.error && r.result) ? BigInt(r.result) : null;
      });
    } catch (e) { /* balances are informational */ }
    renderBalances();
  }
  function renderBalances() {
    var from = token(fromTok.value), to = token(toTok.value);
    var fb = balances[from.sym], tb = balances[to.sym];
    $("fromBal").textContent = "Balance: " + (fb == null ? "—" : fmt(fb, from.decimals) + " " + from.sym);
    $("toBal").textContent = "Balance: " + (tb == null ? "—" : fmt(tb, to.decimals) + " " + to.sym);
  }

  async function refreshAllowance(amountIn, from) {
    allowance = null;
    var acct = account();
    if (!acct || from.native) return;
    try {
      var res = await rpc("eth_call", [{
        to: from.addr,
        data: "0xdd62ed3e" + addrWord(acct) + addrWord(ROUTER)
      }, "latest"]);
      allowance = firstWord(res);
    } catch (e) { allowance = null; }
  }

  function buildSwapCalldata(q, from, to, acct, deadline) {
    var nativeOut = !!to.native;
    var recipient = nativeOut ? ADDRESS_THIS : acct;
    var swapCall = q.route.fees.length === 1
      ? encodeExactInputSingle(q.route.tokens[0], q.route.tokens[1], q.route.fees[0], recipient, q.amountIn, q.minOut)
      : encodeExactInput(pathHex(q.route.tokens, q.route.fees), recipient, q.amountIn, q.minOut);
    var calls = [swapCall];
    if (nativeOut) calls.push(encodeUnwrap(q.minOut, acct));
    if (from.native) calls.push(encodeRefund());
    return encodeMulticall(deadline, calls);
  }

  async function estimateGasEth(q, from, to, acct, deadline) {
    if (!acct) return null;
    // Only meaningful when the swap would actually execute: native input,
    // or an existing allowance covering the amount.
    if (!from.native && (allowance === null || allowance < q.amountIn)) return null;
    try {
      var data = buildSwapCalldata(q, from, to, acct, deadline);
      var suffix = (wallet() && wallet().dataSuffix) || "";
      var results = await rpcBatch([
        { method: "eth_estimateGas", params: [{ from: acct, to: ROUTER, value: from.native ? "0x" + q.amountIn.toString(16) : "0x0", data: data + suffix }] },
        { method: "eth_gasPrice", params: [] }
      ]);
      if (results[0].error || results[1].error) return null;
      var gas = BigInt(results[0].result), price = BigInt(results[1].result);
      return { gas: gas, feeWei: gas * price };
    } catch (e) { return null; }
  }

  function updateButton() {
    var from = token(fromTok.value);
    var acct = account();
    if (busy) return;
    if (!acct) { swapBtn.disabled = false; swapBtn.textContent = "Connect wallet"; return; }
    var amountIn = parseUnits(fromAmt.value, from.decimals);
    if (!amountIn || amountIn <= 0n) { swapBtn.disabled = true; swapBtn.textContent = "Enter an amount"; return; }
    if (from.addr.toLowerCase() === token(toTok.value).addr.toLowerCase()) {
      swapBtn.disabled = true; swapBtn.textContent = "Choose two different tokens"; return;
    }
    var bal = balances[from.sym];
    if (bal != null && amountIn > bal) {
      swapBtn.disabled = true; swapBtn.textContent = "Insufficient " + from.sym + " balance"; return;
    }
    if (!quote) { swapBtn.disabled = true; swapBtn.textContent = "Getting quote…"; return; }
    if (!from.native && allowance !== null && allowance < amountIn) {
      swapBtn.disabled = false;
      swapBtn.textContent = "Approve exactly " + fmt(amountIn, from.decimals) + " " + from.sym;
      return;
    }
    swapBtn.disabled = false;
    swapBtn.textContent = "Swap " + from.sym + " → " + toTok.value;
  }

  var debounce = null;
  function scheduleQuote() {
    clearTimeout(debounce);
    debounce = setTimeout(updateQuote, 500);
  }

  async function updateQuote() {
    var seq = ++quoteSeq;
    var from = token(fromTok.value), to = token(toTok.value);
    var amountIn = parseUnits(fromAmt.value, from.decimals);
    quote = null;
    renderBalances();
    if (!amountIn || amountIn <= 0n || from.addr.toLowerCase() === to.addr.toLowerCase()) {
      toAmt.value = "";
      $("quoteBox").style.display = "none";
      $("rateLine").textContent = "";
      if (from.addr.toLowerCase() === to.addr.toLowerCase() && fromAmt.value) {
        setStatus("ETH and WETH are the same underlying asset (1:1 wrap), so there's nothing to swap between them. Pick a different pair.", "bad");
      }
      updateButton();
      return;
    }
    clearStatus();
    updateButton();
    try {
      var best = await fetchQuote(amountIn, from, to);
      if (seq !== quoteSeq) return;
      if (!best) {
        toAmt.value = "";
        $("quoteBox").style.display = "none";
        setStatus("No Uniswap v3 route found for this pair and amount on Base. Try a different amount or pair.", "bad");
        updateButton();
        return;
      }
      var slipBps = BigInt(Math.round(slippagePct * 100));
      var minOut = best.amountOut * (10000n - slipBps) / 10000n;
      quote = {
        amountIn: amountIn, amountOut: best.amountOut, minOut: minOut,
        route: best.route, fromSym: from.sym, toSym: to.sym
      };
      toAmt.value = formatUnits(best.amountOut, to.decimals, 10);
      var rate = Number(formatUnits(best.amountOut, to.decimals, 18)) /
                 Number(formatUnits(amountIn, from.decimals, 18));
      $("rateLine").textContent = isFinite(rate)
        ? "1 " + from.sym + " ≈ " + rate.toLocaleString("en-US", { maximumFractionDigits: 6 }) + " " + to.sym
        : "";
      $("qMin").textContent = fmt(minOut, to.decimals) + " " + to.sym + " (" + slippagePct + "% slippage)";
      $("qRoute").textContent = routeLabel(best.route, from.sym, to.sym);
      $("quoteBox").style.display = "block";

      // Price impact estimate: compare against a 100x smaller quote on the
      // same route (includes the pool fee, labelled as such).
      $("qImpact").textContent = "…";
      var smallIn = amountIn / 100n;
      if (smallIn > 0n) {
        var refData = best.route.fees.length === 1
          ? encodeQuoteSingle(best.route.tokens[0], best.route.tokens[1], smallIn, best.route.fees[0])
          : encodeQuotePath(pathHex(best.route.tokens, best.route.fees), smallIn);
        try {
          var refRes = await rpc("eth_call", [{ to: QUOTER, data: refData }, "latest"]);
          if (seq !== quoteSeq) return;
          var refOut = firstWord(refRes);
          if (refOut && refOut > 0n) {
            var impact = 1 - Number(best.amountOut) / Number(refOut * 100n);
            var pct = Math.max(0, impact * 100);
            quote.impactPct = pct;
            $("qImpact").innerHTML = pct.toFixed(2) + "%" +
              (pct > 2 ? " <span class=\"warn\">— high, consider a smaller amount</span>" : "");
          } else { $("qImpact").textContent = "—"; }
        } catch (e) { if (seq === quoteSeq) $("qImpact").textContent = "—"; }
      } else { $("qImpact").textContent = "—"; }

      await refreshAllowance(amountIn, from);
      if (seq !== quoteSeq) return;
      var deadline = Math.floor(Date.now() / 1000) + 20 * 60;
      var gas = await estimateGasEth(quote, from, to, account(), deadline);
      if (seq !== quoteSeq) return;
      $("qGas").textContent = gas
        ? "~" + fmt(gas.feeWei, 18) + " ETH"
        : (account() ? "Shown after approval / in your wallet" : "Connect wallet to estimate");
      updateButton();
    } catch (e) {
      if (seq !== quoteSeq) return;
      setStatus("Couldn't fetch a quote from Base right now. Check your connection and try again.", "bad");
      updateButton();
    }
  }

  function friendlyError(e, what) {
    if (e && e.code === 4001) return "You declined the " + what + " in your wallet. Nothing was sent.";
    var msg = (e && e.message) ? e.message : String(e);
    if (/insufficient funds/i.test(msg)) return "Insufficient funds for this swap plus the network fee. Lower the amount and try again.";
    if (/too little received|slippage/i.test(msg)) return "The price moved beyond your slippage tolerance, so the swap would revert. Refresh the quote or raise slippage carefully.";
    return "The " + what + " failed: " + msg;
  }

  async function doApprove(from, amountIn) {
    var w = wallet(), eth = w.provider(), acct = account();
    await w.ensureBase(eth);
    // Simulate the exact-amount approval first.
    var data = "0x095ea7b3" + addrWord(ROUTER) + word(amountIn);
    await rpc("eth_call", [{ from: acct, to: from.addr, data: data }, "latest"]);
    setStatus("Approve <strong>exactly " + fmt(amountIn, from.decimals) + " " + from.sym +
      "</strong> for Uniswap's router in your wallet. This is not an unlimited approval — it covers only this swap amount.");
    var hash = await eth.request({
      method: "eth_sendTransaction",
      params: [{ from: acct, to: from.addr, value: "0x0", data: data }]
    });
    setStatus("Approval sent — waiting for Base to confirm…<br><a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>");
    var receipt = await w.waitReceipt(eth, hash);
    if (receipt && receipt.status === "0x0") throw new Error("Approval transaction reverted on Base.");
    await refreshAllowance(amountIn, from);
    setStatus("Approved ✓ Now review the quote and tap Swap.", "ok");
  }

  async function doSwap(from, to, amountIn) {
    var w = wallet(), eth = w.provider(), acct = account();
    await w.ensureBase(eth);

    // Re-quote right before execution; never execute on a stale quote.
    setStatus("Refreshing quote before you sign…");
    var best = await fetchQuote(amountIn, from, to);
    if (!best) throw new Error("No route available right now. Nothing was sent.");
    var slipBps = BigInt(Math.round(slippagePct * 100));
    var minOut = best.amountOut * (10000n - slipBps) / 10000n;
    var q = { amountIn: amountIn, amountOut: best.amountOut, minOut: minOut, route: best.route };
    quote = q;
    toAmt.value = formatUnits(best.amountOut, to.decimals, 10);
    $("qMin").textContent = fmt(minOut, to.decimals) + " " + to.sym + " (" + slippagePct + "% slippage)";
    $("qRoute").textContent = routeLabel(best.route, from.sym, to.sym);

    if (quote.impactPct != null && quote.impactPct > 15) {
      if (!window.confirm("Price impact is very high (~" + quote.impactPct.toFixed(1) + "%). You may receive far less than the market rate. Continue anyway?")) {
        setStatus("Swap cancelled. Consider a smaller amount.", "bad");
        return;
      }
    }

    var deadline = Math.floor(Date.now() / 1000) + 20 * 60;
    var data = buildSwapCalldata(q, from, to, acct, deadline);
    var suffix = w.dataSuffix || "";
    var value = from.native ? "0x" + amountIn.toString(16) : "0x0";

    // Simulate before sending. Prefer calldata with the attribution suffix;
    // only fall back to plain calldata if the suffixed version fails
    // simulation while the plain version succeeds.
    var useSuffix = false;
    try {
      await rpc("eth_call", [{ from: acct, to: ROUTER, value: value, data: data + suffix }, "latest"]);
      useSuffix = true;
    } catch (simErr) {
      try {
        await rpc("eth_call", [{ from: acct, to: ROUTER, value: value, data: data }, "latest"]);
        useSuffix = false;
      } catch (simErr2) {
        throw new Error("Simulation failed, so nothing was sent. " +
          ((simErr2 && simErr2.message) ? simErr2.message : "") +
          " Common causes: price moved beyond slippage, or balance/allowance changed. Refresh and try a smaller amount.");
      }
    }

    setStatus("Confirm the swap in your wallet: <strong>" + fmt(amountIn, from.decimals) + " " + from.sym +
      " → at least " + fmt(minOut, to.decimals) + " " + to.sym + "</strong> on Uniswap. Deadline 20 minutes.");
    var hash = await eth.request({
      method: "eth_sendTransaction",
      params: [{ from: acct, to: ROUTER, value: value, data: data + (useSuffix ? suffix : "") }]
    });
    setStatus("Swap sent — waiting for Base to confirm…<br><a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>");
    var receipt = await w.waitReceipt(eth, hash);
    if (receipt && receipt.status === "0x0") {
      setStatus("The swap reverted on Base — your input tokens were not spent (only the network fee). " +
        "<a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>", "bad");
      return;
    }
    setStatus("Swap confirmed ☀️ " + fmt(amountIn, from.decimals) + " " + from.sym + " → " + to.sym +
      " via Uniswap on Base.<br><a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View your swap on Basescan ↗</a>", "ok");
    await refreshBalances();
    scheduleQuote();
  }

  swapBtn.addEventListener("click", async function () {
    if (busy) return;
    var from = token(fromTok.value), to = token(toTok.value);
    var amountIn = parseUnits(fromAmt.value, from.decimals);
    busy = true;
    var prevLabel = swapBtn.textContent;
    try {
      if (!account()) {
        swapBtn.textContent = "Connecting…";
        await wallet().connect();
        await refreshBalances();
        scheduleQuote();
        return;
      }
      if (!amountIn || amountIn <= 0n) return;
      if (!from.native && allowance !== null && allowance < amountIn) {
        swapBtn.disabled = true; swapBtn.textContent = "Approving…";
        await doApprove(from, amountIn);
        return;
      }
      swapBtn.disabled = true; swapBtn.textContent = "Swapping…";
      await doSwap(from, to, amountIn);
    } catch (e) {
      setStatus(friendlyError(e, /approv/i.test(prevLabel) ? "approval" : "swap"), "bad");
    } finally {
      busy = false;
      swapBtn.disabled = false;
      updateButton();
    }
  });

  $("flipBtn").addEventListener("click", function () {
    var a = fromTok.value; fromTok.value = toTok.value; toTok.value = a;
    if (toAmt.value) fromAmt.value = toAmt.value;
    scheduleQuote();
  });
  $("maxBtn").addEventListener("click", function () {
    var from = token(fromTok.value);
    var bal = balances[from.sym];
    if (bal == null) { setStatus("Connect your wallet first so we can read your balance.", "bad"); return; }
    var amt = bal;
    if (from.native) {
      var reserve = 300000000000000n; // keep ~0.0003 ETH for the network fee
      amt = bal > reserve ? bal - reserve : 0n;
      if (amt === 0n) { setStatus("Your ETH balance is too small to swap and still cover the network fee.", "bad"); return; }
    }
    fromAmt.value = formatUnits(amt, from.decimals, from.decimals);
    scheduleQuote();
  });
  [fromAmt].forEach(function (el) { el.addEventListener("input", scheduleQuote); });
  [fromTok, toTok].forEach(function (el) {
    el.addEventListener("change", function () { renderBalances(); scheduleQuote(); });
  });
  document.querySelectorAll(".slipBtn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".slipBtn").forEach(function (b) { b.classList.toggle("active", b === btn); });
      $("slipCustom").value = "";
      slippagePct = parseFloat(btn.getAttribute("data-slip"));
      $("slipWarn").style.display = slippagePct > 1 ? "block" : "none";
      scheduleQuote();
    });
  });
  $("slipCustom").addEventListener("input", function () {
    var v = parseFloat(this.value);
    if (!isFinite(v)) return;
    document.querySelectorAll(".slipBtn").forEach(function (b) { b.classList.remove("active"); });
    slippagePct = Math.min(5, Math.max(0.01, v));
    $("slipWarn").style.display = slippagePct > 1 ? "block" : "none";
    scheduleQuote();
  });

  // Refresh balances when the Swap tab is opened or the account changes.
  document.querySelectorAll(".tab").forEach(function (tab) {
    tab.addEventListener("click", function () {
      if (tab.getAttribute("data-panel") === "panel-swap") {
        refreshBalances().then(scheduleQuote);
      }
    });
  });
  var eth = wallet() && wallet().provider();
  if (eth && eth.on) {
    eth.on("accountsChanged", function () {
      balances = {}; allowance = null;
      refreshBalances().then(scheduleQuote);
    });
    // App-level connect/disconnect from the top bar (no accountsChanged fires).
    window.addEventListener("gm-wallet-changed", function () {
      balances = {}; allowance = null;
      refreshBalances().then(scheduleQuote);
    });
  }

  updateButton();
  refreshBalances();
})();
