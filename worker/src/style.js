// 필자 문체 기준선 (style_profile)
// - my_insights 전체 본문에서 길이·줄 길이·어미 비율·습관 표현을 계산해 style_profile 테이블에 저장
// - 분량·문단 기준은 최근 20편(발행일, 없으면 가져온 날 최신순)으로 따로 계산 (recent_*)
// - Worker가 직접 계산 (파이프라인 키 권한과 무관하게 동작), 24시간마다 백그라운드 갱신
// - 저장은 최신 1행만 고쳐 씀 (행이 없을 때만 새로 넣음 → 행이 쌓이지 않게). service_role에 update 권한이 필요
// - 실패하면 DEFAULT_PROFILE(2026-11-18 수동 분석값)로 동작

import { supabaseHeaders } from './lib.js';
import { isOwner } from './profile.js';
import { getPublishDates, publishedOf } from './published.js';

export const RECENT_POSTS = 20;
export const DEFAULT_CHARS_PER_PARAGRAPH = 65;

export const DEFAULT_PROFILE = {
  source: 'default-2026-11-18',
  posts: 74,
  chars: { avg: 2358, min: 1187, max: 4222, p10: 1500, p90: 3300 },
  avg_line: 35,
  endings: { nida: 49, yo: 13, neundeyo: 8, plain_da: 3, question: 3 },
  habits: { prev_link: 0.6, reader: 0.5, personal: 0.35, emoji_per_post: 0 }
};

const REFRESH_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = 10 * 60 * 1000;
let memo = { at: 0, profile: null };

// ---------- 문장/어미 분석 ----------
export const cleanLine = (l) => String(l).replace(/[​﻿ ]/g, ' ').trim();

export function isMetaLine(line) {
  const t = line.trim();
  return /^https?:\/\//.test(t) || /^(www\.)?[a-z0-9-]+\.(com|net|kr|co\.kr|org)\b/i.test(t)
    || /^(이전글|관련글)\s*:?\s*$/.test(t) || /^(#[^\s#]+\s*){2,}$/.test(t)
    || /^(이전글|관련글|다음글)\s*:\s*\[[^\]]+\]\(\S+\)\s*$/.test(t) || /^-{3,}$/.test(t)
    || /^\[\u{1F5BC}️?\s*(짤|사진|도표|이미지)\s*:/u.test(t);
}

// 웹 본문의 네이버 서식 표시(==형광펜==, **굵게**, ## 소제목, --- 구분선, [제목](주소))를 지운 글
// naver-format.js(웹)와 같은 규칙. 문체 수치 계산용
export function stripFormatMarks(text) {
  return String(text || '').split('\n').map(line => line
    .replace(/^\s*#{2,3}\s+/, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/==([^=\n]+?)==/g, '$1')
  ).join('\n');
}

export function splitSentences(text) {
  return String(text).split(/(?<=[.?!])\s+|\n/)
    .map(s => s.replace(/[\p{Extended_Pictographic}️\s*~]+$/gu, '').trim())
    .filter(s => s.length > 3);
}

export function classifyEnding(s) {
  if (/니다[.?!]?$|니까[.?!]?$/.test(s)) return 'nida';
  if (/요[.?!]?$/.test(s)) return 'yo';
  if (/다[.?!]?$/.test(s)) return 'plain_da';
  return 'none';
}

const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const percentile = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
};

// posts: [{ content_final }]
export function computeProfile(posts) {
  const bodies = posts.map(p => String(p.content_final || '')).filter(b => b.trim().length > 200);
  if (bodies.length < 5) return null;

  const lengths = bodies.map(b => b.length);
  // 네이버 본문의 빈 줄은 zero-width space(​)로 채워져 있어 제거 후 계산
  const lines = bodies.flatMap(b => b.split('\n').map(cleanLine).filter(l => l.length > 1 && !isMetaLine(l)));
  const sentences = bodies.flatMap(b => splitSentences(b.split('\n').filter(l => !isMetaLine(l)).join('\n')));
  const ends = { nida: 0, yo: 0, plain_da: 0 };
  let neundeyo = 0, question = 0;
  for (const s of sentences) {
    const e = classifyEnding(s);
    if (e in ends) ends[e]++;
    if (/[는인은]데요[.?!]?$/.test(s)) neundeyo++;
    if (/\?$/.test(s) || /(신가요|을까요|시나요|셨나요|일까요)[.?!]?$/.test(s)) question++;
  }
  const n = sentences.length;
  const share = (re) => Math.round((bodies.filter(b => re.test(b)).length / bodies.length) * 100) / 100;
  const emoji = bodies.reduce((a, b) => a + (b.match(/\p{Extended_Pictographic}/gu) || []).length, 0);

  return {
    source: 'computed',
    posts: bodies.length,
    sentences: n,
    chars: {
      avg: Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length),
      min: Math.min(...lengths), max: Math.max(...lengths),
      p10: percentile(lengths, 10), p90: percentile(lengths, 90)
    },
    avg_line: Math.round(lines.reduce((a, l) => a + l.length, 0) / (lines.length || 1)),
    endings: { nida: pct(ends.nida, n), yo: pct(ends.yo, n), neundeyo: pct(neundeyo, n), plain_da: pct(ends.plain_da, n), question: pct(question, n) },
    habits: {
      prev_link: share(/(이전글|관련글)\s*:/),
      reader: share(/여러분/),
      personal: share(/개인적으로|제 생각/),
      emoji_per_post: Math.round((emoji / bodies.length) * 10) / 10
    }
  };
}

