// 공통 헬퍼: Supabase / Gemini 호출

export const GEMINI_MODEL = 'gemini-3.8-flash';

export function supabaseHeaders(env) {
  return { 'apikey': env.SUPABASE_KEY, 'Authorization': `Bearer ${env.SUPABASE_KEY}` };
}

// 문서는 파이프라인에서 retrieval_document로 임베딩되므로, 검색 질의는 RETRIEVAL_QUERY로 맞춘다.
export async function embedQuery(text, env) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'models/gemini-embedding-001',
        content: { parts: [{ text: text.slice(0, 2000) }] },
        taskType: 'RETRIEVAL_QUERY',
        outputDimensionality: 768
      })
    }
  );
  const data = await res.json();
  return data.embedding?.values || [];
}

// match_past_insights: id, title, content_final, view_tags, created_at, similarity, source_url
export async function searchPastInsights(text, count, env) {
  const embedding = await embedQuery(text, env);
  if (embedding.length === 0) return [];
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/match_past_insights`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...supabaseHeaders(env) },
    body: JSON.stringify({ query_embedding: embedding, match_threshold: 0.1, match_count: count })
  });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function callGemini(body, env, timeoutMs) {
  const controller = timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller?.signal }
    );
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Gemini 응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았습니다`);
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Gemini API 오류 (HTTP ${res.status}): ${data.error?.message || '알 수 없음'}`);
  }
  const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
  const finishReason = data.candidates?.[0]?.finishReason || null;
  if (!text) {
    const reason = data.promptFeedback?.blockReason || finishReason || 'EMPTY';
    throw new Error(`Gemini 응답이 비어 있습니다 (사유: ${reason})`);
  }
  return { text, finishReason, usage: data.usageMetadata || null };
}

// 자유 텍스트 생성 (스레드 변환). temperature를 주면 그 값으로
export async function generateText(prompt, env, { temperature, timeoutMs } = {}) {
  const body = { contents: [{ parts: [{ text: prompt }] }] };
  if (typeof temperature === 'number') body.generationConfig = { temperature, maxOutputTokens: 8192 };
  return (await callGemini(body, env, timeoutMs)).text;
}

// 토큰 사용량 요약 (로그·응답 meta용)
export function usageSummary(u) {
  if (!u) return null;
  return { prompt: u.promptTokenCount ?? null, output: u.candidatesTokenCount ?? null, thoughts: u.thoughtsTokenCount ?? null, total: u.totalTokenCount ?? null };
}

// JSON 스키마를 강제한 생성 (긴 글 초안도 끊기지 않게 출력 16384 토큰)
// withMeta: true 이면 { data, finishReason, usage } 로 돌려줌 (기본은 해석한 JSON만)
export async function generateJson(prompt, schema, env, { temperature = 0.6, timeoutMs, withMeta = false } = {}) {
  const { text, finishReason, usage } = await callGemini({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature,
      maxOutputTokens: 16384,
      responseMimeType: 'application/json',
      responseSchema: schema
    }
  }, env, timeoutMs);
  if (finishReason && finishReason !== 'STOP') {
    console.warn('Gemini JSON 생성 종료 사유:', finishReason, JSON.stringify(usageSummary(usage)));
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(finishReason === 'MAX_TOKENS'
      ? 'Gemini 응답이 길이 제한에 걸려 중간에 끊겼습니다. 메모를 나눠서 다시 시도해 주세요.'
      : 'Gemini JSON 응답을 해석하지 못했습니다');
  }
  return withMeta ? { data, finishReason, usage } : data;
}

// 비교용 정규화: 공백·줄바꿈 차이와 따옴표 종류를 무시
export function normalize(s) {
  return String(s || '')
    .replace(/[​ ]/g, ' ')
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
