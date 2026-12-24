// Cloudflare Pages Function: GET /api/group
// Trả bảng tiến độ cả nhóm (chỉ số học tập, KHÔNG bao giờ trả pin_hash hay dữ liệu nhạy cảm)

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

export async function onRequestGet(context) {
  const { env } = context;

  if (!env || !env.DB) {
    return jsonResp({
      ok: false,
      offline: true,
      members: [],
      error: "Chưa kết nối được máy chủ, đang lưu tạm trên máy."
    }, 200);
  }

  try {
    const res = await env.DB
      .prepare(`
        SELECT
          username_key,
          display_name,
          xp,
          streak,
          unlocked_tier,
          mastered_count,
          learning_count,
          unseen_count,
          total_cards,
          low_stock,
          last_pack,
          updated_at
        FROM progress
        ORDER BY xp DESC, streak DESC, updated_at DESC
        LIMIT 50
      `)
      .all();

    const rows = Array.isArray(res?.results) ? res.results : [];
    const members = rows.map((r) => ({
      usernameKey: r.username_key,
      displayName: r.display_name,
      xp: Number(r.xp || 0),
      streak: Number(r.streak || 0),
      unlockedTier: Number(r.unlocked_tier || 1),
      masteredCount: Number(r.mastered_count || 0),
      learningCount: Number(r.learning_count || 0),
      unseenCount: Number(r.unseen_count || 0),
      totalCards: Number(r.total_cards || 0),
      lowStock: Boolean(r.low_stock),
      lastPack: r.last_pack || "",
      updatedAt: Number(r.updated_at || 0)
    }));

    return jsonResp({ ok: true, members, fetchedAt: Date.now() });
  } catch (err) {
    return jsonResp({ ok: false, offline: true, members: [], error: "Lỗi đọc D1: " + (err?.message || "unknown") }, 500);
  }
}
