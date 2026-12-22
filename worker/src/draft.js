// web_draft: 사용자의 자유 초안 → "내 블로그 스타일" 글 + 해시태그
// 설계: docs/REVIEW_DESIGN.md 4.1
//
// 원칙
//  - 내용은 초안 메모에서만. 빈 곳은 [✍️ 보충 필요: ...] 자리표시
//  - 메모의 분량을 지킴: 일화·대사·숫자·생각을 요약하거나 빼지 않음 (메모 길이의 90% 이상)
//  - 형식은 내 과거 글 기준선(최근 20편 분량·문단) + 같은 연재 직전 편·유사 글 문체 샘플
//  - 형광펜은 AI가 칠하지 않음 (필자가 메모에 ==구절== 로 표시한 곳만 유지)
//  - 문단마다 origin(draft/bridge) 표시 → AI 추가 비율 계산

import { searchPastInsights, generateJson, normalize, supabaseHeaders, usageSummary } from './lib.js';
import { DEFAULT_CHARS_PER_PARAGRAPH, DEFAULT_PROFILE, getStyleProfile, styleBaselineText } from './style.js';
import { getFormatHabits } from './formatting.js';
import { blogId, blogName } from './profile.js';
import { getPublishDates, publishedOf } from './published.js';

// 필자 서식 습관 기본값 (2026-11-20, 최근 글 6편 측정: 1000자당 소제목 1.3 / 구분선 1.5 / 이미지 1.2)
const DEFAULT_HABITS = { headings_per_1000: 1.3, dividers_per_1000: 1.5, images_per_1000: 1.2, heading_examples: [] };

// 분량 상한·하한: 상한은 최대 7,000자, 하한은 메모의 90% (3,776자 메모 → 상한 약 4,909자, 하한 약 3,400자)
// 메모가 7,400자쯤을 넘으면 90%가 상한에 닿으므로 하한은 상한의 95%까지만
export function lengthBounds(memoLength) {
  const len = Math.max(0, Number(memoLength) || 0);
  const maxChars = Math.min(7000, Math.max(Math.min(1400, Math.round(len * 2.5)), Math.round(len * 1.3)));
  const minChars = Math.min(Math.round(len * 0.9), Math.round(maxChars * 0.95));
  return { minChars, maxChars };
}

// 문단 수: 3~8개 고정 대신, 목표 글자 수 ÷ 최근 글 문단당 글자 수(약 65자)
export function targetParagraphs(minChars, maxChars, charsPerParagraph) {
  const per = Number(charsPerParagraph) > 0 ? Number(charsPerParagraph) : DEFAULT_CHARS_PER_PARAGRAPH;
  const target = Math.round((minChars + maxChars) / 2);
  return { target, perParagraph: per, paragraphs: Math.max(2, Math.round(target / per)) };
}

function formatRulesText(habits, maxChars) {
  const h = habits || DEFAULT_HABITS;
  // 짧은 글도 필자 글처럼 최소 개수는 채움 (1600자 글에도 이미지 2장 이상)
  const n = (per, min = 1) => Math.max(min, Math.round(per * Math.max(maxChars, 1200) / 1000));
  const hd = (h.heading_examples || []).slice(0, 6).map(t => `- ${t}`).join('\n');
  return `- 형광펜: AI는 임의로 형광펜(\`==...==\`)을 칠하지 마세요. 단, 필자가 초안 메모에 직접 \`==구절==\`로 표시한 부분만 그대로 유지하세요.
- 굵게(**...**)는 거의 쓰지 않습니다. 쓰지 마세요.
- 소제목: 글이 여러 묶음으로 나뉘면 각 묶음 첫 문단의 heading에 소제목(25자 이내)을 넣으세요. text에는 넣지 마세요.
  필자 평균 1000자당 ${h.headings_per_1000}개. 본문이 1200자 미만이면 소제목 없이.
- 구분선: 흐름이 바뀌는 문단(새 소제목 앞, insight 시작, outro 시작)은 divider_before=true. 글 전체에 ${n(h.dividers_per_1000)}개 안팎. 첫 문단에는 넣지 마세요.
- 이미지 자리(images): 필자는 1000자당 약 ${h.images_per_1000 ?? 1.2}장(글 전체 ${n(h.images_per_1000 ?? 1.2, 2)}장 안팎)의 이미지를 넣습니다. 이미지는 만들지 말고 "어디에 어떤 이미지가 좋을지"만 표시하세요.
  kind는 둘 중 하나:
  · personal: 필자만 가진 사진·자료(카톡 캡처, 현장 사진, 계약서, 앱 화면). 초안에 그런 경험·대화·장면이 나오는 문단 뒤
  · explain: 숫자·비율·일정·절차·구조를 한눈에 보여 줄 도표. 초안에 그 숫자나 순서가 실제로 있을 때만
  description은 무엇을 담을지 30자 이내. after_paragraph는 문단 번호(0부터). 한 문단에 하나까지.${hd ? `
[필자의 실제 소제목]
${hd}` : ''}`;
}

