// threads_draft: 발행한 블로그 글을 스레드(Threads)용 글로 바꿈 (기본: 이야기 1편 + 링크 1편, 선택: 3편 이내 타래)
// - 블로그 본문에 없는 내용은 만들지 않음
// - 게시물 하나 500자 이하 (스레드 제한). 블로그 링크는 마지막 게시물 끝에 프로그램이 붙임
import { generateJson, generateText, supabaseHeaders } from './lib.js';
import { isMetaLine, stripFormatMarks } from './style.js';
import { blogName } from './profile.js';
import { getPublishDates, publishedOf } from './published.js';
import { USER_SKILL_PROMPT } from './threads-skill-e.js';

// 지난 글 올리기: threads_queue (SQL 009)
export const THREADS_TYPES = new Set(['threads_queue_get', 'threads_queue_build', 'threads_mark']);
export const THREADS_KEY_TYPES = new Set(['threads_queue_build', 'threads_mark']);   // 작업 키 필요

async function sb(env, path, init = {}) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init, headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json', ...(init.headers || {}) }
  });
}

const LIMIT = 500;
// 스레드 변환 (2026-12-02 사용자 승인: A/B 실험의 'C' 방식 — work/dev/threads-ab.md)
//  - JSON 강제 없이 자유 글 + 구분자([1편]/[태그]/[사진]), temperature 0.85, 모델은 운영 flash 그대로
//  - 맨 앞에 '친구에게 썰 푸는' 문체 설명 + 지어낸 형식 예시(내용·숫자·표현은 가져오지 말라고 명시)
//  - 교훈은 목록으로 따로 붙이지 않고 이야기 속 대사·짧은 문장으로
//  - 기본 말투 반말(casual), 존댓말(polite) 선택 가능
//  - 형식: story_link(기본, 이야기 1편 + 링크 1편) / thread3(3편 이내 타래). 길이는 1편(타래면 편마다) 분량
const FORMATS = ['story_link', 'thread3'];
const STORY_CHARS = { short: '150~230자', normal: '250~350자', long: '350~430자' };
const THREAD_CHARS = { short: '각 편 120~180자, 2편', normal: '각 편 180~280자, 2~3편', long: '각 편 280~380자, 3편' };
const TONES = {
  casual: '반말. 친구한테 카톡으로 썰 푸는 말투 ("~했거든", "~더라", "~거야", "~잖아"). 가끔 "ㅋㅋ" 정도는 괜찮음',
  polite: '편한 존댓말. 친한 이웃에게 이야기하듯 ("~했거든요", "~더라고요", "~잖아요"). 딱딱한 "~습니다"체는 피함'
};
// 형식 예시: 지어낸 글. 형식·호흡만 보여 줌 (레퍼런스 문장을 베끼지 않음, 가족 이야기 없음)
const EXAMPLES = {
  casual: `[예시 — 지어낸 글, 형식만 참고]
3년 전에 같이 운동 시작한 친구가
이번에 마라톤 풀코스를 뛰었대.

나는 아직 5km에서 헉헉대는데 ㅋㅋ

축하한다고 밥 사면서 물어봤지.
어떻게 거기까지 갔냐고.

"기록 보지 마."
"비 와도 나가."
"힘들면 걷더라도 멈추지만 마."

그날 집에 와서
운동화 끈부터 다시 묶었다.`,
  polite: `[예시 — 지어낸 글, 형식만 참고]
작년엔 화분을 다섯 개나 죽였는데요,
올해는 하나도 안 죽였어요.

바뀐 건 딱 하나였어요.

꽃집 사장님이 그러시더라고요.
"물은 날짜 말고 흙 보고 주세요."
"햇빛보다 바람이 먼저예요."

그 말대로 했을 뿐인데
베란다가 정글이 됐네요.

오늘은 분갈이하는 날입니다.`
};
const LINK_LINE = {
  casual: '자세한 이야기는 블로그에 써 놨어 👇',
  polite: '자세한 이야기는 블로그에 정리해 두었어요 👇'
};

