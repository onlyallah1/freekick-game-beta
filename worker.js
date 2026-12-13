const BLOCKED_IPS = [];

function getCurrentPeriod() {
  const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
  return Math.floor(Date.now() / threeDaysMs);
}

export default {
  async fetch(request, env) {
    const clientIP = request.headers.get("CF-Connecting-IP") || "unknown";

    if (BLOCKED_IPS.includes(clientIP)) {
      return new Response("Access denied.", { status: 403 });
    }

    const url = new URL(request.url);
    const period = getCurrentPeriod();

    if (url.pathname === "/api/rank" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT player_name, MAX(score) as score FROM scores WHERE period_id = ? GROUP BY player_name ORDER BY score DESC LIMIT 20"
      ).bind(period).all();

      return Response.json({ period, leaderboard: results });
    }

    if (url.pathname === "/api/score" && request.method === "POST") {
      const body = await request.json();
      const name = String(body.player_name || "").trim().slice(0, 20);
      const score = Number(body.score);

    if (!(name && Number.isFinite(score) && score >= 0)) {
        return Response.json({ error: "Invalid input" }, { status: 400 });
      }

      await env.DB.prepare(
        "INSERT INTO scores (player_name, score, period_id, ip) VALUES (?, ?, ?, ?)"
      ).bind(name, Math.floor(score), period, clientIP).run();

      return Response.json({ ok: true });
    }

    return env.ASSETS.fetch(request);
  }
};
