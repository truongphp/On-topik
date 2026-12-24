// POST /api/grade
// Chấm bài viết / câu tư duy tiếng Hàn bằng AI
// Tự động ưu tiên Gemini API (timeout 12s) -> lỗi/429/timeout tự xoay sang Cloudflare Workers AI.

import { jsonResp, verifyUser } from "./auth_helper.js";

const EXAM_META = {
  w51: { label: "TOPIK II Câu 51 (Điền câu ngắn)", maxScore: 10 },
  w52: { label: "TOPIK II Câu 52 (Điền câu logic)", maxScore: 10 },
  w53: { label: "TOPIK II Câu 53 (Biểu đồ 200–300 chữ)", maxScore: 30 },
  w54: { label: "TOPIK II Câu 54 (Nghị luận 600–700 chữ)", maxScore: 50 },
  reasoning: { label: "Tư duy / Đặt câu tiếng Hàn", maxScore: 10 }
};

function buildPrompt(examType, promptTitle, userText) {
  const meta = EXAM_META[examType] || EXAM_META.reasoning;
  return [
    "Bạn là giám khảo TOPIK II chuyên nghiệp, nhận xét thẳng, ngắn gọn, dễ hiểu bằng tiếng Việt.",
    `Loại bài: ${meta.label}. Thang điểm tối đa: ${meta.maxScore}.`,
    `Đề bài: ${promptTitle || "(Tự luyện viết tiếng Hàn)"}`,
    `Bài làm học viên (${userText.length} ký tự):`,
    userText,
    "",
    "Hãy trả về DUY NHẤT 1 JSON object hợp lệ (không bọc markdown ```), đúng cấu trúc sau:",
    `{`,
    `  "score": <số nguyên 0..${meta.maxScore}>,`,
    `  "maxScore": ${meta.maxScore},`,
    `  "criteria": [`,
    `    { "name": "Nội dung & ý chính", "note": "<nhận xét 1 câu ngắn>" },`,
    `    { "name": "Cấu trúc & liên kết", "note": "<nhận xét 1 câu ngắn>" },`,
    `    { "name": "Ngữ pháp & từ vựng", "note": "<nhận xét 1 câu ngắn>" }`,
    `  ],`,
    `  "summary": "<tổng kết thẳng thắn 1-2 câu tiếng Việt>",`,
    `  "fixes": [`,
    `    { "orig": "<cụm/câu gốc sai>", "fixed": "<câu sửa chuẩn văn viết -다>", "reason": "<lý do tiếng Việt ngắn>" }`,
    `  ],`,
    `  "improved": "<1 bản viết lại tự nhiên nâng band giữ ý gốc của học viên>"`,
    `}`
  ].join("\n");
}

function extractJson(rawText) {
  const s = String(rawText || "").trim();
  const stripped = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  const candidate = (start >= 0 && end > start) ? stripped.slice(start, end + 1) : stripped;

  // Attempt 1: strict JSON
  try { return JSON.parse(candidate); } catch {}

  // Attempt 2: strip trailing commas and smart quotes
  try {
    const cleaned = candidate
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/[\u201C\u201D]/g, "'");
    return JSON.parse(cleaned);
  } catch {}

  // Attempt 3: regex salvage when LLM puts unescaped ASCII quotes inside strings
  const scoreM = candidate.match(/"score"\s*:\s*(\d+)/);
  const sumM = candidate.match(/"summary"\s*:\s*"([\s\S]*?)"\s*,\s*"(?:fixes|improved|criteria)"/);
  const impM = candidate.match(/"improved"\s*:\s*"([\s\S]*?)"\s*\}/);
  if (scoreM || sumM || impM) {
    return {
      score: scoreM ? Number(scoreM[1]) : 0,
      criteria: [],
      summary: sumM ? sumM[1].replace(/\n/g, " ").trim() : "AI đã chấm bài (phản hồi rút gọn).",
      fixes: [],
      improved: impM ? impM[1].replace(/\n/g, " ").trim() : ""
    };
  }
  throw new Error("AI không trả về JSON hợp lệ.");
}

function normalizeFeedback(parsed, maxScore) {
  const numScore = Math.max(0, Math.min(maxScore, Math.round(Number(parsed?.score) || 0)));
  const criteria = Array.isArray(parsed?.criteria)
    ? parsed.criteria.slice(0, 4).map((c) => ({
        name: String(c?.name || "").slice(0, 120),
        note: String(c?.note || "").slice(0, 260)
      }))
    : [];
  const fixes = Array.isArray(parsed?.fixes)
    ? parsed.fixes.slice(0, 8).map((f) => ({
        orig: String(f?.orig || "").slice(0, 300),
        fixed: String(f?.fixed || "").slice(0, 300),
        reason: String(f?.reason || "").slice(0, 260)
      }))
    : [];
  return {
    score: numScore,
    maxScore,
    criteria,
    summary: String(parsed?.summary || "").slice(0, 500),
    fixes,
    improved: String(parsed?.improved || "").slice(0, 2200)
  };
}