// ---------- 같은 연재의 직전 글 ----------
// 제목 형식 두 가지를 모두 읽음
//  - 앞머리: "연재명 epN - 부제"   (예: "인사이트 스튜디오 ep3 - 형광펜 끄기")
//  - 뒤꼬리: "부제 | 연재명 epN"   (예: "형광펜 끄기 | 인사이트 스튜디오 ep3")
const titleKey = (t) => String(t || '').replace(/&[a-z#0-9]+;/gi, '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
const cleanTitle = (t) => String(t || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const EP = String.raw`(?<![a-z])ep\.?\s*(\d{1,4})(?!\d)`;
const LEAD_RE = new RegExp(String.raw`^(.+?)\s*${EP}`, 'iu');
const TAIL_RE = new RegExp(String.raw`[|｜]\s*([^|｜]+?)\s*${EP}[^\p{L}\p{N}]*$`, 'iu');

// → { key: 연재명 정규화, name, ep } | null
export function parseSeriesTitle(title) {
  const t = cleanTitle(title);
  const m = t.match(TAIL_RE) || t.match(LEAD_RE);
  if (!m) return null;
  const name = m[1].replace(/[\[\](){}「」『』<>]/g, ' ').trim();
  const key = titleKey(name);
  if (key.length < 2) return null;
  return { key, name, ep: parseInt(m[2], 10) };
}

const pubOf = (a, dates) => publishedOf(a, dates || {}) || String(a.created_at || '').slice(0, 10);

// 같은 연재인지: 2 = 연재명이 같음, 1 = 한쪽이 다른 쪽의 앞부분(5자 이상, 예: "… 만들기" ↔ "… 만들기 도전"), 0 = 다름
const SERIES_MIN = 5;
function seriesLevel(a, b) {
  if (a === b) return 2;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= SERIES_MIN && long.startsWith(short) ? 1 : 0;
}

// 우선순위: ① 같은 연재의 직전 번호(N-1) ② 없으면 같은 연재에서 가장 최근 발행 편 (N보다 앞 번호가 있으면 그중에서)
//          ③ 번호 없이 시작한 같은 연재 글 ("연재명 - 프롤로그")
// 제목에 ep 번호가 없으면: 예전 방식(제목 앞부분 5자 이상 같은 글 중 가장 최근 발행)
export function findSeriesPrev(title, archives, dates) {
  const k = titleKey(title);
  const list = (archives || [])
    .map(a => ({ ...a, pub: a ? pubOf(a, dates) : '' }))
    .filter(a => a.source_url && titleKey(a.title) && titleKey(a.title) !== k);
  const newest = (x, y) => (x.pub === y.pub ? (y.episode || 0) - (x.episode || 0) : (x.pub < y.pub ? 1 : -1));

  const s = parseSeriesTitle(title);
  if (s) {
    const eps = list.flatMap(a => {
      const p = parseSeriesTitle(a.title);
      const level = p && p.ep !== s.ep ? seriesLevel(s.key, p.key) : 0;
      return level ? [{ ...a, episode: p.ep, level }] : [];
    }).sort(newest);
    const pick = (ok) => eps.find(x => x.level === 2 && ok(x.episode)) || eps.find(x => x.level === 1 && ok(x.episode));
    return pick(n => n === s.ep - 1) || pick(n => n < s.ep) || pick(() => true)
      || (s.key.length >= SERIES_MIN && list.filter(a => titleKey(a.title).startsWith(s.key) && !parseSeriesTitle(a.title)).sort(newest)[0])
      || null;
  }

  if (k.length < SERIES_MIN) return null;
  let best = null;
  for (const a of list) {
    const ak = titleKey(a.title);
    let i = 0;
    while (i < k.length && i < ak.length && k[i] === ak[i]) i++;
    if (i < SERIES_MIN) continue;
    if (!best || i > best.prefix || (i === best.prefix && a.pub > best.pub)) best = { ...a, prefix: i };
  }
  return best;
}

async function fetchArchiveTitles(env) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/my_insights?select=id,title,source_url,created_at&limit=1000`, { headers: supabaseHeaders(env) });
  if (!res.ok) throw new Error(`my_insights HTTP ${res.status}`);
  return res.json();
}

// 같은 연재 직전 편 본문 (문체 예시 1번, 최대 2,000자)
export const SERIES_SAMPLE_CHARS = 2000;
async function fetchSeriesSample(env, prev) {
  if (!prev || !Number(prev.id)) return null;
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/my_insights?select=id,title,content_final,source_url&id=eq.${Number(prev.id)}`, { headers: supabaseHeaders(env) });
  if (!res.ok) return null;
  const row = (await res.json())[0];
  if (!row || !String(row.content_final || '').trim()) return null;
  return { ...row, content_final: String(row.content_final).slice(0, SERIES_SAMPLE_CHARS), max: SERIES_SAMPLE_CHARS, series: true };
}

const decodeTitle = (t) => String(t || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[\[\]]/g, '');

// 한 줄 안에서 짝이 안 맞는 ==, ** 는 지움 (문장 단위 줄바꿈 뒤 깨진 표시 정리)
export function fixMarks(line) {
  let s = String(line);
  if (((s.match(/==/g) || []).length) % 2) s = s.replace(/==/g, '');
  if (((s.match(/\*\*/g) || []).length) % 2) s = s.replace(/\*\*/g, '');
  return s.replace(/====/g, '');
}

// 필자가 메모에 ==구절== 로 표시한 곳의 형광펜만 남기고, AI가 임의로 칠한 형광펜은 지움 (지시를 어겨도 본문에 남지 않게)
// 다듬으며 어미가 조금 달라진 정도는 같은 구절로 봄. 두 문장에 걸친 표시는 문장마다 나눠 칠함 (뒤에서 한 문장씩 줄바꿈하므로)
const MARK_RE = /==([^=\n]+?)==/g;
function overlap(a, b) {
  if (a === b) return 1;
  const grams = new Map();
  for (let i = 0; i < a.length - 1; i++) grams.set(a.slice(i, i + 2), (grams.get(a.slice(i, i + 2)) || 0) + 1);
  let hit = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const n = grams.get(b.slice(i, i + 2)) || 0;
    if (n) { hit++; grams.set(b.slice(i, i + 2), n - 1); }
  }
  return hit ? (2 * hit) / (a.length + b.length - 2) : 0;
}
export function keepMemoHighlights(text, memo) {
  const marks = [...String(memo || '').matchAll(MARK_RE)].map(m => titleKey(m[1])).filter(Boolean);
  return String(text || '').replace(MARK_RE, (m, inner) => {
    const k = titleKey(inner);
    if (!k || !marks.some(x => overlap(k, x) >= 0.5)) return inner;
    return inner.split(/(?<=[.?!])\s+/).map(t => `==${t}==`).join(' ');
  });
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    paragraphs: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          section: { type: 'STRING', enum: ['intro', 'body', 'insight', 'outro'] },
          heading: { type: 'STRING' },
          divider_before: { type: 'BOOLEAN' },
          text: { type: 'STRING' },
          origin: { type: 'STRING', enum: ['draft', 'bridge'] },
          draft_quote: { type: 'STRING' }
        },
        required: ['section', 'text', 'origin']
      }
    },
    related_posts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          label: { type: 'STRING', enum: ['이전글', '관련글'] },
          ref: { type: 'STRING' },
          after_paragraph: { type: 'INTEGER' }
        },
        required: ['label', 'ref', 'after_paragraph']
      }
    },
    images: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          kind: { type: 'STRING', enum: ['personal', 'explain'] },
          description: { type: 'STRING' },
          after_paragraph: { type: 'INTEGER' }
        },
        required: ['kind', 'description', 'after_paragraph']
      }
    },
    gaps: { type: 'ARRAY', items: { type: 'STRING' } },
    hashtags: { type: 'ARRAY', items: { type: 'STRING' } }
  },
  required: ['title', 'paragraphs', 'hashtags']
};

