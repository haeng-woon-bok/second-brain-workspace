// 얼리 액세스 신청 (랜딩 페이지 landing.html → waitlist_join, 로그인 없이 받는 공개 요청)
// - 이메일(필수), 네이버 블로그 주소(선택), 선택 설문, 동의 4개(개인정보 필수 · 국외 이전 필수 · 만 14세 이상 필수 · 광고 선택)
// - 동의 철회·삭제 요청은 문의 이메일로 받아 운영자가 행을 실제로 지움 (상태값으로 남기지 않음)
// - 스팸 막기: 숨은 칸(봇만 채움), 너무 빨리 보낸 신청 무시, IP당 분당 횟수 제한(index.js), 같은 이메일은 한 번만
// - 표: waitlist (SQL 011). 동의 문구: work/biz/waitlist-consent.md
import { supabaseHeaders } from './lib.js';

export const CONSENT_VERSION = '2026-12-01';
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const FREQ = new Set(['daily', 'few_weekly', 'weekly', 'less']);
const CHANNELS = new Set(['tistory', 'threads', 'instagram', 'none']);
const PAINS = new Set(['overwrite', 'old_posts', 'search', 'format', 'channels', 'other']);

// 네이버 블로그 주소 → 아이디 (blog.naver.com/아이디, m.blog.naver.com/아이디, …?blogId=아이디, 아이디만)
export function naverBlogId(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/^(?:https?:\/\/)?(?:m\.)?blog\.naver\.com\/(?:PostList\.naver\?(?:[^#]*&)?blogId=)?([A-Za-z0-9_-]{2,40})/i)
    || s.match(/[?&]blogId=([A-Za-z0-9_-]{2,40})/i)
    || s.match(/^([A-Za-z0-9_-]{4,40})$/);
  return m ? m[1].toLowerCase() : null;
}
const pick = (v, allowed, max) => (Array.isArray(v) ? v : []).map(String).filter(x => allowed.has(x)).slice(0, max);

export async function handleWaitlist(body, env) {
  // 봇: 숨은 칸을 채웠거나, 화면을 연 지 3초 안에 보냄 → 받은 척만 함 (저장 안 함)
  const elapsed = Date.now() - Number(body.started_at || 0);
  if (String(body.website || '').trim() || !(elapsed > 3000)) return { status: 200, json: { ok: true } };

  const email = String(body.email || '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return { status: 400, json: { error: '이메일 주소를 다시 확인해 주세요.', field: 'email' } };
  const blogId = naverBlogId(body.blog);
  if (blogId === null) return { status: 400, json: { error: '네이버 블로그 주소(blog.naver.com/…)를 넣어 주세요.', field: 'blog' } };
  if (body.consent !== true) return { status: 400, json: { error: '개인정보 수집·이용에 동의해 주셔야 신청할 수 있습니다.', field: 'consent' } };
  if (body.overseas !== true) return { status: 400, json: { error: '국외 이전에 동의해 주셔야 신청할 수 있습니다.', field: 'overseas' } };
  if (body.age14 !== true) return { status: 400, json: { error: '만 14세 이상만 신청할 수 있습니다.', field: 'age14' } };

  const now = new Date().toISOString();
  const marketing = body.marketing === true;
  const row = {
    email,
    blog_url: blogId ? `https://blog.naver.com/${blogId}` : null,
    blog_id: blogId || null,
    frequency: FREQ.has(body.frequency) ? body.frequency : null,
    channels: pick(body.channels, CHANNELS, 4),
    pains: pick(body.pains, PAINS, 6),
    message: String(body.message || '').trim().slice(0, 1000) || null,
    consent_version: CONSENT_VERSION,
    consented_at: now,
    age_confirmed: true,
    overseas_consent: true,
    marketing_opt_in: marketing,
    marketing_consented_at: marketing ? now : null,
    source: String(body.source || '').replace(/[^\w.-]/g, '').slice(0, 40) || null
  };
  // 같은 이메일이 이미 있으면 아무것도 바꾸지 않음 (ignore-duplicates) → 빈 배열이 오면 '이미 신청'
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/waitlist?on_conflict=email`, {
    method: 'POST',
    headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify(row)
  });
  if (!res.ok) {
    const t = await res.text();
    if (/PGRST205|42P01/.test(t) || res.status === 404) throw new Error('신청을 받을 준비가 아직 안 됐습니다. 잠시 뒤 다시 시도해 주세요.');
    console.warn('waitlist 저장 실패: HTTP', res.status);   // 응답 글은 남기지 않음 (이메일이 섞일 수 있어서)
    throw new Error('신청을 저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
  }
  const saved = await res.json().catch(() => []);
  return { status: 200, json: { ok: true, already: !(Array.isArray(saved) && saved.length) } };
}
