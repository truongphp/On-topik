// GET /api/social -> Thống kê ai đã dùng AI + feed bài viết AI & bài thi thử + bình luận + cảm xúc
// POST /api/social -> Gửi bình luận hoặc toggle thả cảm xúc (cần username + PIN)

import { jsonResp, verifyUser } from "./auth_helper.js";

const ALLOWED_EMOJIS = ["🔥", "👍", "👏", "😂"];
const ALLOWED_TARGETS = ["ai", "mock"];

function safeParse(str, fallback) {
  try {
    return JSON.parse(str || "");
  } catch {
    return fallback;
  }
}

export async function onRequestGet(context) {
  const { request, env } = context;

  if (!env || !env.DB) {
    return jsonResp({
      ok: false,
      offline: true,
      aiUsage: [],
      submissions: [],
      mocks: []
    }, 200);
  }

  const url = new URL(request.url);
  const viewerKey = String(url.searchParams.get("username") || "").trim().toLowerCase();

  try {
    const [usageRes, subsRes, mocksRes] = await Promise.all([
      env.DB.prepare(
        `SELECT username_key, display_name,
                COUNT(*) AS ai_count,
                MAX(created_at) AS last_used_at,
                ROUND(AVG(CASE WHEN ai_max_score > 0 THEN (ai_score * 100.0 / ai_max_score) ELSE 0 END)) AS avg_pct
         FROM ai_submissions
         GROUP BY username_key, display_name
         ORDER BY ai_count DESC, last_used_at DESC`
      ).all(),
      env.DB.prepare(
        `SELECT id, username_key, display_name, exam_type, prompt_title, user_text,
                char_count, ai_score, ai_max_score, ai_provider, ai_feedback_json, created_at
         FROM ai_submissions
         ORDER BY created_at DESC
         LIMIT 25`
      ).all(),
      env.DB.prepare(
        `SELECT id, username_key, display_name, exam_track, total_q, correct_q,
                score_pct, duration_sec, answers_json, created_at
         FROM mock_attempts
         ORDER BY created_at DESC
         LIMIT 25`
      ).all()
    ]);

    const subs = Array.isArray(subsRes?.results) ? subsRes.results : [];
    const mocks = Array.isArray(mocksRes?.results) ? mocksRes.results : [];
    const aiIds = subs.map((s) => Number(s.id));
    const mockIds = mocks.map((m) => Number(m.id));

    let comments = [];
    let reactions = [];
    if (aiIds.length || mockIds.length) {
      const [cRes, rRes] = await Promise.all([
        env.DB.prepare(
          `SELECT id, target_type, target_id, username_key, display_name, body, created_at
           FROM comments
           ORDER BY created_at ASC
           LIMIT 300`
        ).all(),
        env.DB.prepare(
          `SELECT target_type, target_id, username_key, emoji
           FROM reactions
           LIMIT 1000`
        ).all()
      ]);
      comments = Array.isArray(cRes?.results) ? cRes.results : [];
      reactions = Array.isArray(rRes?.results) ? rRes.results : [];
    }

    const commentMap = new Map();
    for (const c of comments) {
      const k = `${c.target_type}:${c.target_id}`;
      if (!commentMap.has(k)) commentMap.set(k, []);
      commentMap.get(k).push({
        id: Number(c.id),
        displayName: c.display_name,
        usernameKey: c.username_key,
        body: c.body,
        createdAt: Number(c.created_at || 0)
      });
    }

    const reactMap = new Map();
    for (const r of reactions) {
      const k = `${r.target_type}:${r.target_id}`;
      if (!reactMap.has(k)) reactMap.set(k, {});
      const bucket = reactMap.get(k);
      if (!bucket[r.emoji]) bucket[r.emoji] = { count: 0, mine: false };
      bucket[r.emoji].count += 1;
      if (viewerKey && r.username_key === viewerKey) bucket[r.emoji].mine = true;
    }

    return jsonResp({
      ok: true,
      aiUsage: (usageRes?.results || []).map((u) => ({
        usernameKey: u.username_key,
        displayName: u.display_name,
        aiCount: Number(u.ai_count || 0),
        lastUsedAt: Number(u.last_used_at || 0),
        avgPct: Number(u.avg_pct || 0)
      })),
      submissions: subs.map((s) => {
        const k = `ai:${s.id}`;
        return {
          id: Number(s.id),
          displayName: s.display_name,
          usernameKey: s.username_key,
          examType: s.exam_type,
          promptTitle: s.prompt_title,
          userText: s.user_text,
          charCount: Number(s.char_count || 0),
          aiScore: Number(s.ai_score || 0),
          aiMaxScore: Number(s.ai_max_score || 30),
          aiProvider: s.ai_provider || "",
          feedback: safeParse(s.ai_feedback_json, {}),
          createdAt: Number(s.created_at || 0),
          comments: commentMap.get(k) || [],
          reactions: reactMap.get(k) || {}
        };
      }),
      mocks: mocks.map((m) => {
        const k = `mock:${m.id}`;
        return {
          id: Number(m.id),
          displayName: m.display_name,
          usernameKey: m.username_key,
          examTrack: m.exam_track,
          totalQ: Number(m.total_q || 0),
          correctQ: Number(m.correct_q || 0),
          scorePct: Number(m.score_pct || 0),
          durationSec: Number(m.duration_sec || 0),
          answers: safeParse(m.answers_json, []),
          createdAt: Number(m.created_at || 0),
          comments: commentMap.get(k) || [],
          reactions: reactMap.get(k) || {}
        };
      })
    });
  } catch (err) {
    return jsonResp({ ok: false, offline: true, error: "Chưa tải được bảng hoạt động nhóm." }, 500);
  }
}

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

    const action = String(body?.action || "");
    const targetType = String(body?.targetType || "");
    const targetId = Math.round(Number(body?.targetId) || 0);

    if (!ALLOWED_TARGETS.includes(targetType) || targetId <= 0) {
      return jsonResp({ ok: false, error: "Bài viết mục tiêu không hợp lệ." }, 400);
    }

    if (action === "comment") {
      const text = String(body?.body || "").replace(/[\u0000-\u0008\u000B-\u001F]/g, "").trim();
      if (text.length < 1 || text.length > 300) {
        return jsonResp({ ok: false, error: "Bình luận phải từ 1 đến 300 ký tự." }, 400);
      }
      const now = Date.now();
      const ins = await env.DB.prepare(
        `INSERT INTO comments (target_type, target_id, username_key, display_name, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(targetType, targetId, auth.user.usernameKey, auth.user.displayName, text, now).run();

      return jsonResp({
        ok: true,
        comment: {
          id: Number(ins?.meta?.last_row_id || 0),
          displayName: auth.user.displayName,
          usernameKey: auth.user.usernameKey,
          body: text,
          createdAt: now
        }
      });
    }

    if (action === "react") {
      const emoji = String(body?.emoji || "");
      if (!ALLOWED_EMOJIS.includes(emoji)) {
        return jsonResp({ ok: false, error: "Cảm xúc không hợp lệ." }, 400);
      }
      const existing = await env.DB.prepare(
        `SELECT 1 AS ok FROM reactions
         WHERE target_type = ? AND target_id = ? AND username_key = ? AND emoji = ?`
      ).bind(targetType, targetId, auth.user.usernameKey, emoji).first();

      if (existing) {
        await env.DB.prepare(
          `DELETE FROM reactions
           WHERE target_type = ? AND target_id = ? AND username_key = ? AND emoji = ?`
        ).bind(targetType, targetId, auth.user.usernameKey, emoji).run();
        return jsonResp({ ok: true, toggled: false, emoji });
      }

      await env.DB.prepare(
        `INSERT INTO reactions (target_type, target_id, username_key, emoji, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(targetType, targetId, auth.user.usernameKey, emoji, Date.now()).run();
      return jsonResp({ ok: true, toggled: true, emoji });
    }

    return jsonResp({ ok: false, error: "Hành động không hợp lệ." }, 400);
  } catch (err) {
    return jsonResp({ ok: false, error: "Không thực hiện được lúc này." }, 500);
  }
}
