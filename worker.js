// هر آی‌پی را خواستی مسدود کنی، داخل کوتیشن اینجا بذار (مثلاً ["1.2.3.4"])
const BLOCKED_IPS = ["85.90.216.26"];

// امتیازهای مجاز برای هر تک‌گل (عادی: ۱۰۰/۲۰۰/۳۰۰ | هدف طلایی: ۲۵۰/۳۵۰/۴۵۰)
const ALLOWED_GOAL_SCORES = [100, 200, 250, 300, 350, 450];

// سقف ضداسپم ربات (عددهایی که هیچ انسانی نمی‌تواند به آن برسد)
const MAX_GOALS_PER_6_SEC = 5;    // بیش از ۵ گل در ۶ ثانیه = قطعا ربات
const MAX_GOALS_PER_60_SEC = 30;  // بیش از ۳۰ گل در ۱ دقیقه = قطعا ربات
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const EXTRA_HOURS = 5; // تعداد ساعتی که می‌خوای به تایمر الان اضافه بشه
const EXTRA_MS = EXTRA_HOURS * 60 * 60 * 1000;
let tableReady = false;

function getCurrentPeriod() {
  return Math.floor((Date.now() - EXTRA_MS) / THREE_DAYS_MS);
}

function getNextResetMs(period) {
  return (period + 1) * THREE_DAYS_MS + EXTRA_MS;
}
function getNextResetMs(period) {
  return (period + 1) * THREE_DAYS_MS + EXTRA_MS;
}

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
      "is_cheater INTEGER NOT NULL DEFAULT 0, " +
      "cheat_reason TEXT, " +
      "ip TEXT, " +
      "updated_at TEXT DEFAULT CURRENT_TIMESTAMP, " +
      "PRIMARY KEY (period_id, player_id)" +
    ")"
  ).run();

  try {
    await db.prepare("ALTER TABLE rankings ADD COLUMN is_cheater INTEGER NOT NULL DEFAULT 0").run();
  } catch (e) {}
  try {
    await db.prepare("ALTER TABLE rankings ADD COLUMN cheat_reason TEXT").run();
  } catch (e) {}

  await db.prepare(
    "CREATE TABLE IF NOT EXISTS goal_events (" +
      "goal_id TEXT PRIMARY KEY, " +
      "player_id TEXT NOT NULL, " +
      "created_ms INTEGER NOT NULL" +
    ")"
  ).run();

  await db.prepare(
    "CREATE TABLE IF NOT EXISTS cheat_logs (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "period_id INTEGER NOT NULL, " +
      "player_id TEXT, " +
      "player_name TEXT, " +
      "attempted_score INTEGER, " +
      "attempted_goals INTEGER, " +
      "reason TEXT NOT NULL, " +
      "ip TEXT, " +
      "created_at TEXT DEFAULT CURRENT_TIMESTAMP" +
    ")"
  ).run();

  tableReady = true;
}

