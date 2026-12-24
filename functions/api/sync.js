// Cloudflare Pages Function: POST /api/sync
// Đồng bộ tiến trình cá nhân lên D1 (có xác thực PIN + so sánh updatedAt tránh ghi đè ngược)

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

async function hashPin(usernameKey, pin) {
  const input = new TextEncoder().encode(`topik_hell_v3:${usernameKey}:${pin}`);
  const buf = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env || !env.DB) {
    return jsonResp({ ok: false, offline: true, error: "Chưa kết nối được máy chủ." }, 200);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "Payload JSON không hợp lệ." }, 400);
  }

  const rawName = String(body?.username || "").trim();
  const pin = String(body?.pin || "").trim();
  if (rawName.length < 2 || !/^\d{4}$/.test(pin)) {
    return jsonResp({ ok: false, error: "Thiếu username hoặc PIN hợp lệ." }, 400);
  }

  const usernameKey = rawName.toLowerCase();
  const pinHash = await hashPin(usernameKey, pin);

  try {
    const user = await env.DB
      .prepare("SELECT username_key, display_name, pin_hash FROM users WHERE username_key = ?")
      .bind(usernameKey)
      .first();

    if (!user || user.pin_hash !== pinHash) {
      return jsonResp({ ok: false, error: "Xác thực tài khoản thất bại." }, 401);
    }

    const existing = await env.DB
      .prepare("SELECT xp, streak, state_json, updated_at FROM progress WHERE username_key = ?")
      .bind(usernameKey)
      .first();

    const incomingState = body?.state && typeof body.state === "object" ? body.state : null;
    const summary = body?.summary && typeof body.summary === "object" ? body.summary : {};
    const incomingUpdatedAt = Number(body?.updatedAt || Date.now());

    // Nếu server có bản mới hơn hẳn -> trả về bản server để client không đè mất tiến trình máy khác
    if (existing && Number(existing.updated_at || 0) > incomingUpdatedAt && existing.state_json && existing.state_json !== "{}") {
      let remoteState = null;
      try { remoteState = JSON.parse(existing.state_json); } catch {}
      return jsonResp({
        ok: true,
        action: "pull",
        remoteState,
        updatedAt: Number(existing.updated_at || 0)
      });
    }

    if (!incomingState) {
      return jsonResp({ ok: false, error: "Thiếu state để đồng bộ." }, 400);
    }

    // Không bao giờ làm tụt XP/streak nếu lỡ đồng bộ từ máy cũ
    const safeXp = Math.max(Number(incomingState.xp || 0), Number(existing?.xp || 0));
    const safeStreak = Math.max(Number(incomingState.streak || 0), Number(existing?.streak || 0));
    const mergedState = { ...incomingState, xp: safeXp, streak: safeStreak };
    const stateStr = JSON.stringify(mergedState);

    if (stateStr.length > 900_000) {
      return jsonResp({ ok: false, error: "Dữ liệu tiến trình vượt ngưỡng an toàn (900KB)." }, 413);
    }

    const totalCards = Math.max(0, Number(summary.totalCards || 0));
    const masteredCount = Math.max(0, Number(summary.masteredCount || 0));
    const learningCount = Math.max(0, Number(summary.learningCount || 0));
    const unseenCount = Math.max(0, Number(summary.unseenCount || 0));
    const lowStock = totalCards > 0 && (unseenCount / totalCards < 0.15 || unseenCount <= 5) ? 1 : 0;
    const lastPack = String(summary.lastPack || "").slice(0, 60);
    const unlockedTier = Math.max(1, Math.min(3, Number(mergedState.unlockedTier || 1)));

    await env.DB
      .prepare(`
        INSERT INTO progress (
          username_key, display_name, xp, streak, unlocked_tier,
          mastered_count, learning_count, unseen_count, total_cards,
          low_stock, last_pack, state_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(username_key) DO UPDATE SET
          display_name = excluded.display_name,
          xp = excluded.xp,
          streak = excluded.streak,
          unlocked_tier = excluded.unlocked_tier,
          mastered_count = excluded.mastered_count,
          learning_count = excluded.learning_count,
          unseen_count = excluded.unseen_count,
          total_cards = excluded.total_cards,
          low_stock = excluded.low_stock,
          last_pack = excluded.last_pack,
          state_json = excluded.state_json,
          updated_at = excluded.updated_at
      `)
      .bind(
        usernameKey, user.display_name, safeXp, safeStreak, unlockedTier,
        masteredCount, learningCount, unseenCount, totalCards,
        lowStock, lastPack, stateStr, incomingUpdatedAt
      )
      .run();

    return jsonResp({
      ok: true,
      action: "push",
      xp: safeXp,
      streak: safeStreak,
      lowStock: Boolean(lowStock),
      updatedAt: incomingUpdatedAt
    });
  } catch (err) {
    return jsonResp({ ok: false, offline: true, error: "Lỗi đồng bộ D1: " + (err?.message || "unknown") }, 500);
  }
}
