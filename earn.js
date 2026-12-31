// Earn tab — Aave V3 lend/borrow on Base mainnet (8453), direct contracts.
//
// Verified addresses (checked 2026-12-31):
// Source: BGD Labs Aave Address Book (@bgd-labs/aave-address-book, AaveV3Base),
// the address registry maintained for Aave deployments:
// https://cdn.jsdelivr.net/npm/@bgd-labs/aave-address-book@4.44.22/dist/AaveV3Base-Oku0Pi8l.d.mts
// - Pool                    0xA238Dd80C259a72e81d7e4664a9801593F98d1c5
// - PoolAddressesProvider   0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D
// - AaveProtocolDataProvider 0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A
// - UiPoolDataProvider      0xb84A20e848baE3e13897934bB4e74E2225f4546B
// - Oracle                  0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156
// - WrappedTokenGatewayV3   0xa0d9C1E9E48Ca30c8d8C3B5D69FF5dc1f6DFfC24
// Assets (underlying / decimals, from the same address book, reserves
// confirmed live via Pool.getReservesList() + DataProvider reads):
// - WETH  0x4200000000000000000000000000000000000006 (18)
// - USDC  0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (6)
// - cbBTC 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf (8)
// DAI is NOT an Aave reserve on Base (not in getReservesList, reserve reads
// revert), so it is intentionally not offered here.
// ETH supply/withdraw/repay go through WrappedTokenGatewayV3
// (depositETH / withdrawETH / repayETH, signatures per Aave docs:
// https://aave.com/docs/aave-v3/smart-contracts/wrapped-token-gateway).
// Borrowing "ETH" borrows WETH from the Pool (gateway borrowETH would need
// credit delegation, which we avoid); the UI labels it as WETH.
//
// Safety: exact-amount approvals only (separate labelled step, simulated),
// eth_call simulation before every action, health-factor preview with a
// hard block below 1.1 and a strong warning below 1.5, conservative Max
// amounts (never 100% of the theoretical borrow/withdraw limit when debt
// exists). ERC-8021 attribution suffix appended to action calldata only
// when simulation with the suffix succeeds; never shown in the UI.
(function () {
  "use strict";

  var RPC_URL = "https://mainnet.base.org";
  var POOL = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
  var DATA_PROVIDER = "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A";
  var ORACLE = "0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156";
  var GATEWAY = "0xa0d9C1E9E48Ca30c8d8C3B5D69FF5dc1f6DFfC24";
  var WETH = "0x4200000000000000000000000000000000000006";
  var MAX_UINT = (1n << 256n) - 1n;

  // reserve = underlying asset in Aave. ETH and WETH share the WETH reserve.
  var ASSETS = [
    { sym: "ETH",   name: "Ether (via WETH reserve)", reserve: WETH, decimals: 18, native: true },
    { sym: "WETH",  name: "Wrapped Ether", reserve: WETH, decimals: 18 },
    { sym: "USDC",  name: "USD Coin", reserve: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    { sym: "cbBTC", name: "Coinbase Wrapped BTC", reserve: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8 }
  ];
  var RESERVES = [WETH, ASSETS[2].reserve, ASSETS[3].reserve];
  function asset(sym) { return ASSETS.filter(function (a) { return a.sym === sym; })[0]; }

  var $ = function (id) { return document.getElementById(id); };
  var marketEl = $("earnMarkets"), posEl = $("earnPosition"), statusEl = $("earnStatus");
  var assetSel = $("earnAsset"), amtInput = $("earnAmt"), actionBtn = $("earnBtn");
  if (!marketEl || !actionBtn) return;

  ASSETS.forEach(function (a) {
    var o = document.createElement("option");
    o.value = a.sym; o.textContent = a.sym;
    assetSel.appendChild(o);
  });
  assetSel.value = "ETH";

  var action = "supply"; // supply | withdraw | borrow | repay
  var markets = {};      // reserve addr (lower) -> market data
  var position = null;   // account data + per-reserve user data
  var balances = {};     // sym -> BigInt wallet balance
  var allowance = null;  // BigInt for current approval need, or null
  var busy = false;
  var loadSeq = 0;

  function wallet() { return window.__gmWallet || null; }
  function account() { var w = wallet(); return w ? w.getAccount() : null; }
  function setStatus(html, kind) {
    statusEl.innerHTML = html;
    statusEl.className = "swapStatus show" + (kind ? " " + kind : "");
  }
  function clearStatus() { statusEl.className = "swapStatus"; statusEl.innerHTML = ""; }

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
  function fmtUsd(v) { // v is a JS number of USD
    if (!isFinite(v)) return "—";
    return "$" + v.toLocaleString("en-US", { maximumFractionDigits: v < 1 ? 4 : 2 });
  }
  function rayToApy(ray) { // ray = APR * 1e27 (BigInt)
    var apr = Number(ray) / 1e27;
    return (Math.expm1(apr)) * 100; // continuous compounding approx of Aave APY
  }
  function pct(x) { return x.toFixed(2) + "%"; }

  // ---- ABI helpers ----
  function word(v) { return BigInt(v).toString(16).padStart(64, "0"); }
  function addrWord(a) { return a.toLowerCase().replace(/^0x/, "").padStart(64, "0"); }
  function words(hex) {
    if (!hex || hex === "0x") return [];
    var out = [];
    for (var i = 2; i + 64 <= hex.length; i += 64) out.push(BigInt("0x" + hex.slice(i, i + 64)));
    return out;
  }
  function addrFromWord(hex, idx) {
    return "0x" + hex.slice(2 + idx * 64 + 24, 2 + (idx + 1) * 64);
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
  async function rpc(method, params) {
    var r = (await rpcBatch([{ method: method, params: params }]))[0];
    if (r.error) throw new Error(r.error.message || "RPC error");
    return r.result;
  }
  function ethCall(to, data, from, value) {
    var tx = { to: to, data: data };
    if (from) tx.from = from;
    if (value) tx.value = value;
    return { method: "eth_call", params: [tx, "latest"] };
  }

  // ---- data loading ----
  async function loadMarkets() {
    var calls = [];
    RESERVES.forEach(function (r) {
      calls.push(ethCall(DATA_PROVIDER, "0x35ea6a75" + addrWord(r)));   // getReserveData
      calls.push(ethCall(DATA_PROVIDER, "0x3e150141" + addrWord(r)));   // getReserveConfigurationData
      calls.push(ethCall(ORACLE, "0xb3596f07" + addrWord(r)));          // getAssetPrice
      calls.push(ethCall(POOL, "0x35ea6a75" + addrWord(r)));            // Pool.getReserveData (aToken addr)
    });
    var results = await rpcBatch(calls);
    RESERVES.forEach(function (r, i) {
      var d = words(results[i * 4].result);
      var c = words(results[i * 4 + 1].result);
      var price = words(results[i * 4 + 2].result)[0];
      var poolHex = results[i * 4 + 3].result;
      if (d.length < 12 || c.length < 10 || price == null) return;
      markets[r.toLowerCase()] = {
        reserve: r,
        totalSupplied: d[2], totalVariableDebt: d[4],
        liquidityRate: d[5], variableBorrowRate: d[6],
        decimals: Number(c[0]), ltv: Number(c[1]), liqThreshold: Number(c[2]),
        collateralEnabled: c[5] === 1n, borrowingEnabled: c[6] === 1n,
        isActive: c[8] === 1n, isFrozen: c[9] === 1n,
        priceUsd: Number(price) / 1e8,
        aToken: poolHex && poolHex.length >= 2 + 9 * 64 ? addrFromWord(poolHex, 8) : null
      };
    });
  }

  async function loadPosition() {
    var acct = account();
    position = null; balances = {};
    if (!acct) return;
    var calls = [ethCall(POOL, "0xbf92857c" + addrWord(acct))]; // getUserAccountData
    RESERVES.forEach(function (r) {
      calls.push(ethCall(DATA_PROVIDER, "0x28dd2d01" + addrWord(r) + addrWord(acct)));
    });
    ASSETS.forEach(function (a) {
      calls.push(a.native
        ? { method: "eth_getBalance", params: [acct, "latest"] }
        : ethCall(a.reserve, "0x70a08231" + addrWord(acct)));
    });
    var results = await rpcBatch(calls);
    var acc = words(results[0].result);
    if (acc.length >= 6) {
      position = {
        collateralUsd: Number(acc[0]) / 1e8,
        debtUsd: Number(acc[1]) / 1e8,
        availableBorrowsUsd: Number(acc[2]) / 1e8,
        liqThresholdBps: Number(acc[3]),
        ltvBps: Number(acc[4]),
        healthFactor: acc[5] >= (1n << 255n) ? Infinity : Number(acc[5]) / 1e18,
        perReserve: {}
      };
      RESERVES.forEach(function (r, i) {
        var u = words(results[1 + i].result);
        if (u.length >= 9) {
          position.perReserve[r.toLowerCase()] = {
            supplied: u[0], variableDebt: u[2], usageAsCollateral: u[8] === 1n
          };
        }
      });
    }
    ASSETS.forEach(function (a, i) {
      var r = results[1 + RESERVES.length + i];
      balances[a.sym] = (!r.error && r.result) ? BigInt(r.result) : null;
    });
  }

  function marketOf(a) { return markets[a.reserve.toLowerCase()]; }
  function userReserveOf(a) {
    return position && position.perReserve[a.reserve.toLowerCase()];
  }
  function amountUsd(a, amount) {
    var m = marketOf(a);
    if (!m || amount == null) return null;
    return Number(formatUnits(amount, a.decimals, 18)) * m.priceUsd;
  }

  // ---- rendering ----
  function renderMarkets() {
    var rows = ASSETS.map(function (a) {
      var m = marketOf(a);
      if (!m) return "<tr><td><strong>" + a.sym + "</strong></td><td colspan=\"5\">Loading…</td></tr>";
      var suppliedUsd = Number(formatUnits(m.totalSupplied, a.decimals, 18)) * m.priceUsd;
      var borrowedUsd = Number(formatUnits(m.totalVariableDebt, a.decimals, 18)) * m.priceUsd;
      var avail = m.totalSupplied > m.totalVariableDebt ? m.totalSupplied - m.totalVariableDebt : 0n;
      var availUsd = Number(formatUnits(avail, a.decimals, 18)) * m.priceUsd;
      return "<tr><td><strong>" + a.sym + "</strong><br><span class=\"small\">" + fmtUsd(m.priceUsd) + "</span></td>" +
        "<td class=\"num\">" + pct(rayToApy(m.liquidityRate)) + "</td>" +
        "<td class=\"num\">" + pct(rayToApy(m.variableBorrowRate)) + "</td>" +
        "<td class=\"num\">" + fmtUsd(suppliedUsd) + "<br><span class=\"small\">avail. " + fmtUsd(availUsd) + "</span></td>" +
        "<td class=\"num\">" + fmtUsd(borrowedUsd) + "</td>" +
        "<td class=\"num\">" + (m.ltv / 100) + "% / " + (m.liqThreshold / 100) + "%</td></tr>";
    }).join("");
    marketEl.innerHTML =
      "<table class=\"board earnTable\"><thead><tr><th>Asset</th><th class=\"num\">Supply APY</th>" +
      "<th class=\"num\">Borrow APY</th><th class=\"num\">Total supplied</th><th class=\"num\">Total borrowed</th>" +
      "<th class=\"num\">Max LTV / Liq. threshold</th></tr></thead><tbody>" + rows + "</tbody></table>" +
      "<p class=\"small\" style=\"margin-top:8px\">Live from Aave V3 contracts on Base. APYs are variable and change with market conditions. ETH and WETH share the same Aave reserve.</p>";
  }

  function hfLabel(hf) {
    if (!isFinite(hf)) return "∞ (no debt)";
    return hf.toFixed(2);
  }
  function renderPosition() {
    if (!account()) {
      posEl.innerHTML = "<p class=\"small\">Connect your wallet to see your Aave position, health factor and borrowing power.</p>";
      return;
    }
    if (!position) { posEl.innerHTML = "<p class=\"small\">Loading your Aave position…</p>"; return; }
    var lines = RESERVES.map(function (r) {
      var a = ASSETS.filter(function (x) { return x.reserve === r && !x.native; })[0] ||
              ASSETS.filter(function (x) { return x.reserve === r; })[0];
      var u = position.perReserve[r.toLowerCase()];
      if (!u || (u.supplied === 0n && u.variableDebt === 0n)) return "";
      return "<div class=\"row\"><span class=\"k\">" + a.sym + "</span><span class=\"v\">Supplied " +
        fmt(u.supplied, a.decimals) + " " + a.sym +
        (u.variableDebt > 0n ? " · Debt " + fmt(u.variableDebt, a.decimals) + " " + a.sym : "") +
        (u.supplied > 0n ? (u.usageAsCollateral ? " · collateral ✓" : " · not collateral") : "") +
        "</span></div>";
    }).join("");
    var hfWarn = isFinite(position.healthFactor) && position.healthFactor < 1.5
      ? " <span class=\"warn\">— close to liquidation, consider repaying or adding collateral</span>" : "";
    posEl.innerHTML =
      "<div class=\"quoteBox\" style=\"border-top:0;margin-top:0;padding-top:0\">" +
      "<div class=\"row\"><span class=\"k\">Collateral</span><span class=\"v\">" + fmtUsd(position.collateralUsd) + "</span></div>" +
      "<div class=\"row\"><span class=\"k\">Debt</span><span class=\"v\">" + fmtUsd(position.debtUsd) + "</span></div>" +
      "<div class=\"row\"><span class=\"k\">Available to borrow</span><span class=\"v\">" + fmtUsd(position.availableBorrowsUsd) + "</span></div>" +
      "<div class=\"row\"><span class=\"k\">Health factor</span><span class=\"v\">" + hfLabel(position.healthFactor) + hfWarn + "</span></div>" +
      lines + "</div>" +
      (position.debtUsd > 0
        ? "<p class=\"small\">If your health factor falls below 1.0, Aave can liquidate part of your collateral to repay your debt, with a penalty. Keep a comfortable buffer.</p>"
        : "");
  }

  // Health factor after an action, using current account data + asset LT.
  function previewHf(a, amount) {
    if (!position) return null;
    var m = marketOf(a);
    var usd = amountUsd(a, amount);
    if (!m || usd == null) return null;
    var coll = position.collateralUsd, debt = position.debtUsd;
    // Weighted liquidation-threshold numerator (USD * bps).
    var numerator = coll * position.liqThresholdBps;
    var u = userReserveOf(a);
    if (action === "borrow") debt += usd;
    else if (action === "repay") debt = Math.max(0, debt - usd);
    else if (action === "supply") {
      if (m.collateralEnabled && (!u || u.usageAsCollateral || u.supplied === 0n)) {
        numerator += usd * m.liqThreshold; coll += usd;
      }
    } else if (action === "withdraw") {
      if (u && u.usageAsCollateral) { numerator -= usd * m.liqThreshold; coll -= usd; }
    }
    if (debt <= 0) return Infinity;
    if (coll <= 0 || numerator <= 0) return 0;
    return (numerator / 10000) / debt;
  }

  function maxAmount(a) {
    var m = marketOf(a), u = userReserveOf(a);
    if (!m) return null;
    var bal = balances[a.sym];
    if (action === "supply") {
      if (bal == null) return null;
      if (a.native) {
        var reserve = 300000000000000n; // keep ~0.0003 ETH for network fees
        return bal > reserve ? bal - reserve : 0n;
      }
      return bal;
    }
    if (action === "repay") {
      if (!u || u.variableDebt === 0n) return 0n;
      var cap = bal != null && bal < u.variableDebt ? bal : u.variableDebt;
      return cap;
    }
    if (action === "withdraw") {
      if (!u || u.supplied === 0n) return 0n;
      var availLiq = m.totalSupplied > m.totalVariableDebt ? m.totalSupplied - m.totalVariableDebt : 0n;
      var capW = u.supplied < availLiq ? u.supplied : availLiq;
      if (position && position.debtUsd > 0 && u.usageAsCollateral) {
        // Keep health factor >= 1.5 after withdrawing.
        var numerator = position.collateralUsd * position.liqThresholdBps;
        var maxUsd = (numerator - 1.5 * position.debtUsd * 10000) / m.liqThreshold;
        if (maxUsd <= 0) return 0n;
        var byHf = parseUnits(String(maxUsd / m.priceUsd), a.decimals);
        if (byHf != null && byHf < capW) capW = byHf;
      }
      return capW * 999n / 1000n; // small buffer for rounding/interest drift
    }
    if (action === "borrow") {
      if (!position || position.collateralUsd <= 0) return 0n;
      var availLiqB = m.totalSupplied > m.totalVariableDebt ? m.totalSupplied - m.totalVariableDebt : 0n;
      // Conservative: at most 80% of Aave's available-borrows figure, and
      // never enough to push health factor below 1.5.
      var maxUsdB = position.availableBorrowsUsd * 0.8;
      var numeratorB = position.collateralUsd * position.liqThresholdBps;
      var hfCapUsd = numeratorB / 10000 / 1.5 - position.debtUsd;
      if (hfCapUsd < maxUsdB) maxUsdB = hfCapUsd;
      if (maxUsdB <= 0) return 0n;
      var byUsd = parseUnits(String(maxUsdB / m.priceUsd), a.decimals);
      if (byUsd == null) return 0n;
      return byUsd < availLiqB ? byUsd : availLiqB;
    }
    return null;
  }

  function approvalNeed(a, amount) {
    // Returns {token, spender, label} or null when no approval is needed.
    if (action === "supply" && !a.native)
      return { token: a.reserve, spender: POOL, label: a.sym };
    if (action === "repay" && !a.native)
      return { token: a.reserve, spender: POOL, label: a.sym };
    if (action === "withdraw" && a.native) {
      var m = marketOf(a);
      if (m && m.aToken) return { token: m.aToken, spender: GATEWAY, label: "aWETH (your supplied ETH receipt)" };
    }
    return null;
  }

  async function refreshAllowance(a, amount) {
    allowance = null;
    var need = approvalNeed(a, amount);
    var acct = account();
    if (!need || !acct) return;
    try {
      var res = await rpc("eth_call", [{
        to: need.token, data: "0xdd62ed3e" + addrWord(acct) + addrWord(need.spender)
      }, "latest"]);
      var w = words(res);
      allowance = w.length ? w[0] : null;
    } catch (e) { allowance = null; }
  }

  function renderAction() {
    var a = asset(assetSel.value);
    var m = marketOf(a);
    var u = userReserveOf(a);
    var bal = balances[a.sym];
    var balText = "Wallet: " + (bal == null ? "—" : fmt(bal, a.decimals) + " " + a.sym);
    if (u) balText += " · Supplied: " + fmt(u.supplied, a.decimals) + " · Debt: " + fmt(u.variableDebt, a.decimals);
    $("earnBal").textContent = account() ? balText : "Connect wallet to see balances";
    var apyLine = "";
    if (m) {
      apyLine = action === "supply" || action === "withdraw"
        ? "Supply APY " + pct(rayToApy(m.liquidityRate))
        : "Borrow APY (variable) " + pct(rayToApy(m.variableBorrowRate));
      if (action === "borrow" && a.native) apyLine += " · you receive WETH";
      if (action === "supply" && a.native) apyLine += " · ETH is wrapped to WETH by Aave's gateway";
      if (action === "withdraw" && a.native) apyLine += " · you receive ETH back";
    }
    $("earnRate").textContent = apyLine;
    updatePreviewAndButton();
  }

  function updatePreviewAndButton() {
    var a = asset(assetSel.value);
    var amount = parseUnits(amtInput.value, a.decimals);
    var box = $("earnPreview");
    if (busy) return;
    if (!account()) {
      box.style.display = "none";
      actionBtn.disabled = false; actionBtn.textContent = "Connect wallet";
      return;
    }
    if (!amount || amount <= 0n) {
      box.style.display = "none";
      actionBtn.disabled = true; actionBtn.textContent = "Enter an amount";
      return;
    }
    var usd = amountUsd(a, amount);
    var hf = previewHf(a, amount);
    var hfHtml = "";
    if (hf != null && (action === "borrow" || action === "withdraw" || (position && position.debtUsd > 0))) {
      hfHtml = "<div class=\"row\"><span class=\"k\">Health factor after</span><span class=\"v\">" +
        hfLabel(hf) +
        (isFinite(hf) && hf < 1.1 ? " <span class=\"warn\">— blocked: too close to liquidation (below 1.1)</span>"
          : isFinite(hf) && hf < 1.5 ? " <span class=\"warn\">— risky: below 1.5, liquidation gets closer if prices move</span>" : "") +
        "</span></div>";
    }
    box.innerHTML =
      "<div class=\"row\"><span class=\"k\">Amount</span><span class=\"v\">" + fmt(amount, a.decimals) + " " +
      (action === "borrow" && a.native ? "WETH" : a.sym) + (usd != null ? " ≈ " + fmtUsd(usd) : "") + "</span></div>" + hfHtml;
    box.style.display = "block";

    var max = maxAmount(a);
    if (max != null && amount > max && action !== "supply") {
      actionBtn.disabled = true;
      actionBtn.textContent = max === 0n
        ? (action === "borrow" ? "No borrowing power — supply collateral first"
          : action === "withdraw" ? "Nothing available to withdraw"
          : "Nothing to repay")
        : "Above safe max (" + fmt(max, a.decimals) + " " + a.sym + ")";
      return;
    }
    if (action === "supply") {
      var bal = balances[a.sym];
      if (bal != null && amount > bal) {
        actionBtn.disabled = true; actionBtn.textContent = "Insufficient " + a.sym + " balance";
        return;
      }
    }
    if (hf != null && isFinite(hf) && hf < 1.1 && (action === "borrow" || action === "withdraw")) {
      actionBtn.disabled = true;
      actionBtn.textContent = "Blocked — health factor would fall below 1.1";
      return;
    }
    var need = approvalNeed(a, amount);
    if (need && allowance !== null && allowance < amount) {
      actionBtn.disabled = false;
      actionBtn.textContent = "Approve exactly " + fmt(amount, a.decimals) + " " + need.label;
      return;
    }
    actionBtn.disabled = false;
    var verbs = { supply: "Supply", withdraw: "Withdraw", borrow: "Borrow", repay: "Repay" };
    actionBtn.textContent = verbs[action] + " " + fmt(amount, a.decimals) + " " +
      (action === "borrow" && a.native ? "WETH" : a.sym) + " on Aave";
  }

  var debounce = null;
  function scheduleRender() {
    clearTimeout(debounce);
    debounce = setTimeout(async function () {
      var a = asset(assetSel.value);
      var amount = parseUnits(amtInput.value, a.decimals);
      if (amount && amount > 0n) await refreshAllowance(a, amount);
      renderAction();
    }, 350);
  }

  async function loadAll() {
    var seq = ++loadSeq;
    try {
      await loadMarkets();
      if (seq !== loadSeq) return;
      renderMarkets();
      await loadPosition();
      if (seq !== loadSeq) return;
      renderPosition();
      scheduleRender();
    } catch (e) {
      marketEl.innerHTML = "<p class=\"small warn\">Couldn't load Aave market data from Base right now. Check your connection and reopen the Earn tab.</p>";
    }
  }

  // ---- transaction building ----
  function buildActionTx(a, amount, acct) {
    // Returns {to, value, data}
    if (action === "supply") {
      if (a.native) return { to: GATEWAY, value: amount,
        data: "0x474cf53d" + addrWord(POOL) + addrWord(acct) + word(0) }; // depositETH
      return { to: POOL, value: 0n,
        data: "0x617ba037" + addrWord(a.reserve) + word(amount) + addrWord(acct) + word(0) }; // supply
    }
    if (action === "withdraw") {
      if (a.native) return { to: GATEWAY, value: 0n,
        data: "0x80500d20" + addrWord(POOL) + word(amount) + addrWord(acct) }; // withdrawETH
      return { to: POOL, value: 0n,
        data: "0x69328dec" + addrWord(a.reserve) + word(amount) + addrWord(acct) }; // withdraw
    }
    if (action === "borrow") {
      // Variable rate mode = 2. ETH entry borrows WETH.
      return { to: POOL, value: 0n,
        data: "0xa415bcad" + addrWord(a.reserve) + word(amount) + word(2) + word(0) + addrWord(acct) };
    }
    // repay
    if (a.native) return { to: GATEWAY, value: amount,
      data: "0x02c5fcf8" + addrWord(POOL) + word(amount) + word(2) + addrWord(acct) }; // repayETH
    return { to: POOL, value: 0n,
      data: "0x573ade81" + addrWord(a.reserve) + word(amount) + word(2) + addrWord(acct) }; // repay
  }

  function friendlyError(e, what) {
    if (e && e.code === 4001) return "You declined the " + what + " in your wallet. Nothing was sent.";
    var msg = (e && e.message) ? e.message : String(e);
    if (/insufficient funds/i.test(msg)) return "Insufficient funds for this amount plus the network fee. Lower the amount and try again.";
    return "The " + what + " failed: " + msg;
  }

  async function doApprove(a, amount) {
    var w = wallet(), eth = w.provider(), acct = account();
    var need = approvalNeed(a, amount);
    await w.ensureBase(eth);
    var data = "0x095ea7b3" + addrWord(need.spender) + word(amount);
    await rpc("eth_call", [{ from: acct, to: need.token, data: data }, "latest"]);
    setStatus("Approve <strong>exactly " + fmt(amount, a.decimals) + " " + need.label +
      "</strong> in your wallet. This is not an unlimited approval — it covers only this amount.");
    var hash = await eth.request({
      method: "eth_sendTransaction",
      params: [{ from: acct, to: need.token, value: "0x0", data: data }]
    });
    setStatus("Approval sent — waiting for Base to confirm…<br><a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>");
    var receipt = await w.waitReceipt(eth, hash);
    if (receipt && receipt.status === "0x0") throw new Error("Approval transaction reverted on Base.");
    await refreshAllowance(a, amount);
    setStatus("Approved ✓ Now review the preview and tap the button again to continue.", "ok");
  }

  async function doAction(a, amount) {
    var w = wallet(), eth = w.provider(), acct = account();
    await w.ensureBase(eth);
    // Re-read market + position right before execution.
    setStatus("Refreshing Aave rates and your position before you sign…");
    await loadMarkets(); await loadPosition();
    renderMarkets(); renderPosition(); renderAction();
    var hf = previewHf(a, amount);
    if (hf != null && isFinite(hf) && hf < 1.1 && (action === "borrow" || action === "withdraw")) {
      throw new Error("Blocked: this would push your health factor to " + hf.toFixed(2) +
        ", below the 1.1 safety floor. Nothing was sent. Lower the amount.");
    }
    if (hf != null && isFinite(hf) && hf < 1.5 && (action === "borrow" || action === "withdraw")) {
      if (!window.confirm("Your health factor would fall to " + hf.toFixed(2) +
        ". Below 1.0, Aave can liquidate part of your collateral with a penalty. Continue anyway?")) {
        setStatus("Cancelled. Consider a smaller amount to keep a safer health factor.", "bad");
        return;
      }
    }
    var tx = buildActionTx(a, amount, acct);
    var suffix = w.dataSuffix || "";
    var valueHex = "0x" + tx.value.toString(16);
    // Simulate first; prefer suffixed calldata, fall back to plain only if
    // suffixed simulation fails while plain succeeds.
    var useSuffix = false;
    try {
      await rpc("eth_call", [{ from: acct, to: tx.to, value: valueHex, data: tx.data + suffix }, "latest"]);
      useSuffix = true;
    } catch (simErr) {
      try {
        await rpc("eth_call", [{ from: acct, to: tx.to, value: valueHex, data: tx.data }, "latest"]);
        useSuffix = false;
      } catch (simErr2) {
        throw new Error("Simulation failed, so nothing was sent. " +
          ((simErr2 && simErr2.message) ? simErr2.message : "") +
          " Common causes: amount above your balance/supply/debt, borrow cap or liquidity reached, or health factor too low. Refresh and try a smaller amount.");
      }
    }
    var verbs = { supply: "Supply", withdraw: "Withdraw", borrow: "Borrow", repay: "Repay" };
    setStatus("Confirm in your wallet: <strong>" + verbs[action] + " " + fmt(amount, a.decimals) + " " +
      (action === "borrow" && a.native ? "WETH" : a.sym) + "</strong> on Aave V3 (Base).");
    var hash = await eth.request({
      method: "eth_sendTransaction",
      params: [{ from: acct, to: tx.to, value: valueHex, data: tx.data + (useSuffix ? suffix : "") }]
    });
    setStatus("Transaction sent — waiting for Base to confirm…<br><a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>");
    var receipt = await w.waitReceipt(eth, hash);
    if (receipt && receipt.status === "0x0") {
      setStatus("The transaction reverted on Base — your funds were not moved (only the network fee). " +
        "<a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>", "bad");
      return;
    }
    setStatus(verbs[action] + " confirmed ☀️ " + fmt(amount, a.decimals) + " " +
      (action === "borrow" && a.native ? "WETH" : a.sym) + " on Aave V3." +
      "<br><a href=\"https://basescan.org/tx/" + hash + "\" target=\"_blank\" rel=\"noopener noreferrer\">View on Basescan ↗</a>", "ok");
    await loadAll();
  }

  actionBtn.addEventListener("click", async function () {
    if (busy) return;
    var a = asset(assetSel.value);
    var amount = parseUnits(amtInput.value, a.decimals);
    busy = true;
    try {
      if (!account()) {
        actionBtn.textContent = "Connecting…";
        await wallet().connect();
        await loadAll();
        return;
      }
      if (!amount || amount <= 0n) return;
      var need = approvalNeed(a, amount);
      if (need && allowance !== null && allowance < amount) {
        actionBtn.disabled = true; actionBtn.textContent = "Approving…";
        await doApprove(a, amount);
        return;
      }
      actionBtn.disabled = true; actionBtn.textContent = "Working…";
      await doAction(a, amount);
    } catch (e) {
      setStatus(friendlyError(e, action), "bad");
    } finally {
      busy = false;
      actionBtn.disabled = false;
      scheduleRender();
    }
  });

  document.querySelectorAll(".earnActionBtn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      action = btn.getAttribute("data-action");
      document.querySelectorAll(".earnActionBtn").forEach(function (b) {
        b.classList.toggle("active", b === btn);
      });
      clearStatus();
      scheduleRender();
    });
  });
  assetSel.addEventListener("change", function () { clearStatus(); scheduleRender(); });
  amtInput.addEventListener("input", scheduleRender);
  $("earnMax").addEventListener("click", function () {
    var a = asset(assetSel.value);
    if (!account()) { setStatus("Connect your wallet first so we can read your position.", "bad"); return; }
    var max = maxAmount(a);
    if (max == null || max <= 0n) {
      setStatus(action === "borrow"
        ? "No safe borrowing amount right now — supply collateral first, or your health factor is already low."
        : "Nothing available for this action right now.", "bad");
      return;
    }
    amtInput.value = formatUnits(max, a.decimals, a.decimals);
    if (action === "borrow") {
      setStatus("Max here is conservative on purpose: at most 80% of Aave's available-to-borrow figure, and never enough to push your health factor below 1.5.");
    } else if (action === "withdraw" && position && position.debtUsd > 0) {
      setStatus("Max here keeps your health factor at or above 1.5 after withdrawing.");
    }
    scheduleRender();
  });

  document.querySelectorAll(".tab").forEach(function (tab) {
    tab.addEventListener("click", function () {
      if (tab.getAttribute("data-panel") === "panel-earn") loadAll();
    });
  });
  var eth = wallet() && wallet().provider();
  if (eth && eth.on) {
    eth.on("accountsChanged", function () { allowance = null; loadAll(); });
  }
  renderPosition();
  loadAll();
})();
