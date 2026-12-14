const BLOCKED_IPS = ["85.90.216.26"];

const MAX_GOALS_PER_MATCH = 50;
const MAX_SCORE_PER_MATCH = 15000;
const MAX_SCORE_PER_GOAL = 450;
const MIN_SECONDS_BETWEEN_SUBMITS = 10;

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const EXTRA_HOURS = 9; // عدد مثبت برای اضافه کردن ساعت، عدد منفی (مثلاً -3) برای کم کردن
const EXTRA_MS = EXTRA_HOURS * 60 * 60 * 1000;
let tableReady = false;

function getCurrentPeriod() {
  return Math.floor((Date.now() - EXTRA_MS) / THREE_DAYS_MS);
}

function getNextResetMs(period) {
  return (period + 1) * THREE_DAYS_MS + EXTRA_MS;
}

async function ensureTable(db) {
  if (tableReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS rankings (" +
      "period_id INTEGER NOT NULL, " +
      "player_id TEXT NOT NULL, " +
      "player_name TEXT NOT NULL, " +
      "total_score INTEGER NOT NULL DEFAULT 0, " +
      "total_goals INTEGER NOT NULL DEFAULT 0, " +
      "ip TEXT, " +
      "updated_at TEXT DEFAULT CURRENT_TIMESTAMP, " +
      "PRIMARY KEY (period_id, player_id)" +
    ")"
  ).run();
  tableReady = true;
}

const NAME_REGEX = /^[A-Za-z]{2,16}$/;

export default {
  async fetch(request, env) {
    const clientIP = request.headers.get("CF-Connecting-IP") ?? "unknown";

    if (BLOCKED_IPS.includes(clientIP)) {
      return new Response("دسترسی شما به این بازی مسدود شده است.", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    const url = new URL(request.url);
    const period = getCurrentPeriod();
    const nextResetMs = getNextResetMs(period);

    if (url.pathname === "/api/rank" && request.method === "GET") {
      await ensureTable(env.DB);
      const { results } = await env.DB.prepare(
        "SELECT player_id, player_name, total_score, total_goals " +
        "FROM rankings " +
        "WHERE period_id = ? AND (total_score > 0 OR total_goals > 0) " +
        "ORDER BY total_score DESC, total_goals DESC " +
        "LIMIT 30"
      ).bind(period).all();

      return Response.json({
        period,
        next_reset_ms: nextResetMs,
        leaderboard: results
      });
    }

    if (url.pathname === "/api/claim" && request.method === "POST") {
      await ensureTable(env.DB);
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.player_id ?? "").trim().slice(0, 64);
      const playerName = String(body.player_name ?? "").trim();

      if (!playerId) {
        return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
      }
      if (!NAME_REGEX.test(playerName)) {
        return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
      }

      const existing = await env.DB.prepare(
        "SELECT player_id FROM rankings " +
        "WHERE LOWER(player_name) = LOWER(?) AND player_id != ? " +
        "LIMIT 1"
      ).bind(playerName, playerId).first();

      if (existing) {
        return Response.json({ ok: false, reason: "taken" }, { status: 409 });
      }

      await env.DB.prepare(
        "INSERT INTO rankings (period_id, player_id, player_name, total_score, total_goals, ip) " +
        "VALUES (?, ?, ?, 0, 0, ?) " +
        "ON CONFLICT(period_id, player_id) DO UPDATE SET " +
          "player_name = excluded.player_name, " +
          "ip = excluded.ip, " +
          "updated_at = CURRENT_TIMESTAMP"
      ).bind(period, playerId, playerName, clientIP).run();

      return Response.json({ ok: true, period });
    }

    if (url.pathname === "/api/score" && request.method === "POST") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) {
        return Response.json({ error: "Forbidden origin" }, { status: 403 });
      }

      await ensureTable(env.DB);
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.player_id ?? "").trim().slice(0, 64);
      const playerName = String(body.player_name ?? "").trim();
      const matchScore = Math.floor(Number(body.match_score ?? 0));
      const matchGoals = Math.floor(Number(body.match_goals ?? 0));
const validInput =
        playerId.length > 0 &&
        NAME_REGEX.test(playerName) &&
        Number.isFinite(matchScore) &&
        Number.isFinite(matchGoals) &&
        matchScore >= 0 &&
        matchGoals >= 0 &&
        matchGoals <= MAX_GOALS_PER_MATCH &&
        matchScore <= MAX_SCORE_PER_MATCH &&
        matchScore <= (matchGoals * MAX_SCORE_PER_GOAL) + 50;

      if (!validInput) {
        return Response.json({ error: "Invalid or suspicious score" }, { status: 403 });
      }

      const prev = await env.DB.prepare(
        "SELECT (strftime('%s', 'now') - strftime('%s', updated_at)) AS diff_sec, total_score " +
        "FROM rankings " +
        "WHERE period_id = ? AND player_id = ?"
      ).bind(period, playerId).first();

      if (prev && prev.total_score > 0 && prev.diff_sec < MIN_SECONDS_BETWEEN_SUBMITS) {
        return Response.json({ error: "Too fast" }, { status: 429 });
      }

      await env.DB.prepare(
        "INSERT INTO rankings (period_id, player_id, player_name, total_score, total_goals, ip) " +
        "VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(period_id, player_id) DO UPDATE SET " +
          "player_name = excluded.player_name, " +
          "total_score = rankings.total_score + excluded.total_score, " +
          "total_goals = rankings.total_goals + excluded.total_goals, " +
          "ip = excluded.ip, " +
          "updated_at = CURRENT_TIMESTAMP"
      ).bind(period, playerId, playerName, matchScore, matchGoals, clientIP).run();

      const row = await env.DB.prepare(
        "SELECT total_score, total_goals FROM rankings WHERE period_id = ? AND player_id = ?"
      ).bind(period, playerId).first();

      return Response.json({
        ok: true,
        period,
        total_score: row ? row.total_score : matchScore,
        total_goals: row ? row.total_goals : matchGoals
      });
    }

   const res = await env.ASSETS.fetch(request);
const newRes = new Response(res.body, res);
newRes.headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
return newRes;
  }
};
