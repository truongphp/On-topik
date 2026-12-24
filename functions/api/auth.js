// Cloudflare Pages Function: POST /api/auth
// Đăng nhập hoặc tự tạo tài khoản nhóm bằng username + PIN 4 số (hash SHA-256)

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
    return jsonResp({
      ok: false,
      offline: true,
      error: "Chưa gắn D1 binding tên DB trên Cloudflare Pages."
    }, 200);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "Dữ liệu JSON không hợp lệ." }, 400);
  }

  const rawName = String(body?.username || "").trim();
  const pin = String(body?.pin || "").trim();

  if (rawName.length < 2 || rawName.length > 24) {
    return jsonResp({ ok: false, error: "Tên đăng nhập phải từ 2 đến 24 ký tự." }, 400);
  }
  if (!/^\d{4}$/.test(pin)) {
    return jsonResp({ ok: false, error: "PIN phải gồm đúng 4 chữ số." }, 400);
  }

  const usernameKey = rawName.toLowerCase();
  const pinHash = await hashPin(usernameKey, pin);
  const now = Date.now();

  try {
    const existing = await env.DB
      .prepare("SELECT username_key, display_name, pin_hash FROM users WHERE username_key = ?")
      .bind(usernameKey)
      .first();

    if (!existing) {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO users (username_key, display_name, pin_hash, created_at) VALUES (?, ?, ?, ?)"
        ).bind(usernameKey, rawName, pinHash, now),
        env.DB.prepare(
          "INSERT INTO progress (username_key, display_name, updated_at) VALUES (?, ?, ?)"
        ).bind(usernameKey, rawName, now)
      ]);
      return jsonResp({
        ok: true,
        created: true,
        user: { usernameKey, displayName: rawName },
        remoteState: null,
        updatedAt: now
      });
    }

    if (existing.pin_hash !== pinHash) {
      return jsonResp({ ok: false, error: "Sai PIN 4 số rồi! Kiểm tra lại nhé." }, 401);
    }

    const prog = await env.DB
      .prepare("SELECT state_json, updated_at FROM progress WHERE username_key = ?")
      .bind(usernameKey)
      .first();

    let remoteState = null;
    if (prog && prog.state_json && prog.state_json !== "{}") {
      try {
        remoteState = JSON.parse(prog.state_json);
      } catch {
        remoteState = null;
      }
    }

    return jsonResp({
      ok: true,
      created: false,
      user: { usernameKey: existing.username_key, displayName: existing.display_name },
      remoteState,
      updatedAt: prog ? Number(prog.updated_at || 0) : 0
    });
  } catch (err) {
    return jsonResp({ ok: false, offline: true, error: "Lỗi kết nối D1: " + (err?.message || "unknown") }, 500);
  }
}