// 본문 → 문단 목록 (빈 줄·링크·이미지 자리 같은 표시 줄에서 끊음). 각 문단은 글자 수(줄바꿈 제외)
export function paragraphLengths(body) {
  const out = [];
  let cur = 0;
  for (const raw of String(body || '').split('\n')) {
    const l = cleanLine(raw);
    if (!l || isMetaLine(l)) { if (cur) out.push(cur); cur = 0; continue; }
    cur += l.length;
  }
  if (cur) out.push(cur);
  return out;
}

// 최신 글 순서: 네이버 발행일 → 없으면 가져온 날(created_at) → 같으면 id 큰 것
function recentKey(row, dates) {
  return publishedOf(row, dates || {}) || String(row.created_at || '').slice(0, 10);
}
export function sortRecent(posts, dates) {
  return [...posts].sort((a, b) => {
    const ka = recentKey(a, dates), kb = recentKey(b, dates);
    if (ka !== kb) return ka < kb ? 1 : -1;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });
}

// 최근 N편 분량 기준: 평균 글자 수 · 평균 문단 수 · 문단당 글자 수 · 하위 10% 분량
// posts: [{ id, created_at, source_url, content_final }]
export function computeRecentStats(posts, dates = {}, n = RECENT_POSTS) {
  const recent = sortRecent(posts.filter(p => String(p.content_final || '').trim().length > 200), dates).slice(0, n);
  if (recent.length < 3) return null;
  const lengths = recent.map(p => String(p.content_final).length);
  const paras = recent.map(p => paragraphLengths(p.content_final));
  const paraCount = paras.reduce((a, p) => a + p.length, 0);
  const paraChars = paras.reduce((a, p) => a + p.reduce((x, y) => x + y, 0), 0);
  return {
    recent_posts: recent.length,
    recent_avg_chars: Math.round(lengths.reduce((a, b) => a + b, 0) / recent.length),
    recent_avg_paragraphs: Math.round(paraCount / recent.length),
    recent_chars_per_paragraph: paraCount ? Math.round(paraChars / paraCount) : DEFAULT_CHARS_PER_PARAGRAPH,
    recent_p10_chars: percentile(lengths, 10)
  };
}

