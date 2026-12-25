// Cloudflare Pages Function: POST /api/sync
// v9: Đồng bộ tiến trình cá nhân lên D1 với hợp nhất theo từng trường (field-level merge)
// Tránh ghi đè mất tiến độ khi học trên nhiều thiết bị (iPhone / máy tính).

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

export function mergeStates(remote, incoming, existingXp = 0, existingStreak = 0, isIncomingNewer = true) {
  const r = remote && typeof remote === "object" ? remote : {};
  const i = incoming && typeof incoming === "object" ? incoming : {};
  const primary = isIncomingNewer ? i : r;
  const secondary = isIncomingNewer ? r : i;

  // Union arrays that should never lose progress
  const unionArr = (a, b) => Array.from(new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]));

  // Merge SRS cards keeping the card with more progress (reps -> interval -> due)
  const mergedSrs = {};
  const rSrs = r.srs && typeof r.srs === "object" && !Array.isArray(r.srs) ? r.srs : {};
  const iSrs = i.srs && typeof i.srs === "object" && !Array.isArray(i.srs) ? i.srs : {};
  const cardKeys = new Set([...Object.keys(rSrs), ...Object.keys(iSrs)]);
  for (const k of cardKeys) {
    const a = rSrs[k];
    const b = iSrs[k];
    if (!a) { mergedSrs[k] = b; continue; }
    if (!b) { mergedSrs[k] = a; continue; }
    const aReps = Number(a.reps || 0), bReps = Number(b.reps || 0);
    if (bReps !== aReps) { mergedSrs[k] = bReps > aReps ? b : a; continue; }
    const aInt = Number(a.interval || 0), bInt = Number(b.interval || 0);
    if (bInt !== aInt) { mergedSrs[k] = bInt > aInt ? b : a; continue; }
    mergedSrs[k] = Number(b.due || 0) >= Number(a.due || 0) ? b : a;
  }

  // Merge peekedQs keeping max count per question ID
  const mergedPeeked = {};
  const rPeek = r.peekedQs && typeof r.peekedQs === "object" ? r.peekedQs : {};
  const iPeek = i.peekedQs && typeof i.peekedQs === "object" ? i.peekedQs : {};
  for (const k of new Set([...Object.keys(rPeek), ...Object.keys(iPeek)])) {
    mergedPeeked[k] = Math.max(Number(rPeek[k] || 0), Number(iPeek[k] || 0));
  }

  // Merge customStages by id (keep primary version if duplicate)
  const customMap = new Map();
  for (const arr of [secondary.customStages, primary.customStages]) {
    if (!Array.isArray(arr)) continue;
    for (const cs of arr) {
      if (cs && cs.id) customMap.set(cs.id, cs);
    }
  }

  const safeXp = Math.max(Number(r.xp || 0), Number(i.xp || 0), Number(existingXp || 0));
  const safeStreak = Math.max(Number(r.streak || 0), Number(i.streak || 0), Number(existingStreak || 0));
  const safeTier = Math.max(1, Math.min(3, Math.max(Number(r.unlockedTier || 1), Number(i.unlockedTier || 1))));

  // Normalize legacy "both" -> "topik"
  let safeTrack = primary.track;
  if (safeTrack !== "topik" && safeTrack !== "eps") safeTrack = "topik";

  return {
    ...secondary,
    ...primary,
    track: safeTrack,
    xp: safeXp,
    streak: safeStreak,
    unlockedTier: safeTier,
    completedStages: unionArr(r.completedStages, i.completedStages),
    weekLit: unionArr(r.weekLit, i.weekLit),
    // Keep newer mistakes list so cleared weak-loop questions stay cleared
    mistakes: Array.isArray(primary.mistakes) ? primary.mistakes : unionArr(r.mistakes, i.mistakes),
    peekedQs: mergedPeeked,
    srs: mergedSrs,
    customStages: Array.from(customMap.values())
  };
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
    const existingUpdatedAt = Number(existing?.updated_at || 0);

    let remoteState = null;
    if (existing && existing.state_json && existing.state_json !== "{}") {
      try { remoteState = JSON.parse(existing.state_json); } catch {}
    }

    if (!incomingState) {
      if (remoteState) {
        return jsonResp({ ok: true, action: "pull", remoteState, updatedAt: existingUpdatedAt });
      }
      return jsonResp({ ok: false, error: "Thiếu state để đồng bộ." }, 400);
    }

    const isIncomingNewer = incomingUpdatedAt >= existingUpdatedAt;
    const mergedState = mergeStates(
      remoteState,
      incomingState,
      existing?.xp || 0,
      existing?.streak || 0,
      isIncomingNewer
    );
    const mergedUpdatedAt = Math.max(incomingUpdatedAt, existingUpdatedAt, Date.now());
    mergedState.updatedAt = mergedUpdatedAt;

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
        usernameKey, user.display_name, mergedState.xp, mergedState.streak, unlockedTier,
        masteredCount, learningCount, unseenCount, totalCards,
        lowStock, lastPack, stateStr, mergedUpdatedAt
      )
      .run();

    // If server had newer data or merged extra stages/cards, return pull so client stays in sync
    if (!isIncomingNewer && remoteState) {
      return jsonResp({
        ok: true,
        action: "pull",
        remoteState: mergedState,
        xp: mergedState.xp,
        streak: mergedState.streak,
        updatedAt: mergedUpdatedAt
      });
    }

    return jsonResp({
      ok: true,
      action: "push",
      xp: mergedState.xp,
      streak: mergedState.streak,
      lowStock: Boolean(lowStock),
      updatedAt: mergedUpdatedAt
    });
  } catch (err) {
    return jsonResp({ ok: false, offline: true, error: "Lỗi đồng bộ D1: " + (err?.message || "unknown") }, 500);
  }
}
