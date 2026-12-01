// threads_draft: 발행한 블로그 글을 스레드(Threads)용 글로 바꿈 (기본: 이야기 1편 + 링크 1편, 선택: 3편 이내 타래)
// - 블로그 본문에 없는 내용은 만들지 않음
// - 게시물 하나 500자 이하 (스레드 제한). 블로그 링크는 마지막 게시물 끝에 프로그램이 붙임
import { generateJson, supabaseHeaders } from './lib.js';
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
// 형식 (레퍼런스 구조, work/growth/threads-case-study.md '다른 글에도 쓸 수 있는 구조'·'다른 블로거 사례')
//  - story_link (기본): 1편 = 이야기 전부 + 끝에 교훈 2~3줄 / 2편 = "자세한 이야기는 블로그에" 한 줄 + 원문 주소
//  - thread3: 긴 글용 3편 이내 타래, 마지막 편 끝에 교훈·원문 주소
// 길이(짧게/보통/길게)는 1편(타래면 편마다)의 분량
const FORMATS = ['story_link', 'thread3'];
const STORY_CHARS = { short: '120~180자 (넘기지 말 것)', normal: '200~280자', long: '300~380자' };   // 교훈 목록은 빼고 센 분량
const THREAD_CHARS = { short: '각 편 120~180자, 2편', normal: '각 편 180~280자, 2~3편', long: '각 편 280~380자, 3편' };
const TONES = {
  polite: '블로그와 같은 존댓말 ("~했는데요", "~더라고요", "~했어요"). 블로그보다 짧고 편하게',
  casual: '편한 반말 ("~했다", "~더라", "~인 듯"). 혼잣말이나 일기처럼 짧고 솔직하게'
};

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    posts: { type: 'ARRAY', items: { type: 'STRING' } },
    lessons: { type: 'ARRAY', items: { type: 'STRING' } },
    topic_tag: { type: 'STRING' },
    image_hint: { type: 'STRING' }
  },
  required: ['posts']
};

