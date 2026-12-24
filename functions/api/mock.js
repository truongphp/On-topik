// POST /api/mock
// Lưu kết quả thi thử TOPIK II / EPS-TOPIK (tự động chia sẻ cho nhóm tham khảo)

import { jsonResp, verifyUser } from "./auth_helper.js";

export async function onRequestPost(context) {
  const { request, env } = context;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "Dữ liệu không hợp lệ." }, 400);
  }

  try {
    const auth = await verifyUser(env, body?.username, body?.pin);
    if (!auth.ok) {
      return jsonResp({ ok: false, offline: !!auth.offline, error: auth.error }, auth.status || 401);
    }

    const examTrack = body?.examTrack === "EPS_TOPIK" ? "EPS_TOPIK" : "TOPIK_II";
    const totalQ = Math.max(1, Math.min(100, Math.round(Number(body?.totalQ) || 0)));
    const correctQ = Math.max(0, Math.min(totalQ, Math.round(Number(body?.correctQ) || 0)));
    const scorePct = Math.round((correctQ / totalQ) * 100);
    const durationSec = Math.max(0, Math.min(14400, Math.round(Number(body?.durationSec) || 0)));

    const rawAnswers = Array.isArray(body?.answers) ? body.answers.slice(0, 100) : [];
    const answers = rawAnswers.map((a) => ({
      q: String(a?.q || "").slice(0, 260),
      chosen: String(a?.chosen || "").slice(0, 160),
      answer: String(a?.answer || "").slice(0, 160),
      ok: Boolean(a?.ok),
      why: String(a?.why || "").slice(0, 260)
    }));

    const now = Date.now();
    const ins = await env.DB.prepare(
      `INSERT INTO mock_attempts
        (username_key, display_name, exam_track, total_q, correct_q, score_pct, duration_sec, answers_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      auth.user.usernameKey,
      auth.user.displayName,
      examTrack,
      totalQ,
      correctQ,
      scorePct,
      durationSec,
      JSON.stringify(answers),
      now
    ).run();

    return jsonResp({
      ok: true,
      id: Number(ins?.meta?.last_row_id || 0),
      examTrack,
      totalQ,
      correctQ,
      scorePct,
      durationSec,
      createdAt: now
    });
  } catch (err) {
    return jsonResp({ ok: false, error: "Không lưu được kết quả thi thử." }, 500);
  }
}