// ---------- 저장/조회 ----------
async function fetchLatest(env) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/style_profile?select=id,created_at,profile&order=id.desc&limit=1`, { headers: supabaseHeaders(env) });
  if (!res.ok) throw new Error(`style_profile 조회 실패 HTTP ${res.status}`);
  const rows = await res.json();
  return rows[0] || null;
}

// 최신 1행만 고쳐 쓰기 (created_at도 갱신: 24시간 갱신 판단 기준). 새 행은 표가 비어 있을 때만
async function saveProfile(env, profile) {
  const headers = { ...supabaseHeaders(env), 'Content-Type': 'application/json' };
  const row = { profile, post_count: profile.posts, created_at: profile.computed_at };
  const latest = await fetchLatest(env);
  if (!latest) {
    const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/style_profile`, { method: 'POST', headers, body: JSON.stringify(row) });
    if (!ins.ok) throw new Error(`style_profile 저장 실패 HTTP ${ins.status}`);
    return 'inserted';
  }
  const up = await fetch(`${env.SUPABASE_URL}/rest/v1/style_profile?id=eq.${Number(latest.id)}`, { method: 'PATCH', headers, body: JSON.stringify(row) });
  if (!up.ok) {
    throw new Error(`style_profile 고쳐 쓰기 실패 HTTP ${up.status}` +
      (up.status === 401 || up.status === 403 ? ' — Supabase에서 "grant update on public.style_profile to service_role;" 실행 필요' : ''));
  }
  return 'updated';
}

export async function refreshProfile(env, ctx) {
  const [res, dates] = await Promise.all([
    fetch(`${env.SUPABASE_URL}/rest/v1/my_insights?select=id,created_at,source_url,content_final&limit=1000`, { headers: supabaseHeaders(env) }),
    getPublishDates(ctx).catch(() => ({}))
  ]);
  if (!res.ok) throw new Error(`my_insights 조회 실패 HTTP ${res.status}`);
  const posts = await res.json();
  const profile = computeProfile(posts);
  if (!profile) return null;
  Object.assign(profile, computeRecentStats(posts, dates) || {});
  profile.computed_at = new Date().toISOString();
  memo = { at: Date.now(), profile };
  // 저장이 안 돼도(권한 등) 방금 계산한 값은 이번 글에 그대로 씀
  try { await saveProfile(env, profile); } catch (e) { console.warn(e.message); }
  return profile;
}

// 요청 경로에서 호출: 캐시 → DB 최신값 → (없거나 최근 20편 기준이 빠진 예전 값이면 즉시 계산, 오래됐으면 백그라운드 갱신) → 실패 시 기본값
export async function getStyleProfile(env, ctx) {
  if (memo.profile && Date.now() - memo.at < CACHE_MS) return memo.profile;
  try {
    const row = await fetchLatest(env);
    if (!row) {
      const p = await refreshProfile(env, ctx);
      return p || DEFAULT_PROFILE;
    }
    if (!row.profile?.recent_posts) {
      const p = await refreshProfile(env, ctx).catch(e => { console.warn('style_profile 갱신 실패:', e.message); return null; });
      if (p) return p;
    }
    memo = { at: Date.now(), profile: row.profile };
    if (Date.now() - new Date(row.created_at).getTime() > REFRESH_MS && ctx?.waitUntil) {
      ctx.waitUntil(refreshProfile(env, ctx).catch(e => console.warn('style_profile 갱신 실패:', e.message)));
    }
    return row.profile;
  } catch (e) {
    console.warn('style_profile 사용 불가, 기본값 사용:', e.message);
    return DEFAULT_PROFILE;
  }
}

// 최근 20편 분량·문단 기준 한 줄 (계산값이 없으면 빈 문자열)
export function recentBaselineLine(p = DEFAULT_PROFILE) {
  if (!p || !p.recent_posts) return '';
  return `
- 분량·문단 (최근 ${p.recent_posts}편 기준): 글 평균 ${p.recent_avg_chars}자, 문단 평균 ${p.recent_avg_paragraphs}개, 문단 하나는 약 ${p.recent_chars_per_paragraph}자(1~3문장의 짧은 호흡). 짧은 글(하위 10%)도 ${p.recent_p10_chars}자 정도`;
}