// ثبت تقلب در cheat_logs و (در صورت قطعی بودن) علامت‌گذاری در جدول rankings
async function recordCheater(db, info) {
  try {
    await db.prepare(
      "INSERT INTO cheat_logs (period_id, player_id, player_name, attempted_score, attempted_goals, reason, ip) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      info.period,
      info.playerId || "unknown",
      info.playerName || "unknown",
      Number.isFinite(info.matchScore) ? info.matchScore : -1,
      Number.isFinite(info.matchGoals) ? info.matchGoals : -1,
      info.reason,
      info.clientIP
    ).run();

    if (info.flagInRankings && info.playerId) {
      const safeName = info.playerName || "Cheater";
      await db.prepare(
        "INSERT INTO rankings (period_id, player_id, player_name, total_score, total_goals, is_cheater, cheat_reason, ip) " +
        "VALUES (?, ?, ?, 0, 0, 1, ?, ?) " +
        "ON CONFLICT(period_id, player_id) DO UPDATE SET " +
          "is_cheater = 1, " +
          "cheat_reason = excluded.cheat_reason, " +
          "ip = excluded.ip, " +
          "updated_at = CURRENT_TIMESTAMP"
      ).bind(info.period, info.playerId, safeName, info.reason, info.clientIP).run();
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

    // دریافت جدول رنکینگ (فقط بازیکن‌های سالم، بدون افشای player_id)
    if (url.pathname === "/api/rank" && request.method === "GET") {
      await ensureTable(env.DB);
      const { results } = await env.DB.prepare(
        "SELECT player_name, total_score, total_goals " +
        "FROM rankings " +
        "WHERE period_id = ? AND is_cheater = 0 AND (total_score > 0 OR total_goals > 0) " +
        "ORDER BY total_score DESC, total_goals DESC " +
        "LIMIT 30"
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

    // ثبت لحظه‌ای هر گل در دیتابیس
    if (url.pathname === "/api/goal" && request.method === "POST") {
      await ensureTable(env.DB);
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.player_id ?? "").trim().slice(0, 64);
      const playerName = String(body.player_name ?? "").trim();
      const goalScore = Math.floor(Number(body.goal_score ?? 0));
      const rawGoalId = String(body.goal_id ?? "").trim().slice(0, 64);
      const goalId = rawGoalId || (playerId + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10));

      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) {
        await recordCheater(env.DB, {
          period,
          playerId,
          playerName,
          matchScore: goalScore,
          matchGoals: 1,
          reason: "forbidden_origin (" + origin + ")",
          clientIP,
          flagInRankings: true
        });
        return Response.json({ error: "Forbidden origin" }, { status: 403 });
      }

      const validInput =
        playerId.length > 0 &&
        NAME_REGEX.test(playerName) &&
        ALLOWED_GOAL_SCORES.includes(goalScore);

      if (!validInput) {
        await recordCheater(env.DB, {
          period,
          playerId,
          playerName,
          matchScore: goalScore,
          matchGoals: 1,
          reason: "invalid_goal_score (" + goalScore + ")",
          clientIP,
          flagInRankings: true
        });
        return Response.json({ error: "Invalid goal score" }, { status: 403 });
      }

      // جلوگیری از دو بار ثبت شدن یک گل در صورت قطع و وصل اینترنت
      if (rawGoalId) {
        const dup = await env.DB.prepare(
          "SELECT goal_id FROM goal_events WHERE goal_id = ?"
        ).bind(rawGoalId).first();
        if (dup) {
          const cur = await env.DB.prepare(
            "SELECT total_score, total_goals FROM rankings WHERE period_id = ? AND player_id = ?"
          ).bind(period, playerId).first();
          return Response.json({
            ok: true,
            duplicate: true,
            period,
            total_score: cur ? cur.total_score : 0,
            total_goals: cur ? cur.total_goals : 0
          });
        }
      }

      // بررسی اسپم رباتی (پنجره ۶ ثانیه و ۶۰ ثانیه - بدون خطا برای بازیکن عادی)
      const nowMs = Date.now();
      const recent = await env.DB.prepare(
        "SELECT " +
          "SUM(CASE WHEN created_ms >= ? THEN 1 ELSE 0 END) AS c6, " +
          "COUNT(*) AS c60 " +
        "FROM goal_events " +
        "WHERE player_id = ? AND created_ms >= ?"
      ).bind(nowMs - 6000, playerId, nowMs - 60000).first();

      const c6 = Number((recent && recent.c6) || 0);
      const c60 = Number((recent && recent.c60) || 0);

      if (c6 >= MAX_GOALS_PER_6_SEC || c60 >= MAX_GOALS_PER_60_SEC) {
        await recordCheater(env.DB, {
          period,
          playerId,
          playerName,
          matchScore: goalScore,
          matchGoals: 1,
          reason: "goal_spam_bot (6s:" + c6 + ", 60s:" + c60 + ")",
          clientIP,
          flagInRankings: true
        });
        return Response.json({ error: "Suspicious goal rate" }, { status: 403 });
      }

      // ثبت رویداد گل و پاکسازی خودکار رکوردهای قدیمی‌تر از ۲ دقیقه
      await env.DB.prepare(
        "INSERT OR IGNORE INTO goal_events (goal_id, player_id, created_ms) VALUES (?, ?, ?)"
      ).bind(goalId, playerId, nowMs).run();

      if (Math.random() < 0.15) {
        await env.DB.prepare(
          "DELETE FROM goal_events WHERE created_ms < ?"
        ).bind(nowMs - 120000).run();
      }

      // اضافه کردن آنی ۱ گل و امتیاز به جدول رنکینگ
      await env.DB.prepare(
        "INSERT INTO rankings (period_id, player_id, player_name, total_score, total_goals, ip) " +
        "VALUES (?, ?, ?, ?, 1, ?) " +
        "ON CONFLICT(period_id, player_id) DO UPDATE SET " +
          "player_name = excluded.player_name, " +
          "total_score = rankings.total_score + excluded.total_score, " +
          "total_goals = rankings.total_goals + 1, " +
          "ip = excluded.ip, " +
          "updated_at = CURRENT_TIMESTAMP"
      ).bind(period, playerId, playerName, goalScore, clientIP).run();

      const row = await env.DB.prepare(
        "SELECT total_score, total_goals FROM rankings WHERE period_id = ? AND player_id = ?"
      ).bind(period, playerId).first();

      return Response.json({
        ok: true,
        period,
        total_score: row ? row.total_score : goalScore,
        total_goals: row ? row.total_goals : 1
      });
    }

    // سازگاری با تب‌های قدیمی تا ارور ندهند
    if (url.pathname === "/api/start" && request.method === "POST") {
      return Response.json({ ok: true });
    }

    // بستن مسیر قدیمی /api/score تا متقلب نتواند از آن امتیاز بفرستد
    if (url.pathname === "/api/score" && request.method === "POST") {
      await ensureTable(env.DB);
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.player_id ?? "").trim().slice(0, 64);
      const playerName = String(body.player_name ?? "").trim();
      const matchScore = Math.floor(Number(body.match_score ?? 0));
      const matchGoals = Math.floor(Number(body.match_goals ?? 0));

      const isCrazy =
        !Number.isFinite(matchScore) ||
        !Number.isFinite(matchGoals) ||
        matchScore < 0 ||
        matchGoals < 0 ||
        matchGoals > 50 ||
        matchScore > 15000 ||
        matchScore > (matchGoals * 450) + 50;

      await recordCheater(env.DB, {
        period,
        playerId,
        playerName,
        matchScore,
        matchGoals,
        reason: isCrazy ? "legacy_score_cheat" : "legacy_score_endpoint",
        clientIP,
        flagInRankings: isCrazy
      });

      return Response.json({ error: "Please refresh the game" }, { status: 410 });
    }

    // جلوگیری از کش شدن نسخه قدیمی بازی در مرورگرها
    const assetRes = await env.ASSETS.fetch(request);
    if (url.pathname === "/" || url.pathname.endsWith(".html")) {
      const freshRes = new Response(assetRes.body, assetRes);
      freshRes.headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return freshRes;
    }
    return assetRes;
  }
};
