// 스레드 예약 게시 (블로그 주인 전용, 내 환경에만) — SQL 012 threads_scheduled_posts
// - 예약 넣기·목록·취소·미리 확인(dry-run)은 작업 키가 있어야 함
// - Cron(15분마다)이 '시간이 된 예약'을 찾아 본문을 올리고, 링크 글은 본문의 답글로 올림
// - 미리 확인은 올릴 준비(컨테이너)만 만들고 게시하지 않음 → 게시하지 않은 컨테이너는 24시간 뒤 저절로 사라짐
// - 예약 시각보다 3시간 넘게 늦으면 엉뚱한 시간에 올라가지 않도록 올리지 않고 '실패(놓침)'로 둠
// 문서: developers.facebook.com/docs/threads (posts, reference/publishing, troubleshooting, overview — 2026-12-02 확인)
import { isOwner } from './profile.js';
import { configured, decryptToken, graph, loadConnection, noteThreadsError, sb } from './threads-insights.js';

// Threads API에서 온 오류만 연결 정보(last_error)에 남김 (DB 오류 등은 예약 줄의 error에만)
const isGraphError = (e) => !!(e && (e.status || e.apiCode || /Threads API|컨테이너|링크 답글 권한/.test(e.message || '')));

export const SCHEDULE_TYPES = new Set(['threads_schedule_list', 'threads_schedule_add', 'threads_schedule_cancel', 'threads_schedule_dryrun']);   // 모두 작업 키 필요

const TABLE = 'threads_scheduled_posts';
const MAX_ATTEMPTS = 3;
const LATE_LIMIT_MS = 3 * 3600e3;
const MAX_PER_RUN = 2;          // 무료 요금제 한 번 실행에 바깥 요청 50개 제한
const STUCK_MS = 30 * 60e3;     // '올리는 중'으로 30분 넘게 멈춰 있으면 사람이 확인하도록 실패로 둠
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 스레드 글자 수: 500자 (이모지는 UTF-8 바이트 수로 셈)
function threadsLength(s) {
  let n = 0;
  for (const ch of String(s)) n += ch.codePointAt(0) > 0xffff ? new TextEncoder().encode(ch).length : 1;
  return n;
}
const linkCount = (s) => new Set(String(s || '').match(/https?:\/\/[^\s)]+/g) || []).size;

function tableError(e) {
  if (e.code === 'table_missing') e.message = '예약 게시 표가 아직 없습니다 (SQL 012 실행 필요).';
  return e;
}
const db = (env, path, init) => sb(env, path, init).catch(e => { throw tableError(e); });
const patchRow = (env, id, fields, extra = '') => db(env, `${TABLE}?id=eq.${id}${extra}`, {
  method: 'PATCH', headers: { Prefer: 'return=representation' },
  body: JSON.stringify({ ...fields, updated_at: new Date().toISOString() })
});

async function tokenAndUser(env) {
  if (!configured(env)) throw Object.assign(new Error('Worker에 스레드 연결 설정(시크릿)이 없습니다.'), { code: 'not_configured' });
  const conn = await loadConnection(env);
  if (!conn) throw Object.assign(new Error('스레드가 아직 연결되지 않았습니다.'), { code: 'not_connected' });
  return { token: await decryptToken(env, conn), userId: conn.threads_user_id, conn };
}

