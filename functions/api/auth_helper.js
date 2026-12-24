// Shared helpers for API endpoints (Workers + Pages compatible)

export function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

export async function hashPin(usernameKey, pin) {
  const input = new TextEncoder().encode(`topik_hell_v3:${usernameKey}:${pin}`);
  const buf = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyUser(env, rawUsername, rawPin) {
  if (!env || !env.DB) {
    return {
      ok: false,
      status: 200,
      offline: true,
      error: "Chưa kết nối được máy chủ, đang lưu tạm trên máy."
    };
  }

  const username = String(rawUsername || "").trim();
  const pin = String(rawPin || "").trim();
  if (username.length < 2 || username.length > 24 || !/^\d{4}$/.test(pin)) {
    return { ok: false, status: 400, error: "Thông tin đăng nhập chưa hợp lệ." };
  }

  const usernameKey = username.toLowerCase();
  const pinHash = await hashPin(usernameKey, pin);

  const user = await env.DB
    .prepare("SELECT username_key, display_name, pin_hash FROM users WHERE username_key = ?")
    .bind(usernameKey)
    .first();

  if (!user || user.pin_hash !== pinHash) {
    return { ok: false, status: 401, error: "Sai tên đăng nhập hoặc mã PIN 4 số." };
  }

  return {
    ok: true,
    user: {
      usernameKey: user.username_key,
      displayName: user.display_name
    }
  };
}