async function callGemini(env, prompt, timeoutMs = 12000) {
  const model = String(env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  const apiKey = String(env.GEMINI_API_KEY || "").trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.3
        }
      })
    });
    if (res.status === 429) {
      const err = new Error("Gemini chạm giới hạn lượt gọi (429).");
      err.status = 429;
      throw err;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      let msg = txt.slice(0, 140);
      try {
        const j = JSON.parse(txt);
        if (j?.error?.message) msg = j.error.message;
      } catch {}
      throw new Error(`Gemini ${res.status}: ${msg}`);
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = extractJson(text);
    if (typeof parsed?.score !== "number" && !parsed?.summary && !parsed?.improved) {
      throw new Error("Gemini trả sai cấu trúc JSON.");
    }
    return { parsed, provider: `gemini:${model}` };
  } finally {
    clearTimeout(timer);
  }
}

async function callWorkersAI(env, prompt) {
  const model = env.CF_AI_MODEL || "@cf/google/gemma-4-26b-a4b-it";
  const out = await env.AI.run(model, {
    messages: [
      { role: "system", content: "You are a strict Korean TOPIK II writing grader. Reply ONLY with a raw valid JSON object (no markdown fences, no extra prose)." },
      { role: "user", content: prompt }
    ],
    max_tokens: 1200,
    temperature: 0.3
  });
  const text =
    (typeof out?.response === "string" && out.response) ||
    (typeof out?.choices?.[0]?.message?.content === "string" && out.choices[0].message.content) ||
    (typeof out?.result?.response === "string" && out.result.response) ||
    (typeof out?.result?.choices?.[0]?.message?.content === "string" && out.result.choices[0].message.content) ||
    (typeof out === "object" && out && typeof out.score === "number" ? JSON.stringify(out) : "");
  if (!text) {
    throw new Error("Workers AI không trả về nội dung văn bản.");
  }
  const parsed = extractJson(text);
  if (typeof parsed?.score !== "number" && !parsed?.summary && !parsed?.improved) {
    throw new Error("Workers AI trả sai cấu trúc JSON.");
  }
  return { parsed, provider: `cf-ai:${model}` };
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "Dữ liệu gửi lên không hợp lệ." }, 400);
  }

  try {
    const auth = await verifyUser(env, body?.username, body?.pin);
    if (!auth.ok) {
      return jsonResp({ ok: false, offline: !!auth.offline, error: auth.error }, auth.status || 401);
    }

    const examType = EXAM_META[body?.examType] ? body.examType : "reasoning";
    const meta = EXAM_META[examType];
    const promptTitle = String(body?.promptTitle || "").trim().slice(0, 240);
    const userText = String(body?.userText || "").trim();

    if (userText.length < 5) {
      return jsonResp({ ok: false, error: "Bài viết quá ngắn (tối thiểu 5 ký tự)." }, 400);
    }
    if (userText.length > 4000) {
      return jsonResp({ ok: false, error: "Bài viết tối đa 4.000 ký tự." }, 400);
    }

    const hasGemini = Boolean(env && env.GEMINI_API_KEY);
    const hasWorkersAI = Boolean(env && env.AI && typeof env.AI.run === "function");

    if (!hasGemini && !hasWorkersAI) {
      return jsonResp({
        ok: false,
        aiOffline: true,
        error: "Chưa bật nguồn AI chấm bài trên máy chủ (cần thêm GEMINI_API_KEY hoặc binding AI trên Cloudflare)."
      }, 200);
    }

    const prompt = buildPrompt(examType, promptTitle, userText);
    let outcome = null;
    let firstErr = null;

    if (hasGemini) {
      try {
        outcome = await callGemini(env, prompt, 12000);
      } catch (e) {
        firstErr = e;
      }
    }

    if (!outcome && hasWorkersAI) {
      try {
        const fb = await callWorkersAI(env, prompt);
        outcome = {
          parsed: fb.parsed,
          provider: firstErr ? `${fb.provider} (fallback: ${String(firstErr.message || "err").slice(0, 120)})` : fb.provider
        };
      } catch (e2) {
        throw firstErr ? new Error(`Gemini: ${firstErr?.message || "err"} | Workers AI: ${e2?.message || "err"}`) : e2;
      }
    }

    if (!outcome) {
      throw firstErr || new Error("Không thể chấm bài lúc này.");
    }

    const result = normalizeFeedback(outcome.parsed, meta.maxScore);
    const now = Date.now();
    const charCount = userText.length;

    const ins = await env.DB.prepare(
      `INSERT INTO ai_submissions
        (username_key, display_name, exam_type, prompt_title, user_text, char_count, ai_score, ai_max_score, ai_provider, ai_feedback_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      auth.user.usernameKey,
      auth.user.displayName,
      examType,
      promptTitle || meta.label,
      userText,
      charCount,
      result.score,
      result.maxScore,
      outcome.provider,
      JSON.stringify(result),
      now
    ).run();

    const subId = Number(ins?.meta?.last_row_id || 0);

    return jsonResp({
      ok: true,
      id: subId,
      examType,
      provider: outcome.provider,
      fallbackUsed: Boolean(firstErr),
      charCount,
      result,
      createdAt: now
    });
  } catch (err) {
    const status = err?.status === 429 ? 429 : 500;
    return jsonResp({
      ok: false,
      error: err?.message || "Không thể chấm bài lúc này."
    }, status);
  }
}