// ---------- 입력 확인 ----------
function validate(p, { requireFuture = true } = {}) {
  const errs = [];
  const at = new Date(p.scheduled_at);
  if (!p.scheduled_at || isNaN(at)) errs.push('scheduled_at(올릴 시각)이 없거나 형식이 틀립니다 (예: 2026-12-09T21:00:00+09:00).');
  else if (requireFuture && at.getTime() < Date.now() + 5 * 60e3) errs.push('올릴 시각은 지금부터 5분 뒤 이후여야 합니다.');
  else if (at.getTime() > Date.now() + 90 * 864e5) errs.push('90일 넘게 뒤의 예약은 받지 않습니다.');
  const story = String(p.story_text || '').trim();
  if (!story) errs.push('본문(story_text)이 비었습니다.');
  if (threadsLength(story) > 500) errs.push(`본문이 500자를 넘습니다 (${threadsLength(story)}자).`);
  const link = p.link_text == null ? '' : String(p.link_text).trim();
  if (link && threadsLength(link) > 500) errs.push(`링크 글이 500자를 넘습니다 (${threadsLength(link)}자).`);
  if (linkCount(story) > 5 || linkCount(link) > 5) errs.push('글 하나에 링크는 5개까지입니다.');
  const img = p.image_url ? String(p.image_url).trim() : '';
  if (img && !/^https:\/\/[^\s]+$/.test(img)) errs.push('사진 주소(image_url)는 https:// 로 시작하는 공개 주소여야 합니다.');
  const tag = p.topic_tag ? String(p.topic_tag).trim().replace(/^#/, '') : '';
  if (tag && (tag.length > 50 || /[.&]/.test(tag))) errs.push('주제 태그는 50자 이내, 마침표(.)·&는 쓸 수 없습니다.');
  return {
    errs,
    row: {
      scheduled_at: isNaN(at) ? null : at.toISOString(), label: p.label ? String(p.label).slice(0, 80) : null,
      story_text: story, link_text: link || null, image_url: img || null, topic_tag: tag || null
    }
  };
}

// ---------- 컨테이너 만들기 → 준비될 때까지 기다리기 → 게시 ----------
async function createContainer(token, userId, { text, imageUrl, topicTag, replyTo }) {
  const q = new URLSearchParams({ media_type: imageUrl ? 'IMAGE' : 'TEXT', text });
  if (imageUrl) q.set('image_url', imageUrl);
  if (topicTag) q.set('topic_tag', topicTag);
  if (replyTo) q.set('reply_to_id', replyTo);
  const r = await graph(`/v1.0/${userId}/threads?${q}`, token, { method: 'POST' });
  if (!r.id) throw new Error('컨테이너 id를 받지 못했습니다.');
  return r.id;
}
// 사진은 처리에 시간이 걸림 (문서: 게시 전 약 30초 대기 권장) → 상태가 FINISHED가 될 때까지 최대 약 70초
async function waitReady(token, containerId, isImage) {
  await sleep(isImage ? 15000 : 4000);
  let last = '';
  for (let i = 0; i < 7; i++) {
    const s = await graph(`/v1.0/${containerId}?fields=status,error_message`, token);
    last = s.status;
    if (s.status === 'FINISHED') return 'FINISHED';
    if (s.status === 'ERROR' || s.status === 'EXPIRED' || s.status === 'PUBLISHED') {
      throw Object.assign(new Error(`컨테이너 상태 ${s.status}${s.error_message ? `: ${s.error_message}` : ''}`), { containerStatus: s.status });
    }
    await sleep(10000);
  }
  throw new Error(`컨테이너가 아직 준비되지 않았습니다 (${last || '상태 모름'}).`);
}
async function publish(token, userId, containerId) {
  const r = await graph(`/v1.0/${userId}/threads_publish?creation_id=${encodeURIComponent(containerId)}`, token, { method: 'POST' });
  if (!r.id) throw new Error('게시 id를 받지 못했습니다.');
  return r.id;
}

// 링크 답글을 올릴 수 있는지 먼저 확인: 내 최근 게시물에 답글 컨테이너만 만들어 봄 (게시 안 함, 24시간 뒤 사라짐)
async function checkReplyPermission(token, userId) {
  const recent = (await graph(`/v1.0/me/threads?fields=id&limit=1`, token)).data || [];
  if (!recent[0]) return;
  try { await createContainer(token, userId, { text: '확인', replyTo: recent[0].id }); }
  catch (e) {
    if (e.status === 403 || e.apiCode === 10) throw new Error(`링크 답글 권한이 없어 본문도 올리지 않았습니다 (threads_manage_replies 필요, 스레드 다시 연결). ${e.message}`);
    throw e;
  }
}

async function publishRow(env, row, token, userId) {
  // 1) 본문 (링크 글이 있으면 답글 권한부터 확인해, 본문만 덩그러니 올라가지 않게)
  if (!row.story_media_id) {
    if (row.link_text) await checkReplyPermission(token, userId);
    const containerId = await createContainer(token, userId, { text: row.story_text, imageUrl: row.image_url, topicTag: row.topic_tag });
    await patchRow(env, row.id, { story_container_id: containerId });
    await waitReady(token, containerId, !!row.image_url);
    row.story_media_id = await publish(token, userId, containerId);
    await patchRow(env, row.id, { story_media_id: row.story_media_id, posted_at: new Date().toISOString() });
    try {
      const p = await graph(`/v1.0/${row.story_media_id}?fields=permalink`, token);
      if (p.permalink) await patchRow(env, row.id, { permalink: p.permalink });
    } catch (e) { console.warn('주소 가져오기 실패:', e.message); }
  }
  // 2) 링크 글 = 본문의 답글
  if (row.link_text && !row.link_media_id) {
    const containerId = await createContainer(token, userId, { text: row.link_text, replyTo: row.story_media_id });
    await patchRow(env, row.id, { link_container_id: containerId });
    await waitReady(token, containerId, false);
    row.link_media_id = await publish(token, userId, containerId);
    await patchRow(env, row.id, { link_media_id: row.link_media_id });
  }
  await patchRow(env, row.id, { status: 'posted', error: null });
}

// ---------- Cron: 시간이 된 예약 올리기 ----------
export async function publishDueThreads(env) {
  if (!isOwner()) return { skipped: 'not_owner' };
  if (!configured(env)) return { skipped: 'not_configured' };
  const now = Date.now();
  let due;
  try {
    // 멈춘 '올리는 중' 정리 (게시됐는지 모르므로 다시 올리지 않고 확인 필요로 표시)
    const stuck = await db(env, `${TABLE}?select=id,updated_at&status=eq.publishing`);
    for (const s of stuck || []) {
      if (now - new Date(s.updated_at).getTime() > STUCK_MS) await patchRow(env, s.id, { status: 'failed', error: '올리는 중에 멈췄습니다. 스레드에 올라갔는지 직접 확인해 주세요.' }, '&status=eq.publishing');
    }
    due = await db(env, `${TABLE}?select=*&status=eq.scheduled&scheduled_at=lte.${new Date(now).toISOString()}&order=scheduled_at.asc&limit=${MAX_PER_RUN}`);
  } catch (e) {
    if (e.code === 'table_missing') return { skipped: 'table_missing' };
    throw e;
  }
  if (!due || !due.length) return { due: 0 };

  const result = { due: due.length, posted: [], retry: [], failed: [] };
  let auth;
  try { auth = await tokenAndUser(env); }
  catch (e) {
    for (const row of due) await patchRow(env, row.id, { error: e.message }).catch(() => {});
    return { ...result, error: e.message };
  }
  for (const row of due) {
    if (now - new Date(row.scheduled_at).getTime() > LATE_LIMIT_MS && !row.story_media_id) {
      await patchRow(env, row.id, { status: 'failed', error: '예약 시각보다 3시간 넘게 늦어 올리지 않았습니다 (다시 예약해 주세요).' }, '&status=eq.scheduled');
      result.failed.push(row.id);
      continue;
    }
    // 동시에 두 번 올리지 않도록 '예약됨'인 줄만 '올리는 중'으로 바꿈
    const claimed = await patchRow(env, row.id, { status: 'publishing', attempts: (row.attempts || 0) + 1 }, '&status=eq.scheduled');
    if (!claimed || !claimed.length) continue;
    const cur = claimed[0];
    try {
      await publishRow(env, cur, auth.token, auth.userId);
      result.posted.push(cur.id);
    } catch (e) {
      const give = cur.attempts >= MAX_ATTEMPTS;
      const msg = `${cur.story_media_id ? '본문은 올라감, 링크 글 실패: ' : ''}${e.message}`.slice(0, 500);
      await patchRow(env, cur.id, { status: give ? 'failed' : 'scheduled', error: msg }).catch(() => {});
      if (isGraphError(e)) await noteThreadsError(env, `예약 게시 #${cur.id}`, e);
      (give ? result.failed : result.retry).push(cur.id);
    }
  }
  return result;
}

// ---------- 미리 확인 (게시하지 않음) ----------
async function dryRun(env, body) {
  const out = { published: false, checks: [] };
  const add = (name, ok, detail) => out.checks.push({ name, ok, detail });
  let row = body;
  if (body.id) {
    const rows = await db(env, `${TABLE}?select=*&id=eq.${Number(body.id)}`);
    if (!rows || !rows[0]) return { status: 404, json: { error: '그 예약을 찾을 수 없습니다.' } };
    row = rows[0];
  }
  const { errs, row: v } = validate(row, { requireFuture: false });
  add('입력 확인', !errs.length, errs.join(' ') || `본문 ${threadsLength(v.story_text)}자${v.link_text ? `, 링크 글 ${threadsLength(v.link_text)}자` : ''}`);
  if (errs.length) return { status: 200, json: out };

  const { token, userId, conn } = await tokenAndUser(env);
  add('연결', true, `@${conn.username || ''}, 토큰 만료 ${conn.expires_at || '모름'}`);
  // 게시 권한(threads_content_publish)이 없으면 이 요청이 실패함
  try {
    const lim = await graph(`/v1.0/${userId}/threads_publishing_limit?fields=quota_usage,config`, token);
    const d = (lim.data || [])[0] || {};
    add('게시 권한·한도', true, `24시간 게시 ${d.quota_usage ?? '?'} / ${(d.config && d.config.quota_total) ?? '?'}`);
  } catch (e) { add('게시 권한·한도', false, e.message); await noteThreadsError(env, '예약 미리 확인', e); return { status: 200, json: out }; }

  if (v.image_url) {
    try {
      const r = await fetch(v.image_url, { method: 'GET', headers: { 'User-Agent': 'studio-check' } });
      const type = r.headers.get('content-type') || '';
      const size = Number(r.headers.get('content-length')) || (await r.arrayBuffer()).byteLength;
      add('사진 주소', r.ok && /image\/(jpeg|png)/.test(type) && size <= 8e6, `HTTP ${r.status}, ${type}, ${(size / 1e6).toFixed(2)}MB`);
    } catch (e) { add('사진 주소', false, e.message); }
  }
  // 본문 컨테이너 (게시 안 함)
  try {
    const id = await createContainer(token, userId, { text: v.story_text, imageUrl: v.image_url, topicTag: v.topic_tag });
    add('본문 컨테이너', true, `상태 ${await waitReady(token, id, !!v.image_url)}`);
  } catch (e) { add('본문 컨테이너', false, e.message); if (e.status === 403 || e.apiCode === 10 || e.apiCode === 200) await noteThreadsError(env, '예약 미리 확인(본문)', e); }
  // 링크 답글 컨테이너: 내 최근 게시물을 대상으로 만들어 답글 권한까지 확인 (게시 안 함)
  if (v.link_text) {
    try {
      const recent = (await graph(`/v1.0/me/threads?fields=id&limit=1`, token)).data || [];
      if (!recent[0]) throw new Error('답글을 시험할 내 게시물이 없습니다.');
      const id = await createContainer(token, userId, { text: v.link_text, replyTo: recent[0].id });
      add('링크 답글 컨테이너', true, `상태 ${await waitReady(token, id, false)}`);
    } catch (e) { add('링크 답글 컨테이너', false, e.message); if (e.status === 403 || e.apiCode === 10 || e.apiCode === 200) await noteThreadsError(env, '예약 미리 확인(링크 답글)', e); }
  }
  return { status: 200, json: out };
}

// ---------- 요청 처리 ----------
const LIST_COLUMNS = 'id,scheduled_at,label,story_text,link_text,image_url,topic_tag,status,attempts,story_media_id,link_media_id,permalink,error,posted_at,created_at';

export async function handleScheduleRequest(body, env) {
  if (!isOwner()) return { status: 403, json: { error: '예약 게시는 블로그 주인 환경에서만 씁니다.' } };
  try {
    if (body.type === 'threads_schedule_list') {
      const rows = await db(env, `${TABLE}?select=${LIST_COLUMNS}&order=scheduled_at.desc&limit=100`);
      return { status: 200, json: { ready: true, posts: rows || [] } };
    }
    if (body.type === 'threads_schedule_add') {
      const { errs, row } = validate(body);
      if (errs.length) return { status: 400, json: { error: errs.join(' ') } };
      // 같은 본문이 이미 예약·게시돼 있으면 두 번 넣지 않음
      const same = await db(env, `${TABLE}?select=id,status,scheduled_at&status=in.(scheduled,publishing,posted)&story_text=eq.${encodeURIComponent(row.story_text)}`);
      if (same && same.length && !body.allow_duplicate) return { status: 409, json: { error: `같은 본문이 이미 있습니다 (id ${same[0].id}, ${same[0].status}).`, existing: same[0] } };
      const made = await db(env, TABLE, { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify([row]) });
      return { status: 200, json: { post: made && made[0] } };
    }
    if (body.type === 'threads_schedule_cancel') {
      const id = Number(body.id);
      if (!id) return { status: 400, json: { error: '취소할 예약 id가 없습니다.' } };
      const rows = await patchRow(env, id, { status: 'cancelled' }, '&status=eq.scheduled');
      if (!rows || !rows.length) return { status: 409, json: { error: '예약됨 상태인 글만 취소할 수 있습니다 (이미 올라갔거나 없는 id).' } };
      return { status: 200, json: { post: rows[0] } };
    }
    if (body.type === 'threads_schedule_dryrun') return await dryRun(env, body);
  } catch (e) {
    if (e.code === 'table_missing') return { status: 503, json: { ready: false, error: e.message, code: 'table_missing' } };
    if (e.code === 'not_configured' || e.code === 'not_connected') return { status: 503, json: { error: e.message, code: e.code } };
    throw e;
  }
  return { status: 400, json: { error: 'Invalid request' } };
}
