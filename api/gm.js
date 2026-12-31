// GET  /api/gm  -> { configured, feed, leaderboard, stats }
// POST /api/gm  -> { hash, address } verifies onchain, then records.
//                  { configured, recorded, duplicate, record }

import { storageConfigured, verifyGmTx, recordGm, listGms, buildLeaderboard, enrichLeaderboard } from "../lib/gm.js";

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

export default async function handler(req, res) {
  try {
    if (req.method === "GET") {
      if (!storageConfigured()) {
        return send(res, 200, { configured: false, feed: [], leaderboard: [], stats: { totalGms: 0, uniqueWallets: 0 } });
      }
      const records = await listGms(1000);
      const fullBoard = buildLeaderboard(records);
      const leaderboard = await enrichLeaderboard(fullBoard.slice(0, 20));
      return send(res, 200, {
        configured: true,
        feed: records.slice(0, 20),
        leaderboard,
        stats: { totalGms: records.length, uniqueWallets: fullBoard.length },
      });
    }

    if (req.method === "POST") {
      let body = req.body;
      if (typeof body === "string") {
        try { body = JSON.parse(body); } catch { body = {}; }
      }
      body = body || {};
      const verified = await verifyGmTx(body.hash, body.address);
      if (!verified.ok) return send(res, verified.status, { error: verified.error });
      if (!storageConfigured()) {
        return send(res, 200, { configured: false, recorded: false, duplicate: false, record: verified.record });
      }
      const result = await recordGm(verified.record);
      return send(res, 200, { configured: true, ...result, record: verified.record });
    }

    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { error: "Method not allowed." });
  } catch (e) {
    return send(res, 500, { error: "Server error: " + String((e && e.message) || e) });
  }
}
