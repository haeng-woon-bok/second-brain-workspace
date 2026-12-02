// threads_draft: 발행한 블로그 글을 스레드(Threads)용 글로 바꿈 (기본: 이야기 1편 + 링크 1편, 선택: 3편 이내 타래)
// - 블로그 본문에 없는 내용은 만들지 않음
// - 게시물 하나 500자 이하 (스레드 제한). 블로그 링크는 마지막 게시물 끝에 프로그램이 붙임
import { generateJson, generateText, supabaseHeaders } from './lib.js';
import { isMetaLine, stripFormatMarks } from './style.js';
import { blogName } from './profile.js';
import { getPublishDates, publishedOf } from './published.js';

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
  const format = FORMATS.includes(body.format) ? body.format : 'story_link';
  if (text.length < 50) return { status: 400, json: { error: '스레드로 바꿀 블로그 본문이 너무 짧습니다 (50자 이상).' } };
  // 한 달 안에 쓴 글은 "지난 글" 말머리 없이
  if (pastDate && (Date.now() - Date.parse(pastDate)) / 864e5 < 30) pastDate = '';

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