// 블로그 서식·이미지 자리·연결 글·해시태그 줄을 뺀 본문
function plainBody(body) {
  const lines = String(body || '').split('\n').filter(l => !isMetaLine(l) && !/^#\S/.test(l.trim()));
  return stripFormatMarks(lines.join('\n')).replace(/\[✍️[^\]]*\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

// 너무 긴 게시물은 문장 경계에서 나눔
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
  const tone = TONES[body.tone] ? body.tone : 'polite';
  const len = ['short', 'normal', 'long'].includes(body.length) ? body.length : 'normal';
  const format = FORMATS.includes(body.format) ? body.format : 'story_link';
  if (text.length < 50) return { status: 400, json: { error: '스레드로 바꿀 블로그 본문이 너무 짧습니다 (50자 이상).' } };
  // 한 달 안에 쓴 글은 "지난 글" 말머리 없이
  if (pastDate && (Date.now() - Date.parse(pastDate)) / 864e5 < 30) pastDate = '';
  const pastRule = pastDate ? `
- 이 글은 ${pastDate}에 쓴 **지난 글**입니다. 첫 편 앞부분에서 예전에 블로그에 썼던 이야기라는 것을 자연스럽게 밝히세요 (예: "${pastDate.slice(0, 7).replace('-', '년 ')}월에 블로그에 썼던 이야기인데요").
- 시세·금리·뉴스처럼 시점이 중요한 내용은 "당시에는"처럼 그때 기준임을 분명히 하고, 지금도 그렇다고 단정하지 마세요.` : '';

  const formatRule = format === 'story_link'
    ? `- posts에는 **1편 하나만** 넣습니다. 이야기를 1편 안에서 완결하세요 (링크 편은 프로그램이 만듭니다). 분량 ${STORY_CHARS[len]}.`
    : `- posts는 **3편 이내 타래**입니다 (${THREAD_CHARS[len]}). 각 편은 하나의 장면·요점. 앞 편의 마지막 줄은 다음이 궁금한 순간(결과를 말하기 직전)에서 멈추고, 다음 편 첫 줄은 원문의 장면이나 대사로 시작하세요. 마지막 편은 작고 구체적인 마무리로 끝내세요.`;

  const prompt = `블로거 "${blogName()}"가 쓴 블로그 글을 스레드(Threads) 게시물로 옮깁니다.
목적: 스레드에서 스크롤을 멈추게 하고, 이야기를 끝까지 읽은 사람이 블로그 원문까지 오게 하는 것.

# 가장 중요한 규칙 (어기면 안 됨)
- [블로그 본문]에 있는 사실·숫자·대사·장면만 씁니다. 숫자는 원문에 적힌 그대로만 쓰고, 원문에 없는 숫자·사실·대사는 절대 만들지 않습니다. 원문에 숫자가 없으면 숫자 없이 장면으로 씁니다.
- 있는 장면을 더 생생하게 다시 쓰는 것은 괜찮지만, 새 사건·새 인물·과장은 안 됩니다.

# 쓰는 법
${formatRule}
- 첫 줄: 정보 요약으로 시작하지 마세요. 원문에 있는 **격차나 반전**(전과 후의 차이, 예상과 다른 결과)을 원문의 숫자와 함께 한 줄로. 필자의 경험·감정이 드러나게.
- 원문에 많은 사람이 겪은 사건(금리 급등, 폭락장 같은)이 나오면 앞쪽에 두어 공감을 얻으세요. 원문에 없으면 만들지 마세요.
- 원문에 따옴표로 된 말(대사)이 있으면 한 줄 그대로 살리세요. 없으면 만들지 마세요.
- 휴대폰으로 읽기 좋게: 한 줄은 짧게(20~30자 안팎), 구절마다 줄바꿈, 2~4줄마다 빈 줄 하나로 문단을 나누세요.
- 말투: ${TONES[tone]}
- 블로그 서식 기호(==, **, ##, ---)나 해시태그, 주소, '1/3' 같은 편 표시는 본문에 쓰지 마세요. 이모지는 편마다 0~1개.
- 자랑처럼 읽히는 결말은 피하세요.
- lessons: 읽은 사람이 저장하고 싶은 교훈·조언 2~3개 (각 25자 이내, 원문에 있는 내용·결론에서만. 없으면 빈 배열). 본문(posts)에는 넣지 마세요 — 프로그램이 마지막에 "· " 목록으로 붙입니다.
- topic_tag: 스레드 주제 태그 후보 1개 (사건·주제 이름, "#" 없이, 10자 이내).
- image_hint: 원문의 사진 중 같이 올리면 좋을 장면 한 줄 (없으면 빈 문자열).${pastRule}

# [블로그 제목]
${title || '(없음)'}

# [블로그 본문]
${text}`;

  const out = await generateJson(prompt, SCHEMA, env, { temperature: 0.55 });
  let story = (Array.isArray(out.posts) ? out.posts : [])
    .map(p => String(p || '').replace(/https?:\/\/\S+/g, '').replace(/^#\S+$/gm, '').replace(/^\s*\d+\s*\/\s*\d+\s*$/gm, '').replace(/\n{3,}/g, '\n\n').trim())
    .filter(Boolean);
  if (!story.length) throw new Error('스레드 글을 만들지 못했습니다. 다시 시도해 주세요.');
  if (format === 'story_link') story = [story.join('\n\n')];
  story = story.slice(0, 3);
  const lessons = (Array.isArray(out.lessons) ? out.lessons : [])
    .map(l => String(l || '').replace(/^[·\-•*\s]+/, '').trim()).filter(Boolean).slice(0, 3);
  const lessonBlock = lessons.length ? `\n\n${lessons.map(l => `· ${l}`).join('\n')}` : '';

  let posts;
  if (format === 'story_link') {
    // 500자를 넘을 때만 나눔 (나누면 문단 사이 빈 줄이 사라지므로)
    const one = story[0] + lessonBlock;
    posts = one.length > LIMIT ? splitLong(one, LIMIT) : [one];
    if (url) posts.push(`자세한 이야기는 블로그에 정리해 두었어요 👇\n${url}`);
  } else {
    posts = story.flatMap(p => p.length > LIMIT ? splitLong(p, LIMIT) : [p]);
    const last = posts.length - 1;
    const tail = lessonBlock + (url ? `\n\n전체 글은 블로그에서 👉 ${url}` : '');
    if ((posts[last] + tail).length > LIMIT - 8) posts.push(tail.trim());
    else posts[last] += tail;
    posts = posts.slice(0, 4);
    // 타래 표시 1/3 (프로그램이 붙임)
    if (posts.length > 1) posts = posts.map((p, i) => `${p}\n\n${i + 1}/${posts.length}`);
  }

  const topicTag = String(out.topic_tag || '').replace(/^#+/, '').trim().slice(0, 30);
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
      topic_tag: topicTag,
      unknown_numbers: unknownNumbers(`${title}\n${text}`, story.join('\n') + '\n' + lessons.join('\n')),
      image_hint: String(out.image_hint || '').trim().slice(0, 100)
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