const GAP_MARK = '[✍️ 보충 필요';

// 메모 안의 "#태그"를 꼭 넣을 해시태그로 분리 (네이버처럼 "#금리 #재개발"로 쓰면 됨)
// 공백/줄 시작 뒤의 #만 태그로 본다 (C# 같은 단어 보호). 태그만 있던 줄은 메모에서 지운다.
export function splitMemoHashtags(memo) {
  const tags = [];
  const cleaned = String(memo || '').replace(/(^|[ \t\n,])#([^\s#.,!?()[\]{}"']{1,30})/g, (m, pre, tag) => {
    if (/^\d+$/.test(tag)) return m;            // "#1" 같은 숫자는 태그가 아님
    tags.push('#' + tag);
    return pre === ',' ? '' : pre;
  });
  const text = cleaned.split('\n').map(l => l.replace(/[ \t,]+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { memo: text, tags: [...new Set(tags)].join(' ') };
}

// 요청 정규화: 신규(title/memo/tags/news) + 구형(prompt 문자열) 모두 지원
// retry_missing: 화면의 [다시 만들기](메모 일부가 빠졌을 때 1회 수동) → 누락 방지 지시 한 줄 추가
export function readDraftRequest(body) {
  if (typeof body.memo === 'string' || typeof body.title === 'string') {
    const news = body.news && typeof body.news === 'object' ? body.news : null;
    const split = splitMemoHashtags(body.memo);
    return {
      title: String(body.title || '').trim(),
      memo: split.memo,
      tags: [String(body.tags || '').trim(), split.tags].filter(Boolean).join(' '),
      news: news && news.title ? {
        title: String(news.title || ''), summary: String(news.summary || ''), link: String(news.link || '')
      } : null,
      retryMissing: body.retry_missing === true
    };
  }
  // 구형: "[참고 뉴스]: ...\n[제목]: ...\n[초안]: ..."
  const p = String(body.prompt || '');
  const pick = (label) => (p.match(new RegExp(`\\[${label}\\]:\\s*([\\s\\S]*?)(?=\\n\\[[^\\]]+\\]:|$)`)) || [])[1]?.trim() || '';
  const newsTitle = pick('참고 뉴스');
  const split = splitMemoHashtags(pick('초안') || p);
  return {
    title: pick('제목'),
    memo: split.memo,
    tags: split.tags,
    news: newsTitle && newsTitle !== '없음' ? { title: newsTitle, summary: pick('참고 뉴스 요약'), link: '' } : null,
    retryMissing: body.retry_missing === true
  };
}

export const RETRY_MISSING_LINE = '지난번 정리에서 메모 일부가 빠졌습니다. 이번에는 메모의 모든 문단·일화·대사·숫자를 처음부터 끝까지 순서대로 빠짐없이 옮기세요.';

export function buildPrompt(req, styleSamples, candidates, bounds, profile = DEFAULT_PROFILE, habits = null, seriesPrev = null) {
  const { minChars, maxChars } = bounds;
  const keep90 = Math.round(req.memo.length * 0.9) <= minChars;   // 아주 긴 메모는 90%가 상한을 넘으므로 "상한에 가깝게"로 바꿔 말함
  const para = targetParagraphs(minChars, maxChars, profile && profile.recent_chars_per_paragraph);
  const samples = styleSamples.map((s, i) =>
    `<<문체 샘플 ${i + 1}${s.series ? ' (같은 연재의 직전 편)' : ''}: ${s.title}>>\n${(s.content_final || '').slice(0, s.max || 1200)}`).join('\n\n');
  const cands = candidates.map((c, i) => `P${i + 1}. ${c.title}`).join('\n') || '(없음)';

  return `당신은 블로거 "${blogName()}"(${blogId()})의 편집 보조입니다.
필자가 생각나는 대로 쓴 [초안]을, 필자가 평소 쓰는 블로그 글의 구조와 문체로 정리합니다.
당신은 글을 새로 쓰는 작가가 아니라, 필자의 생각을 정리하는 편집자입니다.

# 절대 규칙
1. [초안]${req.news ? '과 [참고 뉴스]' : ''}에 없는 사실, 수치, 날짜, 사례, 고유명사, 경험담을 새로 만들지 마세요.
2. 논리 전개상 필요한데 초안에 없는 내용은 지어내지 말고, 그 자리에 "[✍️ 보충 필요: 무엇을 쓰면 좋은지]"를 한 줄로 넣으세요. 같은 내용을 gaps 배열에도 넣으세요.
3. 각 문단의 origin:
   - "draft": 초안 내용을 다듬은 문단. draft_quote에 근거가 된 초안 원문을 **글자 그대로 복사**해 넣으세요(10~30자).
   - "bridge": 초안에 없는, 문단 연결이나 형식적인 도입·마무리 문장. 문단당 2문장 이하로 짧게.
4. 분량 보존: 메모의 일화·대사·숫자·생각·논점을 임의로 요약하거나 빠뜨리지 말 것. 겹치는 말만 자연스럽게 다듬고, ${keep90 ? '최소 메모 길이의 90% 이상을 유지하세요.' : '메모가 아주 길어 본문 상한에 가깝게 최대한 많이 담으세요.'}
   본문 전체 길이는 ${minChars}자 이상, ${maxChars}자 이하. 메모에 없는 내용으로 분량을 채우려고 늘리지 마세요.${req.retryMissing ? `
   ${RETRY_MISSING_LINE}` : ''}
5. 초안에 있는 필자의 주장과 결론을 바꾸거나 약하게 만들지 마세요.

# 구조 (필자의 3단 서사)
- intro: 필자의 개인 맥락으로 시작 (왜 이 글을 쓰게 됐는지)
- body: 초안의 근거와 경험${req.news ? ', 참고 뉴스의 내용' : ''}
- insight: 필자의 관점과 판단 ("개인적으로 ~")
- outro: 여러분에게 건네는 한두 줄
문단은 1~3문장의 짧은 호흡 문단으로 나누세요. 문단 수는 목표 글자 수(약 ${para.target}자) ÷ 필자의 최근 평균 문단당 글자 수(약 ${para.perParagraph}자) = 약 ${para.paragraphs}개 안팎.
문단 개수를 맞추려고 메모 내용을 줄이거나 합치지 마세요.

# 필자의 문체 기준 (과거 글 자동 분석)
${styleBaselineText(profile)}

# 서식 (필자가 네이버 블로그에서 쓰는 방식)
${formatRulesText(habits, maxChars)}

# 연결 글 (related_posts)
아래 후보 중 이 글과 실제로 관련 있는 것만 0~2개 고르고, ref에 번호(예: "P1")를 넣으세요.
after_paragraph는 그 링크를 넣을 문단 번호(0부터)입니다. 관련 없으면 빈 배열로 두세요.${seriesPrev ? `
같은 연재의 직전 글 「${decodeTitle(seriesPrev.title)}」은 도입 문단 뒤에 "이전글"로 자동으로 들어가니 고르지 마세요. 도입에서 "이전 글에서 ~" 처럼 이어 받으면 좋습니다.` : ''}
${cands}

# 해시태그
필자가 입력한 뷰 태그(${req.tags || '없음'})를 먼저 포함하고, 본문 핵심 키워드로 채워 **반드시 총 8~12개**.
hashtags 배열의 원소 하나에 태그 하나씩. "#"으로 시작, 띄어쓰기 없이. 예: ["#금리", "#재개발", "#분담금"]

# 제목
필자가 입력한 제목이 있으면 그대로 쓰고, 없으면 초안 내용으로 짓되 과장하지 마세요.

# 필자의 실제 글 (문체만 참고. 내용은 가져오지 마세요)
${samples || '(샘플 없음)'}
${req.news ? `
# [참고 뉴스]
제목: ${req.news.title}
요약: ${req.news.summary || '(없음)'}
` : ''}
# [필자가 입력한 제목]
${req.title || '(없음)'}

# [초안]
${req.memo}`;
}

// 모델이 ["#a','#b"] 처럼 한 문자열에 여러 태그를 넣는 경우가 있어 토큰 단위로 다시 분리
// - 사용자 입력: 공백/쉼표가 태그 구분자 ("#금리 재개발" → 2개)
// - 모델 출력: 원소 안의 쉼표·따옴표·'#'이 구분자, 공백은 태그 내부 띄어쓰기로 보고 제거 ("# 조합원 이야기" → #조합원이야기)
export function cleanHashtags(list, userTags) {
  const fromUser = String(userTags || '').split(/[\s,]+/);
  const fromModel = (Array.isArray(list) ? list : [list])
    .flatMap(t => String(t ?? '').split(/[,'"`\[\]()]+|(?=#)/));
  const all = [...fromUser, ...fromModel]
    .map(t => '#' + t.replace(/[#\s]+/g, ''))
    .filter(t => t.length > 1);
  return [...new Set(all)].slice(0, 12);
}

// 필자 글처럼 한 문장씩 줄바꿈 (평균 줄 길이 35자 기준선)
export function breakSentences(text) {
  return String(text)
    .split('\n')
    .map(line => line.replace(/([.?!](?:==|\*\*)?)\s+(?=\S)/g, '$1\n'))
    .join('\n');
}

// 생성 결과 검증 + 최종 텍스트 조립
export function assembleDraft(req, out, candidates, seriesPrev = null) {
  const sources = normalize([req.memo, req.news?.title, req.news?.summary].filter(Boolean).join(' ').replace(/==|\*\*/g, ''));

  const paragraphs = (Array.isArray(out.paragraphs) ? out.paragraphs : [])
    .filter(p => p && typeof p.text === 'string' && p.text.trim())
    .map(p => {
      let origin = p.origin === 'draft' ? 'draft' : 'bridge';
      const quote = normalize(String(p.draft_quote || '').replace(/==|\*\*/g, ''));
      // 인용이 초안에 실제로 없으면 AI 추가분으로 재분류
      if (origin === 'draft' && (quote.length < 4 || !sources.includes(quote))) origin = 'bridge';
      const text = breakSentences(keepMemoHighlights(p.text.trim(), req.memo)).split('\n')
        .map(l => fixMarks(l).replace(/^\s*#{1,6}\s+/, '').replace(/^\s*-{3,}\s*$/, ''))
        .join('\n').replace(/\n{3,}/g, '\n\n').trim();
      const heading = String(p.heading || '').replace(/==|\*\*|#|\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      return { section: p.section || 'body', text, origin, heading, divider: !!p.divider_before };
    })
    .filter(p => p.text);

  // 연결 글: 같은 연재의 직전 글은 도입 뒤 "이전글"로 고정, 나머지는 RAG 후보 안의 것만 (지어낸 링크 차단)
  const related = [];
  if (seriesPrev && seriesPrev.source_url) {
    related.push({ label: '이전글', title: decodeTitle(seriesPrev.title), url: seriesPrev.source_url, after_paragraph: 0, series: true });
  }
  for (const r of (Array.isArray(out.related_posts) ? out.related_posts : [])) {
    const idx = parseInt(String(r.ref || '').replace(/\D/g, ''), 10) - 1;
    const c = candidates[idx];
    if (!c || !c.source_url || related.some(x => x.url === c.source_url)) continue;
    const after = Math.min(Math.max(parseInt(r.after_paragraph, 10) || 0, 0), Math.max(paragraphs.length - 1, 0));
    related.push({ label: r.label === '이전글' ? '이전글' : '관련글', title: decodeTitle(c.title), url: c.source_url, after_paragraph: after });
    if (related.length >= (seriesPrev ? 3 : 2)) break;
  }

  // 이미지 자리: [🖼️ 사진: 설명] / [🖼️ 도표: 설명] (짤 추천은 2026-12-22 제거)
  const KIND_LABEL = { personal: '사진', explain: '도표' };
  const clean = (s, n) => String(s || '').replace(/[\[\]|\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const images = [];
  for (const im of (Array.isArray(out.images) ? out.images : [])) {
    const label = KIND_LABEL[im && im.kind];
    const desc = clean(im && im.description, 40);
    if (!label || !desc) continue;
    const after = Math.min(Math.max(parseInt(im.after_paragraph, 10) || 0, 0), Math.max(paragraphs.length - 1, 0));
    if (images.some(x => x.after_paragraph === after)) continue;
    images.push({ kind: im.kind, after_paragraph: after, line: `[🖼️ ${label}: ${desc}]` });
    if (images.length >= 5) break;
  }

  const hashtags = cleanHashtags(out.hashtags, req.tags);
  const title = req.title || String(out.title || '').trim();

  // 본문 표시: ---(구분선), ## 소제목, ==형광펜==, "이전글 : [제목](주소)" → 웹에서 네이버 서식으로 복사
  const blocks = [];
  paragraphs.forEach((p, i) => {
    if (p.divider && i > 0) blocks.push('---');
    if (p.heading) blocks.push(`## ${p.heading}`);
    blocks.push(p.text);
    images.filter(im => im.after_paragraph === i).forEach(im => blocks.push(im.line));
    related.filter(r => r.after_paragraph === i)
      .forEach(r => blocks.push(`${r.label} : [${r.title}](${r.url})`));
  });

  const bodyText = blocks.join('\n\n');
  const draft = [title, bodyText, hashtags.join(' ')].filter(Boolean).join('\n\n');

  const plainLen = (t) => t.replace(/==|\*\*/g, '').length;
  const totalChars = paragraphs.reduce((n, p) => n + plainLen(p.text), 0) || 1;
  const bridgeChars = paragraphs.filter(p => p.origin === 'bridge').reduce((n, p) => n + plainLen(p.text), 0);
  const gapCount = (draft.match(/\[✍️ 보충 필요/g) || []).length;

  return {
    draft,
    meta: {
      ai_ratio: Math.round((bridgeChars / totalChars) * 100) / 100,
      gap_count: gapCount,
      gaps: (Array.isArray(out.gaps) ? out.gaps : [])
        .map(g => String(g).replace(/^\s*\[?✍️?\s*보충 필요\s*:\s*/, '').replace(/\]\s*$/, '').trim())
        .filter(Boolean).slice(0, 8),
      hashtags,
      related_posts: related,
      paragraphs: paragraphs.map(p => ({ section: p.section, origin: p.origin, chars: plainLen(p.text) })),
      format: {
        highlights: (bodyText.match(/==[^=\n]+?==/g) || []).length,
        headings: paragraphs.filter(p => p.heading).length,
        dividers: blocks.filter(b => b === '---').length,
        images: images.length
      },
      body_chars: bodyText.length,
      memo_chars: req.memo.length
    }
  };
}

// 문체 샘플: 같은 연재 직전 편(있으면 1번) + 비슷한 과거 글 2편
export function pickStyleSamples(past, seriesSample) {
  const rest = (past || []).filter(p => !seriesSample || (p.id !== seriesSample.id && p.source_url !== seriesSample.source_url)).slice(0, 2);
  return seriesSample ? [seriesSample, ...rest] : rest;
}

export async function handleWebDraft(body, env, ctx) {
  const req = readDraftRequest(body);
  if (!req.memo) {
    return { status: 400, json: { error: '초안 메모가 비어 있습니다.' } };
  }

  const query = [req.title, req.memo, req.news?.title].filter(Boolean).join('\n');
  const [pastResult, profile, habits, archives, dates] = await Promise.all([
    searchPastInsights(query, 4, env).catch(() => []),
    getStyleProfile(env, ctx),
    getFormatHabits(ctx),
    req.title ? fetchArchiveTitles(env).catch(() => []) : [],
    req.title ? getPublishDates(ctx) : {}
  ]);
  const past = pastResult || [];
  const seriesPrev = findSeriesPrev(req.title, archives || [], dates || {});
  const seriesSample = seriesPrev ? await fetchSeriesSample(env, seriesPrev).catch(() => null) : null;

  const styleSamples = pickStyleSamples(past, seriesSample);
  const candidates = past.filter(p => p.source_url && (!seriesPrev || p.source_url !== seriesPrev.source_url));
  const bounds = lengthBounds(req.memo.length);
  const para = targetParagraphs(bounds.minChars, bounds.maxChars, profile && profile.recent_chars_per_paragraph);

  const { data: out, finishReason, usage } = await generateJson(
    buildPrompt(req, styleSamples, candidates, bounds, profile, habits, seriesPrev), SCHEMA, env, { withMeta: true });
  const tokens = usageSummary(usage);
  console.log('web_draft:', JSON.stringify({ memo_chars: req.memo.length, ...bounds, paragraphs: para.paragraphs, retry: req.retryMissing, finish_reason: finishReason, tokens }));
  const result = assembleDraft(req, out, candidates, seriesPrev);
  Object.assign(result.meta, {
    max_chars: bounds.maxChars,
    min_chars: bounds.minChars,
    target_paragraphs: para.paragraphs,
    series_sample: seriesSample ? decodeTitle(seriesSample.title) : null,
    retry_missing: req.retryMissing,
    finish_reason: finishReason,
    usage: tokens
  });
  return { status: 200, json: result };
}

export { GAP_MARK };
