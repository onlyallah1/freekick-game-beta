// هر آی‌پی را خواستی مسدود کنی، داخل کوتیشن اینجا بذار (مثلاً ["1.2.3.4"])
const BLOCKED_IPS = ["85.90.216.26"];

// تنظیمات ضدتقلب
const MAX_GOALS_PER_MATCH = 50;          // حداکثر گل مجاز در یک دست
const MAX_SCORE_PER_MATCH = 15000;       // حداکثر امتیاز مجاز در یک دست
const MAX_SCORE_PER_GOAL = 450;          // حداکثر امتیاز به ازای هر گل
const MIN_SECONDS_BETWEEN_SUBMITS = 10;  // حداقل فاصله زمانی بین دو ثبت امتیاز
const MIN_SECONDS_PER_GOAL = 1.8;        // حداقل زمان منطقی (ثانیه) برای زدن هر گل

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
let tableReady = false;

function getCurrentPeriod() {
  return Math.floor(Date.now() / THREE_DAYS_MS);
}

function getNextResetMs(period) {
  return (period + 1) * THREE_DAYS_MS;
}

async function ensureTable(db) {
  if (tableReady) return;

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS rankings (
      period_id INTEGER NOT NULL,
      player_id TEXT NOT NULL,
      player_name TEXT NOT NULL,
      total_score INTEGER NOT NULL DEFAULT 0,
      total_goals INTEGER NOT NULL DEFAULT 0,
      is_cheater INTEGER NOT NULL DEFAULT 0,
      cheat_reason TEXT,
      ip TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (period_id, player_id)
    )
  `).run();

  // اضافه کردن ستون‌های تقلب به جدول قدیمی در صورت نیاز
  try { await db.prepare(`ALTER TABLE rankings ADD COLUMN is_cheater INTEGER NOT NULL DEFAULT 0`).run(); } catch (e) {}
  try { await db.prepare(`ALTER TABLE rankings ADD COLUMN cheat_reason TEXT`).run(); } catch (e) {}

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS match_starts (
      player_id TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS cheat_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      period_id INTEGER NOT NULL,
      player_id TEXT,
      player_name TEXT,
      attempted_score INTEGER,
      attempted_goals INTEGER,
      reason TEXT NOT NULL,
      ip TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  tableReady = true;
}

// ثبت متقلب هم در تاریخچه (cheat_logs) و هم در جدول اصلی (rankings)
async function recordCheater(db, { period, playerId, playerName, matchScore, matchGoals, reason, clientIP }) {
  try {
    await db.prepare(
      `INSERT INTO cheat_logs (period_id, player_id, player_name, attempted_score, attempted_goals, reason, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      period,
      playerId || "unknown",
      playerName || "unknown",
      Number.isFinite(matchScore) ? matchScore : -1,
      Number.isFinite(matchGoals) ? matchGoals : -1,
      reason,
      clientIP
    ).run();

    if (playerId) {
      const safeName = playerName || "Cheater";
      await db.prepare(
        `INSERT INTO rankings (period_id, player_id, player_name, total_score, total_goals, is_cheater, cheat_reason, ip)
         VALUES (?, ?, ?, 0, 0, 1, ?, ?)
         ON CONFLICT(period_id, player_id) DO UPDATE SET
           is_cheater = 1,
           cheat_reason = excluded.cheat_reason,
           ip = excluded.ip,
           updated_at = CURRENT_TIMESTAMP`
      ).bind(period, playerId, safeName, reason, clientIP).run();
    }
  } catch (e) {}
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

    // دریافت جدول رنکینگ (فقط بازیکن‌های سالم نمایش داده می‌شوند)
    if (url.pathname === "/api/rank" && request.method === "GET") {
      await ensureTable(env.DB);
      const { results } = await env.DB.prepare(
        `SELECT player_id, player_name, total_score, total_goals
         FROM rankings
         WHERE period_id = ? AND is_cheater = 0 AND (total_score > 0 OR total_goals > 0)
         ORDER BY total_score DESC, total_goals DESC
         LIMIT 30`
      ).bind(period).all();

      return Response.json({
        period,
        next_reset_ms: nextResetMs,
        leaderboard: results
      });
    }

    // ثبت و رزرو نام بازیکن
    if (url.pathname === "/api/claim" && request.method === "POST") {
      await ensureTable(env.DB);
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.player_id ?? "").trim().slice(0, 64);
      const playerName = String(body.player_name ?? "").trim();

      if (!playerId || !NAME_REGEX.test(playerName)) {
        return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
      }

      const existing = await env.DB.prepare(
        `SELECT player_id FROM rankings
         WHERE LOWER(player_name) = LOWER(?) AND player_id != ?
         LIMIT 1`
      ).bind(playerName, playerId).first();

      if (existing) {
        return Response.json({ ok: false, reason: "taken" }, { status: 409 });
      }

      await env.DB.prepare(
        `INSERT INTO rankings (period_id, player_id, player_name, total_score, total_goals, ip)
         VALUES (?, ?, ?, 0, 0, ?)
         ON CONFLICT(period_id, player_id) DO UPDATE SET
           player_name = excluded.player_name,
           ip = excluded.ip,
           updated_at = CURRENT_TIMESTAMP`
      ).bind(period, playerId, playerName, clientIP).run();

      return Response.json({ ok: true, period });
    }

    // ثبت لحظه شروع مسابقه
    if (url.pathname === "/api/start" && request.method === "POST") {
      await ensureTable(env.DB);
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.player_id ?? "").trim().slice(0, 64);

      if (!playerId) {
        return Response.json({ ok: false }, { status: 400 });
      }

      await env.DB.prepare(
        `INSERT INTO match_starts (player_id, started_at)
         VALUES (?, ?)
         ON CONFLICT(player_id) DO UPDATE SET started_at = excluded.started_at`
      ).bind(playerId, Date.now()).run();

      return Response.json({ ok: true });
    }

    // ثبت امتیاز پایان مسابقه + ثبت نام متقلب در دیتابیس
    if (url.pathname === "/api/score" && request.method === "POST") {
      await ensureTable(env.DB);
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.player_id ?? "").trim().slice(0, 64);
      const playerName = String(body.player_name ?? "").trim();
      const matchScore = Math.floor(Number(body.match_score ?? 0));
      const matchGoals = Math.floor(Number(body.match_goals ?? 0));

      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) {
        await recordCheater(env.DB, {
          period,
          playerId,
          playerName,
          matchScore,
          matchGoals,
          reason: `forbidden_origin (${origin})`,
          clientIP
        });
        return Response.json({ error: "Forbidden origin" }, { status: 403 });
      }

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
        await recordCheater(env.DB, {
          period,
          playerId,
          playerName,
          matchScore,
          matchGoals,
          reason: "invalid_score_or_goals",
          clientIP
        });
        return Response.json({ error: "Invalid or suspicious score" }, { status: 403 });
      }

      if (matchGoals > 0 || matchScore > 0) {
        const startRow = await env.DB.prepare(
          `SELECT started_at FROM match_starts WHERE player_id = ?`
        ).bind(playerId).first();

        if (!startRow) {
          await recordCheater(env.DB, {
            period,
            playerId,
            playerName,
            matchScore,
            matchGoals,
            reason: "match_not_started",
            clientIP
          });
          return Response.json({ error: "Match not started" }, { status: 403 });
        }

        const elapsedSec = Math.round((Date.now() - startRow.started_at) / 1000);
        const minRequiredSec = Math.round(Math.max(8, matchGoals * MIN_SECONDS_PER_GOAL));

        if (elapsedSec < minRequiredSec) {
          await recordCheater(env.DB, {
            period,
            playerId,
            playerName,
            matchScore,
            matchGoals,
            reason: `too_fast (${elapsedSec}s for ${matchGoals} goals, min ${minRequiredSec}s)`,
            clientIP
          });
          return Response.json({ error: "Impossible match duration" }, { status: 403 });
        }

        await env.DB.prepare(`DELETE FROM match_starts WHERE player_id = ?`)
          .bind(playerId).run();
      }

      const prev = await env.DB.prepare(
        `SELECT (strftime('%s', 'now') - strftime('%s', updated_at)) AS diff_sec, total_score
         FROM rankings
         WHERE period_id = ? AND player_id = ?`
      ).bind(period, playerId).first();

      if (prev && prev.total_score > 0 && prev.diff_sec < MIN_SECONDS_BETWEEN_SUBMITS) {
        return Response.json({ error: "Too fast" }, { status: 429 });
      }

      await env.DB.prepare(
        `INSERT INTO rankings (period_id, player_id, player_name, total_score, total_goals, ip)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(period_id, player_id) DO UPDATE SET
           player_name = excluded.player_name,
           total_score = rankings.total_score + excluded.total_score,
           total_goals = rankings.total_goals + excluded.total_goals,
           ip = excluded.ip,
           updated_at = CURRENT_TIMESTAMP`
      ).bind(period, playerId, playerName, matchScore, matchGoals, clientIP).run();

      const row = await env.DB.prepare(
        `SELECT total_score, total_goals FROM rankings WHERE period_id = ? AND player_id = ?`
      ).bind(period, playerId).first();

      return Response.json({
        ok: true,
        period,
        total_score: row ? row.total_score : matchScore,
        total_goals: row ? row.total_goals : matchGoals
      });
    }

    return env.ASSETS.fetch(request);
  }
};