// 블로그 서식·이미지 자리·연결 글·해시태그 줄을 뺀 본문
function plainBody(body) {
  const lines = String(body || '').split('\n').filter(l => !isMetaLine(l) && !/^#\S/.test(l.trim()));
  return stripFormatMarks(lines.join('\n')).replace(/\[✍️[^\]]*\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

// 너무 긴 게시물은 문장 경계에서 나눔 (나누면 빈 줄이 사라지므로 넘을 때만)
function splitLong(text, max) {
  const out = [];
  let cur = '';
  for (const s of text.split(/(?<=[.!?。…~])\s+|\n+/)) {
    if (!s.trim()) continue;
    const next = cur ? `${cur}\n${s.trim()}` : s.trim();
    if (next.length <= max) { cur = next; continue; }
    if (cur) out.push(cur);
    cur = s.trim().slice(0, max);
  }
  if (cur) out.push(cur);
  return out;
}

// 원문에 없는 숫자 찾기 (지어낸 숫자 막기): 결과 글의 숫자가 원문에 그대로 있는지 확인
export function unknownNumbers(source, output) {
  const norm = (t) => String(t).replace(/(\d),(?=\d{3})/g, '$1');
  const src = norm(source).replace(/\s+/g, '');
  const found = norm(String(output).replace(/https?:\/\/\S+/g, '')).match(/\d+(?:\.\d+)?/g) || [];
  return [...new Set(found)].filter(n => !src.includes(n));
}

function buildPrompt({ title, text, tone, format, len, pastDate }) {
  const fmt = format === 'thread3'
    ? `[1편], [2편], [3편] (3편 이내, ${THREAD_CHARS[len]})으로 나눠 쓴다. 각 편은 장면 하나. 앞 편은 결과가 궁금해지는 순간에서 끊고, 다음 편은 원문의 장면이나 대사로 시작한다.`
    : `[1편] 하나에 이야기를 끝까지 담는다 (${STORY_CHARS[len]}). 블로그 링크 편은 프로그램이 따로 붙인다.`;
  const past = pastDate
    ? `\n- 이 글은 ${pastDate}에 쓴 지난 글이다. 앞부분에 "예전에 블로그에 썼던 이야기"라는 걸 자연스럽게 한 번 밝힌다. 시세·금리처럼 시점이 중요한 건 "그때는"으로.`
    : '';
  return `너는 블로거 "${blogName()}"가 쓴 블로그 글을, 스레드(Threads)에서 술술 읽히는 이야기로 다시 들려주는 사람이다.

# 이렇게 써 줘 (가장 중요)
- 말투: ${TONES[tone]}.
- 첫 줄 하나로 스크롤을 멈추게. 원문에 있는 '전과 후의 격차'나 '반전'을 원문 숫자와 함께.
- 정보를 요약하지 말고, 필자가 겪은 순간을 들려줘. 속마음은 짧게 한 줄씩. 원문에 필자가 스스로를 탓하거나 웃는 대목이 있으면 살려.
- 원문에 나온 조언·교훈은 목록으로 따로 빼지 말고 이야기 안에 넣어. 원문에서 누가 한 말이면 짧은 따옴표 대사로, 필자가 깨달은 거면 짧은 문장으로.
- 끝은 작고 구체적인 한 줄로. 거창한 결론, 자랑처럼 읽히는 말, "여러분도~" 같은 권유는 빼.
- 한 줄은 15~30자. 2~4줄마다 빈 줄. 이모지·해시태그·주소는 쓰지 마.
- ${fmt}${past}

${EXAMPLES[tone]}
(위 예시는 형식과 호흡만 보여 주는 지어낸 글이다. 예시의 소재·숫자·대사·표현은 절대 가져오지 마.)

# 사실 규칙 (어기면 안 됨)
- 숫자·사건·대사는 아래 [블로그 본문]에 있는 것만 쓴다. 없는 숫자·사건은 만들지 않는다. 숫자는 원문 표기 그대로 쓴다(줄여 쓰지 않기).
- 대사(따옴표)는 원문에 따옴표로 있는 말이나, 원문에 누가 했다고 적힌 말을 거의 그대로만. 원문의 설명 문장을 지어낸 대사로 바꾸지 않는다.
- 마무리 장면과 감정도 원문에 있는 것만. 원문에 마무리 장면이 없으면 원문의 마지막 생각을 짧게 쓴다. 원문에 없는 행동(창을 닫았다, 단톡방을 열었다 같은)을 지어내지 않는다.

# 출력 (이 모양 그대로, 다른 말 없이)
[1편]
(본문)
${format === 'thread3' ? '[2편]\n(본문)\n' : ''}[태그] 주제 태그 후보 하나 (10자 이내, # 없이)
[사진] 원문 사진 중 같이 올리면 좋을 장면 한 줄 (없으면 비움)

# [블로그 제목]
${title || '(없음)'}

# [블로그 본문]
${text}`;
}

function parseOut(raw) {
  const pick = (k) => ((raw.match(new RegExp(`\\[${k}\\][ \\t]*([^\\n]*)`)) || [])[1] || '').trim();
  const body = raw.replace(/\[(태그|사진)\][^\n]*/g, '');
  const posts = body.split(/\[\d+\s*편\]/)
    .map(s => s.replace(/https?:\/\/\S+/g, '').replace(/^#\S+$/gm, '').replace(/\n{3,}/g, '\n\n').trim())
    .filter(Boolean);
  return { posts: posts.slice(0, 3), tag: pick('태그').replace(/^#+/, '').slice(0, 30), image: pick('사진').slice(0, 100) };
}

// ---------- 실험용 숨은 형식 (2026-12-02, 사용자 승인 "가"): '끊는 이야기' D 방식 ----------
// 화면(index.html)에는 연결하지 않음. format: 'hook_link'(이야기 1편 + 약속 링크 편) / 'hook3'(3편 이내 타래 + 약속 링크 편)
// 첫 줄 훅 → 맥락 1~2줄 → 긴장 쌓기 → 결정적 순간 '직전'에서 끊기. 결말은 쓰지 않고 링크 편에서 '약속'만
// 응답에 hooks(첫 줄 후보 3개)·link_line(약속 문구)을 덧붙임. 기존 story_link·thread3은 그대로
const HOOK_FORMATS = ['hook_link', 'hook3'];
const HOOK_EXAMPLES = {
  casual: `[예시 — 지어낸 글, 형식만 참고]
[1편]
중고차 300만 원 깎아 준다던 딜러가
계약서 앞에서 말을 바꿨어.

첫 차 사려고 석 달 동안 매물만 보던 중이었거든.

시승까지 하고 도장만 찍으면 되는데
"아, 그 가격은 현금 조건이에요."

카드로 하면 다시 200만 원이 붙는대.
옆에서 친구가 내 팔을 툭 쳤어.

그때 딜러가 한마디를 더 하더라.
[링크] 그 한마디 듣고 계약서를 어떻게 했는지, 결국 얼마에 샀는지는 블로그에 👇`,
  polite: `[예시 — 지어낸 글, 형식만 참고]
[1편]
관리비가 한 달 만에 두 배가 됐어요.

이사 온 지 반년, 작은 빌라 2층에 살고 있거든요.

고지서를 들고 관리인 아저씨를 찾아갔더니
"그건 제 담당이 아니라서요."

같은 층 이웃집도 똑같이 올랐다길래
둘이서 관리 사무소 문을 두드렸어요.

그런데 거기서 받은 서류 한 장이
[링크] 그 서류에 뭐가 적혀 있었는지, 관리비가 어떻게 정리됐는지는 블로그에 적어 뒀어요 👇`
};
const HOOK_LINK_FALLBACK = { casual: '어떻게 됐는지는 블로그에 써 놨어 👇', polite: '어떻게 됐는지는 블로그에 정리해 두었어요 👇' };

function buildHookPrompt({ title, text, tone, format, len, pastDate }) {
  const fmt = format === 'hook3'
    ? `[1편], [2편], [3편] (3편 이내, ${THREAD_CHARS[len]})으로 나눠 쓴다. 각 편은 장면 하나이고, 각 편 끝은 다음이 궁금한 순간에서 끊는다. 마지막 편도 결말 '직전'에서 끊는다. 결말·해결은 어느 편에도 쓰지 않는다.`
    : `[1편] 하나 (${STORY_CHARS[len]}). 결말·해결은 쓰지 않고 결정적 순간 '직전'에서 끊는다.`;
  const past = pastDate
    ? `\n- 이 글은 ${pastDate}에 쓴 지난 글이다. 맥락 줄에서 "예전에 블로그에 썼던 이야기"라는 걸 자연스럽게 한 번 밝힌다. 시세·금리처럼 시점이 중요한 건 "그때는"으로.`
    : '';
  return `너는 블로거 "${blogName()}"가 쓴 블로그 글을, 스레드(Threads)에서 처음 보는 사람도 끝까지 읽고 블로그 링크를 누르고 싶어지게 다시 들려주는 사람이다.

# 구조 (이 순서대로, 가장 중요)
1. 첫 줄 훅: 스크롤을 멈추게 하는 한 줄. 원문에 있는 '전과 후의 격차'나 '반전'을 원문 숫자와 함께.
2. 맥락 1~2줄: 처음 보는 사람도 무슨 이야기인지 알게, 누가(필자) 어떤 상황이었는지. 원문에 있는 정보로만. 이 글의 [블로그 제목]에 연재 번호(ep3, 3편, 첫 번째 이야기 등)가 있으면 "재개발 이야기 3편째"처럼 짧게 밝힌다. 본문 속 '이전글'·'관련글' 줄에 있는 번호는 이 글의 번호가 아니므로 쓰지 않는다.
3. 긴장 쌓기: 필자가 겪은 장면·대사를 따라가며 "그래서 어떻게 됐는데?"가 커지게. 속마음은 짧게 한 줄씩.
4. 끊기: 결정적 순간 '직전'에서 멈춘다. 결말·해결·최종 결과(숫자 포함)·필자의 최종 결론이나 전략은 쓰지 않는다. 마지막 줄은 다음이 궁금해지게 걸쳐 둔다.
- 정보·뉴스형 글이면 '결말'은 필자의 판단·결론·전략이다. 본문에서는 무엇이 문제인지와 필자가 놀란 점까지만 쓰고, 판단은 남겨 둔다.
- ${fmt}${past}

# 링크 편 약속 ([링크] 칸)
- 블로그에서 무엇을 알 수 있는지 구체적으로 약속하는 1~2줄. 원문에 실제로 있는 결말·결론·핵심을 가리키되, 답 자체는 말하지 않는다.
- 원문의 구체적인 사람·물건·숫자를 넣으면 좋다. 끝에 👇 하나. 주소는 쓰지 마 (프로그램이 붙인다).

# 첫 줄 훅 후보 ([훅] 칸)
- 사용자가 고를 수 있게 첫 줄 후보 3개. 1번은 [1편]의 첫 줄과 같게. 셋은 서로 다른 각도로(숫자 격차 / 반전 / 대사).

# 말투와 모양
- 말투: ${TONES[tone]}.
- 원문의 조언·교훈은 목록으로 빼지 않는다.
- 한 줄은 15~30자. 2~4줄마다 빈 줄. 본문에 이모지·해시태그·주소는 쓰지 마.

${HOOK_EXAMPLES[tone]}
(위 예시는 형식과 호흡만 보여 주는 지어낸 글이다. 예시의 소재·숫자·대사·표현은 절대 가져오지 마.)

# 사실 규칙 (어기면 안 됨)
- 숫자·사건·대사는 아래 [블로그 본문]에 있는 것만 쓴다. 없는 숫자·사건은 만들지 않는다. 숫자는 원문 표기 그대로 쓴다(줄여 쓰지 않기).
- 대사(따옴표)는 원문에 따옴표로 있는 말이나, 원문에 누가 했다고 적힌 말을 거의 그대로만. 원문의 설명 문장을 지어낸 대사로 바꾸지 않는다.
- 장면·감정·행동도 원문에 있는 것만. 원문에 없는 행동(창을 닫았다, 단톡방을 열었다 같은)을 지어내지 않는다.
- 링크 편에서 약속하는 결말·결론도 원문에 실제로 있는 것만. 원문에 없는 반전을 암시하지 않는다.
- 필자 가족에 대한 정보는 원문에 나온 만큼만 쓴다. 새로 덧붙이지 않는다.

# 출력 (이 모양 그대로, 다른 말 없이)
[훅]
1) (후보 1)
2) (후보 2)
3) (후보 3)
[1편]
(본문)
${format === 'hook3' ? '[2편]\n(본문)\n' : ''}[링크] (약속 1~2줄)
[태그] 주제 태그 후보 하나 (10자 이내, # 없이)
[사진] 원문 사진 중 같이 올리면 좋을 장면 한 줄 (없으면 비움)

# [블로그 제목]
${title || '(없음)'}

# [블로그 본문]
${text}`;
}

function parseHookOut(raw) {
  // [태그]·[사진] 값이 칸 이름 다음 줄에 올 때도 읽고, 본문에서 빼냄
  const META = /\[(태그|사진)\][ \t]*(?:\n(?!\s*\[)[ \t]*)?([^\n]*)/g;
  const line = (k) => (([...raw.matchAll(META)].find(m => m[1] === k) || [])[2] || '').trim();
  const hookBlock = (raw.match(/\[훅\]([\s\S]*?)(?=\[\d+\s*편\])/) || [])[1] || '';
  const hooks = hookBlock.split('\n').map(l => l.replace(/^\s*\d+[).]\s*/, '').trim()).filter(Boolean).slice(0, 3);
  const link = ((raw.match(/\[링크\]([\s\S]*?)(?=\[(태그|사진)\]|$)/) || [])[1] || '').replace(/https?:\/\/\S+/g, '')
    .split('\n').map(l => l.trim()).filter(Boolean).slice(0, 2).join('\n').slice(0, 200);
  const body = raw.replace(/\[훅\][\s\S]*?(?=\[\d+\s*편\])/, '').replace(/\[링크\][\s\S]*?(?=\[(태그|사진)\]|$)/, '').replace(META, '');
  const posts = body.split(/\[\d+\s*편\]/)
    .map(s => s.replace(/https?:\/\/\S+/g, '').replace(/^#\S+$/gm, '').replace(/\n{3,}/g, '\n\n').trim())
    .filter(Boolean);
  return { posts: posts.slice(0, 3), hooks, link, tag: line('태그').replace(/^#+/, '').slice(0, 30), image: line('사진').slice(0, 100) };
}

async function hookDraft({ title, text, url, tone, format, len, pastDate }, env) {
  const out = parseHookOut(await generateText(buildHookPrompt({ title, text, tone, format, len, pastDate }), env, { temperature: 0.85 }));
  if (!out.posts.length) throw new Error('스레드 글을 만들지 못했습니다. 다시 시도해 주세요.');
  const linkLine = out.link || HOOK_LINK_FALLBACK[tone];
  let posts = format === 'hook_link' ? [out.posts.join('\n\n')] : out.posts.slice();
  posts = posts.flatMap(p => p.length > LIMIT ? splitLong(p, LIMIT) : [p]);
  if (url) posts.push(`${linkLine}\n${url}`);
  if (format === 'hook3') {
    posts = posts.slice(0, 4);
    if (posts.length > 1) posts = posts.map((p, i) => `${p}\n\n${i + 1}/${posts.length}`);
  }
  return {
    status: 200,
    json: {
      posts: posts.map(p => ({ text: p, chars: [...p].length })),
      limit: LIMIT,
      tone, format, length: len,
      has_link: !!url,
      blog_url: url,
      title,
      past_date: pastDate || null,
      topic_tag: out.tag,
      unknown_numbers: unknownNumbers(`${title}\n${text}`, [out.posts.join('\n'), out.link, out.hooks.join('\n')].join('\n')),
      image_hint: out.image,
      hooks: out.hooks,
      link_line: out.link
    }
  };
}

// ---------- 실험용 숨은 형식 2 (2026-12-03, 사용자 승인 "실험 맡기기"): 3안 비교 E·F ----------
// 화면에는 연결하지 않음 (기본값은 hook_link 그대로). 결과: work/dev/threads-hook-abc.md
//  - user_skill (E): 사용자 제미나이 스킬 프롬프트 원문 그대로 + 입력(제목·본문)만 덧붙임. 말투는 프롬프트가 정함(해요체)
//  - hook_plus (F): D(hook_link) + E의 장점 4가지 (핵심 하나는 공개, 마지막 줄 질문, 관점별 훅 6개·★ 2개, 금지 표현)
//  - 2026-12-08 사용자 결정 "가" (work/dev/threads-f-checklist-ref.md): 필자 감정 표현·과장 허용, 해결책은 ✔️ 3줄 이내,
//    마지막 질문은 독자의 방법·경험·꿀팁, 훅 6개 중 1개는 '고백+질문'형, 원문에 없는 숫자·기간·장소·앱·사건은 쓰지 않고 [점검]에 제안만
const VARIANT_FORMATS = ['user_skill', 'hook_plus'];
const BANNED_PHRASES = `- 훈계·설명조: "~해야 합니다", "~하는 것이 중요합니다", "~에 대해 알아보겠습니다", "~할 필요가 있습니다"
- 낚시성 단어: "충격", "대박", "무조건", "100%", 느낌표 여러 개(!!, !?)
- AI 번역투·상투적 접속사: "결론적으로", "요약하자면", "흥미로운 점은", "다양한 ~", "~할 수 있습니다" 반복, 주어가 불분명한 영어식 피동문
- 단, 원문 속 누군가의 말을 따옴표로 옮길 때는 원문 표현 그대로 둔다`;

function buildHookPlusPrompt({ title, text, tone, len, pastDate }) {
  const past = pastDate
    ? `\n- 이 글은 ${pastDate}에 쓴 지난 글이다. 맥락 줄에서 "예전에 블로그에 썼던 이야기"라는 걸 자연스럽게 한 번 밝힌다. 시세·금리처럼 시점이 중요한 건 "그때는"으로.`
    : '';
  return `너는 블로거 "${blogName()}"가 쓴 블로그 글을, 스레드(Threads)에서 처음 보는 사람도 끝까지 읽고 블로그 링크를 누르고 싶어지게 다시 들려주는 사람이다.

# 구조 (이 순서대로, 가장 중요)
1. 첫 줄 훅: 스크롤을 멈추게 하는 한 줄. 원문에 있는 '전과 후의 격차'나 '반전'을 원문 숫자와 함께.
2. 맥락 1~2줄: 처음 보는 사람도 무슨 이야기인지 알게, 누가(필자) 어떤 상황이었는지. 원문에 있는 정보로만. 이 글의 [블로그 제목]에 연재 번호(ep3, 3편, 첫 번째 이야기 등)가 있으면 "재개발 이야기 3편째"처럼 짧게 밝힌다. 본문 속 '이전글'·'관련글' 줄에 있는 번호는 이 글의 번호가 아니므로 쓰지 않는다.
3. 긴장 쌓기: 필자가 겪은 장면·대사를 따라가며 "그래서 어떻게 됐는데?"가 커지게. 속마음은 짧게 한 줄씩.
4. 핵심 하나는 온전히 공개: 이 글만 읽어도 얻는 게 있게 한다.
   - 원문이 해결책·방법·기능을 말하면, 그 핵심을 "✔️"로 시작하는 줄 3줄 이내로 요약한다 (한 줄에 하나, 짧게). 바뀐 뒤의 안도감·편해진 점을 한 줄 덧붙여도 된다(원문에 있는 만큼).
   - 해결책이 없는 이야기 글이면 ✔️ 없이, 그 상황에서 필자가 깨달은 점·판단 기준 하나를 숨기지 않고 말한다.
5. 나머지는 블로그에 남기기: 결말·최종 결과(숫자 포함)·✔️ 요약보다 자세한 방법과 과정·나머지 근거는 쓰지 않는다. 그게 링크를 누를 이유다.
6. 마지막 줄은 독자에게 묻는 질문 한 줄로 끝낸다. 독자가 자기 방법·경험·꿀팁을 댓글로 쉽게 적을 수 있는 질문이어야 한다 (예: "다들 이럴 때 어떻게 수습하세요?", "나만의 백업 방법 있으세요?"). 예/아니요로 끝나는 질문보다 "어떻게"를 묻는다. 그 바로 윗줄에 "자세한 건 댓글 링크에"처럼 원문이 댓글에 있다는 짧은 안내 한 줄은 넣어도 된다. 질문 줄 뒤에는 아무것도 쓰지 않는다.
- 정보·뉴스형 글이면 '결말'은 필자의 최종 판단·전략이다. 문제와 필자가 놀란 점, 핵심 기준 하나까지만 쓰고 나머지 판단은 남겨 둔다.
- [1편] 하나 (${STORY_CHARS[len]}).${past}

# 링크 편 약속 ([링크] 칸)
- 블로그에서 무엇을 알 수 있는지 구체적으로 약속하는 1~2줄. 본문에서 남겨 둔 결말·나머지 근거·세부 방법을 가리키되, 답 자체는 말하지 않는다.
- 원문의 구체적인 사람·물건·숫자를 넣으면 좋다. 끝에 👇 하나. 주소는 쓰지 마 (프로그램이 붙인다).

# 첫 줄 훅 후보 ([훅] 칸)
- 이 글을 읽을 만한, 입장이 서로 다른 독자 관점 3가지를 원문 주제에 맞게 정한다. 관점마다 첫 줄 후보 2개씩, 모두 6개. 하나에 35자 이내.
- 후보 1번은 [1편]의 첫 줄과 같게.
- 6개 중 1개(1번이 아닌 것)는 '고백+질문'형: 필자가 겪은 불편을 털어놓으며 같은 처지의 독자에게 묻는다 (예: "~하시는 분들, 이거 저만 당해본 건가요?", "~하는 거 저만 그런가요?").
- A/B 시험에 추천하는 후보 2개에 ★를 붙이고, 고른 이유를 한 줄씩 적는다.
- 상식 파괴·손실 회피·숫자·공감·역발상 질문은 참고만 하고, 독자 관점에서 나온 자연스러운 표현을 우선한다.

# 말투와 모양
- 말투: ${TONES[tone]}.
- 필자 자신의 감정은 생생하게 과장해도 된다 (예: "모니터 부술 뻔했다", "심장이 쫄깃", "타격 0"). 첫 줄 훅과 본문 모두. 단, 사건·사실은 원문 그대로.
- 기능을 짧게 말할 때 조건(작업 키가 있어야 한다 같은)은 빼도 된다. 하지만 원문에 없는 기능이나 동작을 있는 것처럼 쓰지 않는다.
- ✔️ 줄 말고는 원문의 조언·교훈을 목록으로 빼지 않는다.
- 한 줄은 15~30자. 2~4줄마다 빈 줄. 본문에 해시태그·주소는 쓰지 마. 이모지는 ✔️ 말고 1개까지.

# 쓰지 않는 표현
${BANNED_PHRASES}

${HOOK_EXAMPLES[tone]}
(위 예시는 형식과 호흡만 보여 주는 지어낸 글이다. 예시의 소재·숫자·대사·표현은 절대 가져오지 마. 예시와 달리 이번 글은 핵심 하나를 공개하고 질문으로 끝낸다.)

# 사실 규칙 (어기면 안 됨)
- 숫자·사건·대사는 아래 [블로그 본문]에 있는 것만 쓴다. 없는 숫자·사건은 만들지 않는다. 숫자는 원문 표기 그대로 쓴다(줄여 쓰지 않기).
- 원문에 없는 숫자·걸린 시간·장소·앱·기기 이름·사건은 쓰지 않는다 (원문에 시간이 없으면 "몇 시간 동안" 같은 말, 원문에 앱 이름이 없으면 "OO 앱으로" 같은 말을 만들지 않는다). 넣으면 더 생생해질 것 같으면 [점검] 칸에 필자가 직접 채울 제안으로만 적는다.
- 대사(따옴표)는 원문에 따옴표로 있는 말이나, 원문에 누가 했다고 적힌 말을 거의 그대로만. 원문의 설명 문장을 지어낸 대사로 바꾸지 않는다.
- 장면·행동은 원문에 있는 것만. 원문에 없는 행동(창을 닫았다, 단톡방을 열었다 같은)이나 현장 장면을 지어내지 않는다.
- 시간 순서는 원문 본문 순서대로. 사진 설명·캡션의 시간은 본문 흐름에 섞지 않는다.
- 다른 사람의 말·태도의 세기는 원문 그대로 ("꺼려했다"를 "반대했다"로 바꾸지 않는다). 과장해도 되는 건 필자 자신의 감정뿐이다.
- 링크 편에서 약속하는 결말·결론도 원문에 실제로 있는 것만. "뜻밖의", "머릿속을 스친" 같은 원문에 없는 반전·연출을 암시하지 않는다.
- 마지막 질문은 독자에게 묻는 말이다. 질문 안에 원문에 없는 사실을 넣지 않는다.
- 필자 가족에 대한 정보는 원문에 나온 만큼만 쓴다. 새로 덧붙이지 않는다.

# 출력 (이 모양 그대로, 다른 말 없이)
[훅]
관점 1: (관점 이름)
1) (후보)
2) (후보)
관점 2: (관점 이름)
3) (후보)
4) (후보)
관점 3: (관점 이름)
5) (후보)
6) (후보)
★ (번호) (고른 이유 한 줄)
★ (번호) (고른 이유 한 줄)
[1편]
(본문)
[링크] (약속 1~2줄)
[태그] 주제 태그 후보 하나 (10자 이내, # 없이)
[사진] 원문 사진 중 같이 올리면 좋을 장면 한 줄 (없으면 비움)
[점검] 원문에 빠져 있어 쓰지 않았지만, 필자가 직접 보태면 더 생생해질 것 1~2줄. 한 줄은 20자 안팎의 짧은 명사형으로 (예: "걸린 시간", "쓰던 앱 이름"). 없으면 비움

# [블로그 제목]
${title || '(없음)'}

# [블로그 본문]
${text}`;
}

// 훅 칸: "관점 n: 이름" / "n) 후보" / "★ n 이유" 줄을 읽음. hooks는 문자열 배열(화면 호환), 추천은 hook_picks로 따로
function parseHookLines(block) {
  const hooks = [], perspectives = [], picks = [];
  let persp = '';
  // 모델마다 모양이 달라서 넓게 읽음: "* 관점 1: …" / "  - 후보 ★ (이유)" / "1) 후보" / "★ 3 이유" / "선정 이유: …"
  const REASON = /^(?:[(\[]\s*)?(?:★\s*)?(?:A\/B\s*)?(?:추천\s*|선정\s*)?이유\s*[:：]\s*/;
  for (const raw of String(block).split('\n')) {
    const l = raw.replace(/\*\*/g, '').replace(/^[\s*\-•·>]+/, '').trim();
    if (!l) continue;
    const pm = l.match(/^[\[(]?(?:독자\s*)?관점\s*\d*\s*[\]):：.]?\s*(.*)$/);
    if (pm) { persp = pm[1].replace(/^[-–—]\s*/, '').trim(); perspectives.push(persp); continue; }
    const star = l.match(/^★\s*(?:후보\s*)?\(?(\d+)\)?(?:번)?[).:]?\s*(.*)$/);
    if (star) { picks.push({ index: Number(star[1]) - 1, reason: star[2].replace(/^[-–—:]\s*/, '').replace(REASON, '').trim() }); continue; }
    if (REASON.test(l)) { const last = picks[picks.length - 1]; if (last && !last.reason) last.reason = l.replace(REASON, '').replace(/[)\]]$/, '').trim(); continue; }
    if (/^(?:A\/B|추천|★\s*$)/.test(l) && !/[가-힣]{6,}/.test(l.replace(/A\/B|테스트|추천|후보|★/g, ''))) continue;   // "A/B 추천" 같은 제목 줄
    const hm = l.match(/^(?:(\d+)[).]\s*)?(.+)$/);
    if (hm) {
      let h = hm[2].trim(), starred = false;
      if (/^★/.test(h)) { h = h.replace(/^★\s*/, ''); starred = true; }
      if (/★/.test(h)) { starred = true; }
      // "후보 ★ (이유: ...)" 처럼 한 줄에 붙은 경우
      const inline = h.match(/^(.*?)\s*★\s*(.*)$/);
      if (inline) { h = inline[1].trim(); picks.push({ index: hooks.length, reason: inline[2].replace(/^[(\[]\s*/, '').replace(REASON, '').replace(/[)\]]$/, '').trim() }); }
      else if (starred) picks.push({ index: hooks.length, reason: '' });
      // 끝에 붙은 글자 수 표시 "(35자)" 는 뺌
      // 앞뒤를 감싼 따옴표만 뺌 (대사로 시작하는 후보의 따옴표 한쪽만 지우지 않게)
      h = h.replace(/\s*[(（]\s*(?:공백\s*포함\s*)?\d+\s*자\s*[)）]\s*$/, '').trim();
      if (/^["“][^"“”]*["”]$/.test(h)) h = h.slice(1, -1).trim();
      hooks.push({ text: h, perspective: persp });
    }
  }
  const seen = new Set();
  const hookPicks = picks.filter(p => hooks[p.index] && !seen.has(p.index) && seen.add(p.index))
    .slice(0, 2).map(p => ({ index: p.index, hook: hooks[p.index].text, reason: p.reason.replace(/^[(（]\s*([\s\S]*?)\s*[)）]$/, '$1').trim() }));
  return { hooks: hooks.slice(0, 6).map(h => h.text), hook_perspectives: hooks.slice(0, 6).map(h => h.perspective), hook_picks: hookPicks, perspectives };
}

function parseHookPlusOut(raw) {
  // [점검] 칸은 먼저 떼어 냄 (본문·링크·사진 칸에 섞이지 않게)
  const CHECK = /\[점검\][ \t]*([\s\S]*?)(?=\n[ \t]*\[(?:훅|\d+\s*편|링크|태그|사진)\]|$)/;
  const memo = ((String(raw).match(CHECK) || [])[1] || '').replace(/^\s*\(?\s*(?:없음|비움)\s*\)?\s*$/gm, '')
    .split('\n').map(l => l.replace(/^[\s\-•·*]+/, '').trim()).filter(Boolean).slice(0, 3).join('\n').slice(0, 300);
  raw = String(raw).replace(CHECK, '');
  const base = parseHookOut(raw);
  const hookBlock = (raw.match(/\[훅\]([\s\S]*?)(?=\[\d+\s*편\])/) || [])[1] || '';
  return { ...base, ...parseHookLines(hookBlock), memo };
}

// F: ✔️ 요약은 3줄까지 (넘치면 뒤의 ✔️ 줄을 뺌). 원문의 사진 자리 표시 줄("[이미지 : …]", "[🖼️ 사진: …]")은 뺌
function capCheckLines(t, max = 3) {
  let n = 0;
  return String(t).split('\n')
    .filter(l => !/^\s*\[[^\]\n]*(?:이미지|사진|image)[^\]\n]*\]\s*$/i.test(l))
    .filter(l => !/^\s*✔/.test(l) || ++n <= max).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// E안 출력: [훅 후보 6개] / [1번 타래] / [2번 타래] / [점검 메모]
function parseUserSkillOut(raw) {
  const text = String(raw).replace(/\r/g, '');
  const block = (name) => {
    const re = new RegExp(`\\[${name}\\]([\\s\\S]*?)(?=\\n\\s*\\[(훅 후보 6개|1번 타래|2번 타래|점검 메모)\\]|$)`);
    return ((text.match(re) || [])[1] || '').replace(/^\s*\(.*?\)\s*$/m, '').trim();
  };
  const clean = (s) => s.replace(/^```\w*\n?|```$/gm, '').replace(/^\s*(?:---+|\*\*\*+)\s*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return { hookBlock: clean(block('훅 후보 6개')), post1: clean(block('1번 타래')), post2: clean(block('2번 타래')), memo: clean(block('점검 메모')) };
}

// F: 독자에게 묻는 질문은 1편의 맨 마지막 줄 (3안 비교 5번: 질문 뒤에 "댓글 링크" 안내가 붙은 경우가 있었음)
// 마지막 문단 안에서 질문 줄이 마지막이 아니면 맨 끝으로 옮김
function questionLast(t) {
  const lines = String(t).replace(/\s+$/, '').split('\n');
  const last = lines.length - 1;
  const isQ = (l) => /[?？]\s*$/.test(l.trim());
  if (last < 1 || isQ(lines[last])) return lines.join('\n');
  for (let i = last - 1; i >= 0 && lines[i].trim(); i--) {
    if (isQ(lines[i])) { const q = lines.splice(i, 1)[0]; lines.push(q); break; }
  }
  return lines.join('\n');
}

async function variantDraft({ title, text, url, tone, format, len, pastDate }, env) {
  let post1, linkPost, hookInfo, tag = '', image = '', memo = null, linkLine = null, hookBlock = null;
  if (format === 'user_skill') {
    const prompt = `${USER_SKILL_PROMPT}\n\n[블로그 제목]\n${title || '(없음)'}\n\n[블로그 본문]\n${text}`;
    const out = parseUserSkillOut(await generateText(prompt, env, { temperature: 0.85 }));
    if (!out.post1) throw new Error('스레드 글을 만들지 못했습니다. 다시 시도해 주세요.');
    post1 = out.post1;
    hookInfo = parseHookLines(out.hookBlock);
    hookBlock = out.hookBlock || null;   // E안 훅 칸 원문 (형식이 자유라 그대로도 돌려줌)
    memo = out.memo || null;
    linkLine = out.post2.replace(/\[블로그 링크\]/g, '').replace(/https?:\/\/\S+/g, '').trim() || null;
    if (out.post2) linkPost = /\[블로그 링크\]/.test(out.post2) ? out.post2.replace(/\[블로그 링크\]/g, url || '').trim() : `${out.post2}${url ? `\n${url}` : ''}`;
    else if (url) linkPost = url;
  } else {
    const out = parseHookPlusOut(await generateText(buildHookPlusPrompt({ title, text, tone, len, pastDate }), env, { temperature: 0.85 }));
    if (!out.posts.length) throw new Error('스레드 글을 만들지 못했습니다. 다시 시도해 주세요.');
    post1 = questionLast(capCheckLines(out.posts.join('\n\n')));
    hookInfo = out;
    memo = out.memo || null;
    tag = out.tag; image = out.image;
    linkLine = out.link || HOOK_LINK_FALLBACK[tone];
    if (url) linkPost = `${linkLine}\n${url}`;
  }
  let posts = post1.length > LIMIT ? splitLong(post1, LIMIT) : [post1];
  if (linkPost) posts.push(linkPost);
  return {
    status: 200,
    json: {
      posts: posts.map(p => ({ text: p, chars: [...p].length })),
      limit: LIMIT,
      tone: format === 'user_skill' ? 'skill' : tone, format, length: len,
      has_link: !!url,
      blog_url: url,
      title,
      past_date: pastDate || null,
      topic_tag: tag,
      unknown_numbers: unknownNumbers(`${title}\n${text}`, [post1, linkLine || '', hookInfo.hooks.join('\n')].join('\n')),
      image_hint: image,
      hooks: hookInfo.hooks,
      hook_picks: hookInfo.hook_picks,
      hook_perspectives: hookInfo.hook_perspectives,
      link_line: linkLine,
      check_memo: memo,
      hook_block: hookBlock
    }
  };
}

export async function handleThreadsDraft(body, env, ctx) {
  let title = String(body.title || '').trim().slice(0, 200);
  let raw = body.body;
  let url = /^https?:\/\/\S+$/.test(String(body.blog_url || '').trim()) ? String(body.blog_url).trim().slice(0, 300) : '';
  let pastDate = '';
  // 지난 글: DB에 있는 본문·주소·발행일로
  const postId = Number(body.post_id);
  if (Number.isInteger(postId) && postId > 0) {
    const res = await sb(env, `my_insights?select=id,title,content_final,source_url,created_at&id=eq.${postId}`);
    const row = res.ok ? (await res.json())[0] : null;
    if (!row) return { status: 404, json: { error: '글을 찾을 수 없습니다.' } };
    title = String(row.title || '').slice(0, 200);
    raw = row.content_final || '';
    url = row.source_url || url;
    pastDate = publishedOf(row, await getPublishDates(ctx)) || String(row.created_at || '').slice(0, 10);
  }
  const text = plainBody(raw).slice(0, 12000);
  const tone = TONES[body.tone] ? body.tone : 'casual';
  const len = ['short', 'normal', 'long'].includes(body.length) ? body.length : 'normal';
  const format = FORMATS.includes(body.format) || HOOK_FORMATS.includes(body.format) || VARIANT_FORMATS.includes(body.format) ? body.format : 'story_link';
  if (text.length < 50) return { status: 400, json: { error: '스레드로 바꿀 블로그 본문이 너무 짧습니다 (50자 이상).' } };
  // 한 달 안에 쓴 글은 "지난 글" 말머리 없이
  if (pastDate && (Date.now() - Date.parse(pastDate)) / 864e5 < 30) pastDate = '';
  if (HOOK_FORMATS.includes(format)) return hookDraft({ title, text, url, tone, format, len, pastDate }, env);
  if (VARIANT_FORMATS.includes(format)) return variantDraft({ title, text, url, tone, format, len, pastDate }, env);

  const out = parseOut(await generateText(buildPrompt({ title, text, tone, format, len, pastDate }), env, { temperature: 0.85 }));
  let story = out.posts;
  if (!story.length) throw new Error('스레드 글을 만들지 못했습니다. 다시 시도해 주세요.');
  if (format === 'story_link') story = [story.join('\n\n')];

  let posts;
  if (format === 'story_link') {
    posts = story[0].length > LIMIT ? splitLong(story[0], LIMIT) : [story[0]];
    if (url) posts.push(`${LINK_LINE[tone]}\n${url}`);
  } else {
    posts = story.flatMap(p => p.length > LIMIT ? splitLong(p, LIMIT) : [p]);
    const last = posts.length - 1;
    const tail = url ? `\n\n전체 글은 블로그에서 👉 ${url}` : '';
    if ((posts[last] + tail).length > LIMIT - 8) posts.push(tail.trim());
    else posts[last] += tail;
    posts = posts.slice(0, 4);
    // 타래 표시 1/3 (프로그램이 붙임)
    if (posts.length > 1) posts = posts.map((p, i) => `${p}\n\n${i + 1}/${posts.length}`);
  }

  return {
    status: 200,
    json: {
      posts: posts.map(p => ({ text: p, chars: [...p].length })),
      limit: LIMIT,
      tone, format, length: len,
      has_link: !!url,
      blog_url: url,
      title,
      past_date: pastDate || null,
      topic_tag: out.tag,
      unknown_numbers: unknownNumbers(`${title}\n${text}`, story.join('\n')),
      image_hint: out.image
    }
  };
}

// ---------- 지난 글 올리기 순서 ----------
const BUCKETS = ['evergreen', 'series', 'dated'];
const QUEUE_SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      id: { type: 'INTEGER' },
      bucket: { type: 'STRING', enum: BUCKETS },
      series: { type: 'STRING' },
      priority: { type: 'INTEGER' },
      reason: { type: 'STRING' }
    },
    required: ['id', 'bucket', 'priority']
  }
};

// 표가 정말 없을 때만 '표 없음' (예전에는 오류 글에 'threads_queue'만 있어도 표 없음으로 말해 진짜 원인이 가려졌음)
async function tableMissing(res) {
  if (res.ok) return false;
  if (res.status === 404) return true;
  const t = await res.clone().text();
  return /PGRST205|42P01/.test(t);
}
async function failText(res) {
  return `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
}

export async function handleThreadsQueue(body, env, ctx) {
  if (body.type === 'threads_queue_get') {
    const res = await sb(env, 'threads_queue?select=post_id,bucket,series,priority,reason,posted_at&limit=2000');
    if (await tableMissing(res)) return { status: 200, json: { ready: false, queue: [] } };
    if (!res.ok) throw new Error(`스레드 기록을 읽지 못했습니다 (${await failText(res)})`);
    return { status: 200, json: { ready: true, queue: await res.json() } };
  }

  if (body.type === 'threads_mark') {
    const id = Number(body.post_id);
    if (!Number.isInteger(id) || id <= 0) return { status: 400, json: { error: 'post_id가 필요합니다.' } };
    const row = { post_id: id, posted_at: body.posted === false ? null : new Date().toISOString(), updated_at: new Date().toISOString() };
    const res = await sb(env, 'threads_queue?on_conflict=post_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: JSON.stringify(row) });
    if (await tableMissing(res)) return { status: 503, json: { error: '스레드 기록 표가 아직 없습니다 (SQL 009 실행 필요).', code: 'table_missing' } };
    if (!res.ok) throw new Error(`올림 표시 저장 실패 (${await failText(res)})`);
    const mark = (await res.json())[0];
    if (!mark) throw new Error('올림 표시가 저장되지 않았습니다 (응답이 비어 있음).');
    return { status: 200, json: { mark } };
  }

  // threads_queue_build: 아직 분류하지 않은 글(또는 rebuild면 전부)을 AI가 한 번에 분류
  const [qRes, pRes, dRes, dates] = await Promise.all([
    sb(env, 'threads_queue?select=post_id,bucket&limit=2000'),
    sb(env, 'my_insights?select=id,title,source_url,created_at&limit=1000'),
    sb(env, 'post_digests?select=post_id,summary&limit=2000'),
    getPublishDates(ctx)
  ]);
  if (await tableMissing(qRes)) return { status: 503, json: { error: '스레드 기록 표가 아직 없습니다 (SQL 009 실행 필요).', code: 'table_missing' } };
  const done = new Set((await qRes.json()).filter(r => r.bucket).map(r => r.post_id));
  const digests = new Map((dRes.ok ? await dRes.json() : []).map(d => [d.post_id, d.summary]));
  const posts = (pRes.ok ? await pRes.json() : [])
    .filter(p => p.source_url && (body.rebuild || !done.has(p.id)))
    .map(p => ({ id: p.id, title: p.title, date: publishedOf(p, dates) || String(p.created_at).slice(0, 10), summary: String(digests.get(p.id) || '').slice(0, 160) }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 150);
  if (!posts.length) return { status: 200, json: { classified: 0 } };

  const today = new Date().toISOString().slice(0, 10);
  const prompt = `블로그 지난 글들을 스레드(Threads)에 하루 한 편씩 다시 소개하려고 합니다. 오늘은 ${today}입니다.
각 글을 아래 셋 중 하나로 분류하고, 먼저 올릴 순서를 정해 주세요.

- evergreen: 지금 읽어도 의미 있는 글 (경험담, 정리 글, 전략, 후기, 개인 이야기)
- series: 같은 주제가 여러 편으로 이어지는 연재의 한 편 (제목에 "#1", "1편", "마무리", 같은 이야기의 연속 등). series에 연재 이름을 짧게
- dated: 그날의 뉴스·시세·지수 반응처럼 시점이 지나 지금 올리면 오해를 줄 수 있는 글

priority: 1(가장 먼저 올리면 좋은 글, 반응이 좋을 만한 강한 이야기) ~ 5(나중에). dated는 대부분 4~5.
reason: 15자 이내 이유.
모든 글에 대해 하나씩, id를 그대로 써서 JSON 배열로만 답하세요.

# 글 목록 (id | 발행일 | 제목 | 요약)
${posts.map(p => `${p.id} | ${p.date} | ${p.title} | ${p.summary}`).join('\n')}`;

  const out = await generateJson(prompt, QUEUE_SCHEMA, env, { temperature: 0.2 });
  const valid = new Set(posts.map(p => p.id));
  const now = new Date().toISOString();
  const rows = (Array.isArray(out) ? out : [])
    .filter(r => valid.has(Number(r.id)) && BUCKETS.includes(r.bucket))
    .map(r => ({
      post_id: Number(r.id), bucket: r.bucket,
      series: r.bucket === 'series' ? String(r.series || '').trim().slice(0, 40) || null : null,
      priority: Math.min(5, Math.max(1, Math.round(Number(r.priority) || 3))),
      reason: String(r.reason || '').trim().slice(0, 40) || null,
      updated_at: now
    }));
  if (rows.length) {
    // posted_at은 보내지 않으므로 이미 올린 기록은 그대로 남음
    const res = await sb(env, 'threads_queue?on_conflict=post_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify(rows) });
    if (!res.ok) throw new Error(`분류 저장 실패 (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  return { status: 200, json: { classified: rows.length, asked: posts.length } };
}