// draft.js 프롬프트용 문체 설명
export function styleBaselineText(p = DEFAULT_PROFILE) {
  const e = p.endings, h = p.habits;
  const recent = recentBaselineLine(p);
  // 다른 블로거(테스터 등): 사람이 쓴 설명·개인 정보 없이, 그 사람 글에서 잰 수치만으로 설명
  if (!isOwner()) {
    const kinds = [['합쇼체 "~습니다/~ㅂ니다."', e.nida], ['해요체 "~해요./~예요."', e.yo], ['평서 반말 "~한다./~이다."', e.plain_da]]
      .sort((a, b) => b[1] - a[1]);
    return `
- (필자 글 ${p.posts}편 자동 분석 기준)
- 어미: 가장 많이 쓰는 어미는 ${kinds[0][0]}(문장의 약 ${Math.round(kinds[0][1])}%), 다음은 ${kinds[1][0]}(약 ${Math.round(kinds[1][1])}%), ${kinds[2][0]}는 약 ${Math.round(kinds[2][1])}%.
  초안의 어미가 이와 다르면 필자가 평소 가장 많이 쓰는 어미로 맞출 것
- 줄: 한 줄은 평균 ${p.avg_line}자 정도. 한 문장이 길면 의미 단위로 줄바꿈. 문단 사이에는 빈 줄${recent}
- 연결 글: 글의 ${Math.round(h.prev_link * 100)}%에 "이전글 :" 또는 "관련글 :"로 과거 글을 연결함
- 관점 표현("개인적으로", "제 생각")은 글의 ${Math.round(h.personal * 100)}%, 독자에게 말 건네기("여러분")는 ${Math.round(h.reader * 100)}%에서 씀
- 이모지는 글당 평균 ${h.emoji_per_post}개 정도. 목록 기호(-, >)는 쓰지 않음. 서식은 아래 "서식" 규칙의 표시만 사용
- 필자에 대한 다른 정보는 없음. 말투는 아래 [필자의 실제 글]을 따를 것`;
  }
  return `
- (필자 글 ${p.posts}편 자동 분석 기준)
- 어미: 합쇼체 "~습니다/~ㅂ니다."가 기본(문장의 약 ${Math.round(e.nida)}%). 도입·전환에서는 "~했는데요./~인데요."(약 ${Math.round(e.neundeyo)}%), 독자에게는 "~신가요?/~을까요?"로 물음.
  평서 반말 "~한다./~이다./~있다."는 거의 쓰지 않음(${Math.round(e.plain_da)}%). 초안이 반말이어도 "~습니다"로 바꿀 것
- 줄: 한 줄은 평균 ${p.avg_line}자 정도로 짧게. 한 문장이 길면 의미 단위로 줄바꿈. 문단 사이에는 빈 줄${recent}
- 도입: "저는 ~했는데요." / "이전 글에서 ~" 처럼 필자의 개인 맥락으로 시작
- 연결 글: 글의 ${Math.round(h.prev_link * 100)}%에 "이전글 :" 또는 "관련글 :" 뒤에 과거 글 제목과 링크를 붙임
- 관점: "개인적으로", "제 생각에는" 으로 필자의 관점을 분명히 밝힘 (글의 ${Math.round(h.personal * 100)}%)
- 마무리: "여러분"에게 말을 건네며 끝냄 (글의 ${Math.round(h.reader * 100)}%)
- 이모지(글당 ${h.emoji_per_post}개)는 쓰지 않음. 목록 기호(-, >)도 쓰지 않음. 서식은 아래 "서식" 규칙의 표시만 사용
- 필자: 두 아이(행운이, 행복이)를 둔 가장, 재개발·재테크·AI를 공부하며 기록하는 블로거`;
}
