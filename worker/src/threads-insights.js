// 스레드 인사이트 자동 수집 (블로그 주인 전용, 내 환경에만)
// - 연결: 사이트에서 '스레드 연결' → Threads 로그인·허용 → /threads/callback 에서 장기 토큰(60일)으로 바꿔
//   TOKEN_ENC_KEY로 암호화해 threads_connection(SQL 010)에 저장. 토큰은 브라우저로 내보내지 않고 로그에도 남기지 않음
// - 수집: 매일 아침 Cron(+ '지금 모으기')으로 내 게시물·타래·게시물별 숫자·계정 숫자를 날짜별로 저장
// - 토큰은 7일마다 자동 갱신(갱신하면 다시 60일)
// 필요한 Worker 시크릿(사용자가 넣음): THREADS_APP_ID, THREADS_APP_SECRET, TOKEN_ENC_KEY  (+ 이미 있는 WORK_KEY)
// 문서: developers.facebook.com/docs/threads (get-started, long-lived-tokens, insights, retrieve-posts, 2026-12-01 확인)
import { supabaseHeaders } from './lib.js';
import { kstDate } from './news.js';

export const INSIGHT_TYPES = new Set(['threads_insights_get', 'threads_connect_start', 'threads_collect_now']);   // 모두 작업 키 필요

const GRAPH = 'https://graph.threads.com';
const AUTHORIZE = 'https://threads.com/oauth/authorize';
// threads_manage_replies: 예약 게시에서 링크 글을 내 본문의 답글로 올릴 때 필요 (2026-12-02 미리 확인에서 없으면 403 code 10)
const SCOPES = ['threads_basic', 'threads_manage_insights', 'threads_read_replies', 'threads_content_publish', 'threads_manage_replies'];
const POST_METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes', 'shares'];
const ACCOUNT_METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes', 'clicks'];
const DAY = 864e5;
const MAX_MEDIA_CALLS = 30;   // 무료 요금제 한 번 실행에 바깥 요청 50개 제한 → 게시물 숫자는 30개까지

const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64url = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const clean = (s) => String(s || '').replace(/^﻿/, '').trim();

export function redirectUri(request) {
  return `${new URL(request.url).origin}/threads/callback`;
}
export function configured(env) {
  return !!(clean(env.THREADS_APP_ID) && clean(env.THREADS_APP_SECRET) && clean(env.TOKEN_ENC_KEY));
}

// ---------- 암호화 (AES-GCM, 키 = SHA-256(TOKEN_ENC_KEY)) ----------
async function aesKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(clean(env.TOKEN_ENC_KEY)));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function encryptToken(env, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(token));
  return { token_enc: b64(ct), token_iv: b64(iv) };
}
export async function decryptToken(env, row) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(row.token_iv) }, await aesKey(env), unb64(row.token_enc));
  return new TextDecoder().decode(pt);
}

// ---------- state (연결 요청 위조 방지): 시각.난수.HMAC(WORK_KEY) — 15분 유효 ----------
async function hmac(keyStr, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
async function makeState(env) {
  const body = `${Date.now()}.${b64url(crypto.getRandomValues(new Uint8Array(12)))}`;
  return `${body}.${b64url(await hmac(clean(env.WORK_KEY), `threads:${body}`))}`;
}
async function checkState(env, state) {
  const parts = String(state || '').split('.');
  if (parts.length !== 3 || !clean(env.WORK_KEY)) return false;
  const body = `${parts[0]}.${parts[1]}`;
  if (!(Date.now() - Number(parts[0]) < 15 * 60e3)) return false;
  const want = b64url(await hmac(clean(env.WORK_KEY), `threads:${body}`));
  return sameBytes(enc.encode(want), enc.encode(parts[2]));
}

// ---------- Supabase ----------
export async function sb(env, path, init = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init, headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json', ...(init.headers || {}) }
  });
  if (!res.ok) {
    const t = await res.text();
    const err = new Error(/PGRST205|42P01/.test(t) || res.status === 404 ? '스레드 인사이트 표가 아직 없습니다 (SQL 010 실행 필요).' : `DB 오류 (HTTP ${res.status}): ${t.slice(0, 160)}`);
    err.code = /PGRST205|42P01/.test(t) || res.status === 404 ? 'table_missing' : 'db';
    throw err;
  }
  return res.status === 204 ? null : res.json().catch(() => null);
}
const upsert = (env, table, rows, onConflict) => rows.length
  ? sb(env, `${table}?on_conflict=${onConflict}`, { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows) })
  : null;

export async function loadConnection(env) {
  const rows = await sb(env, 'threads_connection?select=*&id=eq.1');
  return rows && rows[0] ? rows[0] : null;
}

// ---------- Threads API ----------
// 토큰은 주소에 들어가므로 오류 메시지에 주소를 넣지 않음
export async function graph(path, token, init = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${GRAPH}${path}${sep}access_token=${encodeURIComponent(token)}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    const err = new Error(`Threads API 오류 (HTTP ${res.status}${e.code ? `, code ${e.code}` : ''}): ${String(e.message || '').slice(0, 160)}`);
    err.status = res.status; err.apiCode = e.code;
    throw err;
  }
  return data;
}

// Threads API 오류를 연결 정보의 last_error에 남김 → 사이트 '스레드 성과'에 보임 (숫자 모으기·예약 게시·미리 확인 공용)
// 성공한 '숫자 모으기'가 다시 비움. 남기기에 실패해도 원래 오류 처리를 막지 않음
export async function noteThreadsError(env, where, e) {
  const msg = `${new Date(Date.now() + 9 * 3600e3).toISOString().slice(5, 16).replace('T', ' ')} ${where}: ${e && e.message ? e.message : e}`.slice(0, 500);
  await sb(env, 'threads_connection?id=eq.1', { method: 'PATCH', body: JSON.stringify({ last_error: msg, updated_at: new Date().toISOString() }) })
    .catch(err => console.warn('last_error 기록 실패:', err.message));
}

// 사이트 → 연결 시작: Threads 허용 화면 주소
export async function connectStart(env, request) {
  if (!configured(env)) return { status: 503, json: { error: 'Worker에 THREADS_APP_ID · THREADS_APP_SECRET · TOKEN_ENC_KEY가 아직 없습니다. 안내 문서의 3단계를 먼저 해 주세요.', code: 'not_configured' } };
  const q = new URLSearchParams({
    client_id: clean(env.THREADS_APP_ID), redirect_uri: redirectUri(request),
    scope: SCOPES.join(','), response_type: 'code', state: await makeState(env)
  });
  return { status: 200, json: { url: `${AUTHORIZE}?${q}` } };
}

function page(title, msg, ok) {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font:16px/1.7 system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#2b2824;background:#f6f3ec">
<h2 style="margin:0 0 8px">${ok ? '✓ ' : '⚠️ '}${title}</h2><p>${msg}</p><p style="color:#8a8275;font-size:14px">이 창은 닫아도 됩니다.</p></body>`;
  return new Response(html, { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Threads 허용 후 돌아오는 곳: 코드 → 짧은 토큰 → 장기 토큰 → 암호화 저장
export async function handleCallback(request, env, ctx) {
  const u = new URL(request.url);
  if (u.searchParams.get('error')) return page('연결하지 않았습니다', esc(u.searchParams.get('error_description') || u.searchParams.get('error')), false);
  if (!configured(env)) return page('설정이 아직 없습니다', 'Worker 시크릿(THREADS_APP_ID 등)을 먼저 넣어 주세요.', false);
  if (!(await checkState(env, u.searchParams.get('state')))) return page('연결 요청을 확인할 수 없습니다', '스튜디오의 \'스레드 연결\' 버튼에서 다시 시작해 주세요 (15분 안에).', false);
  const code = String(u.searchParams.get('code') || '').replace(/#_$/, '');
  if (!code) return page('코드가 없습니다', '스튜디오에서 다시 시작해 주세요.', false);
  try {
    const shortRes = await fetch(`${GRAPH}/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clean(env.THREADS_APP_ID), client_secret: clean(env.THREADS_APP_SECRET), code, grant_type: 'authorization_code', redirect_uri: redirectUri(request) })
    });
    const short = await shortRes.json().catch(() => ({}));
    if (!shortRes.ok || !short.access_token) throw new Error(`코드 교환 실패 (HTTP ${shortRes.status}): ${String((short.error && short.error.message) || short.error_message || '').slice(0, 160)}`);
    const long = await graph(`/access_token?grant_type=th_exchange_token&client_secret=${encodeURIComponent(clean(env.THREADS_APP_SECRET))}`, short.access_token);
    const me = await graph('/v1.0/me?fields=id,username', long.access_token);
    const now = new Date();
    await upsert(env, 'threads_connection', [{
      id: 1, threads_user_id: String(me.id || short.user_id), username: me.username || null,
      ...(await encryptToken(env, long.access_token)),
      scopes: SCOPES.join(','), expires_at: new Date(now.getTime() + (Number(long.expires_in) || 60 * 86400) * 1000).toISOString(),
      refreshed_at: now.toISOString(), last_error: null, updated_at: now.toISOString()
    }], 'id');
    // 연결하자마자 한 번 모아 둠
    ctx.waitUntil(collectThreadsInsights(env).catch(e => console.warn('첫 수집 실패:', e.message)));
    return page('스레드를 연결했습니다', `@${esc(me.username || '')} 계정의 숫자를 매일 아침 자동으로 모읍니다. 스튜디오의 '스레드 성과'에서 볼 수 있어요 (첫 수집은 1분쯤 뒤).`, true);
  } catch (e) {
    console.warn('스레드 연결 실패:', e.message);
    return page('연결하지 못했습니다', esc(e.message), false);
  }
}

// Meta가 보내는 '연결 해제'·'데이터 삭제' 알림 (signed_request = 서명.내용, HMAC-SHA256(앱 시크릿))
async function verifySigned(env, signed) {
  const [sig, payload] = String(signed || '').split('.');
  if (!sig || !payload || !clean(env.THREADS_APP_SECRET)) return null;
  const want = b64url(await hmac(clean(env.THREADS_APP_SECRET), payload));
  if (!sameBytes(enc.encode(want), enc.encode(sig))) return null;
  try { return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { return null; }
}
export async function handleMetaCallback(request, env, kind) {
  const form = await request.formData().catch(() => null);
  const data = await verifySigned(env, form && form.get('signed_request'));
  if (!data) return new Response('bad request', { status: 400 });
  // 이 앱이 저장하는 개인 정보는 연결 토큰뿐 → 토큰을 지움 (모은 숫자는 블로그 주인 본인의 기록이라 남김)
  await sb(env, 'threads_connection?id=eq.1', { method: 'DELETE' }).catch(e => console.warn('연결 삭제 실패:', e.message));
  if (kind === 'deauthorize') return new Response('ok');
  const code = `del-${Date.now().toString(36)}`;
  return new Response(JSON.stringify({ url: `${new URL(request.url).origin}/threads/deleted?code=${code}`, confirmation_code: code }), { headers: { 'Content-Type': 'application/json' } });
}

// ---------- 수집 ----------
function metricValue(m) {
  if (!m) return null;
  if (m.total_value && typeof m.total_value.value === 'number') return m.total_value.value;
  if (Array.isArray(m.values)) return m.values.reduce((s, v) => s + (Number(v.value) || 0), 0);
  return null;
}
const links = (text) => [...new Set(String(text || '').match(/https?:\/\/[^\s)]+/g) || [])].slice(0, 5);

export async function collectThreadsInsights(env) {
  if (!configured(env)) return { skipped: 'not_configured' };
  const conn = await loadConnection(env);
  if (!conn) return { skipped: 'not_connected' };
  const now = new Date();
  const result = { posts: 0, chain: 0, measured: 0, account: false, refreshed: false, errors: [] };
  let token;
  try { token = await decryptToken(env, conn); }
  catch (e) { await sb(env, 'threads_connection?id=eq.1', { method: 'PATCH', body: JSON.stringify({ last_error: '토큰을 풀 수 없습니다 (TOKEN_ENC_KEY가 바뀌었으면 다시 연결)', updated_at: now.toISOString() }) }); return { error: 'decrypt_failed' }; }

  // 1) 토큰 갱신: 마지막 갱신에서 7일이 지났으면 (24시간 지난 토큰만 갱신 가능)
  if (now - new Date(conn.refreshed_at) > 7 * DAY) {
    try {
      const r = await graph('/refresh_access_token?grant_type=th_refresh_token', token);
      if (r.access_token) {
        token = r.access_token;
        await sb(env, 'threads_connection?id=eq.1', { method: 'PATCH', body: JSON.stringify({
          ...(await encryptToken(env, token)), refreshed_at: now.toISOString(),
          expires_at: new Date(now.getTime() + (Number(r.expires_in) || 60 * 86400) * 1000).toISOString(), updated_at: now.toISOString()
        }) });
        result.refreshed = true;
      }
    } catch (e) { result.errors.push(`토큰 갱신: ${e.message}`); }
  }

  // 2) 최근 30일 게시물 + 내 답글(타래 2편째부터)
  const since = Math.floor((now.getTime() - 30 * DAY) / 1000);
  let posts;
  try { posts = (await graph(`/v1.0/me/threads?fields=id,permalink,text,timestamp,media_type&since=${since}&limit=100`, token)).data || []; }
  catch (e) { await noteThreadsError(env, '숫자 모으기', e); throw e; }   // 첫 요청부터 막히면(예: API access blocked) 화면에 보이게
  let replies = [];
  try { replies = (await graph(`/v1.0/me/replies?fields=id,permalink,text,timestamp,media_type,root_post,replied_to&since=${since}&limit=100`, token)).data || []; }
  catch (e) { result.errors.push(`답글 목록: ${e.message}`); }
  const mine = new Set(posts.map(p => p.id));
  // 내 게시물(또는 이미 찾은 내 타래 편)에 내가 단 답글 = 타래의 다음 편
  const chain = [];
  const byTime = [...replies].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  for (const r of byTime) {
    const parent = r.replied_to && r.replied_to.id;
    if (parent && mine.has(parent)) { mine.add(r.id); chain.push(r); }
  }
  const rows = [
    ...posts.map(p => ({ p, root: p.id, is_chain: false })),
    ...chain.map(r => ({ p: r, root: (r.root_post && r.root_post.id) || r.replied_to.id, is_chain: true }))
  ].filter(x => x.p.media_type !== 'REPOST_FACADE');
  await upsert(env, 'threads_posts', rows.map(({ p, root, is_chain }) => ({
    media_id: p.id, root_id: root, is_chain, permalink: p.permalink || null,
    text_head: String(p.text || '').slice(0, 200), media_type: p.media_type || null,
    posted_at: p.timestamp || null, link_urls: links(p.text), updated_at: now.toISOString()
  })), 'media_id');
  result.posts = posts.length; result.chain = chain.length;

  // 3) 게시물별 숫자: 10일 안의 글은 매일, 그보다 오래된 글은 월요일에만 (요청 수 제한 때문)
  const today = kstDate(now.toISOString());
  const monday = new Date(now.getTime() + 9 * 3600e3).getUTCDay() === 1;
  const targets = rows
    .filter(x => now - new Date(x.p.timestamp) < 10 * DAY || monday)
    .sort((a, b) => String(b.p.timestamp).localeCompare(String(a.p.timestamp)))
    .slice(0, MAX_MEDIA_CALLS);
  const metricRows = [];
  for (let i = 0; i < targets.length; i += 6) {
    await Promise.all(targets.slice(i, i + 6).map(async ({ p }) => {
      try {
        const d = await graph(`/v1.0/${p.id}/insights?metric=${POST_METRICS.join(',')}`, token);
        const m = Object.fromEntries((d.data || []).map(x => [x.name, metricValue(x)]));
        metricRows.push({ media_id: p.id, snapshot_date: today, ...Object.fromEntries(POST_METRICS.map(k => [k, m[k] ?? null])), collected_at: now.toISOString() });
      } catch (e) { if (result.errors.length < 5) result.errors.push(`게시물 숫자: ${e.message}`); }
    }));
  }
  await upsert(env, 'threads_post_metrics', metricRows, 'media_id,snapshot_date');
  result.measured = metricRows.length;

  // 4) 계정 숫자: 어제(한국 날짜) 하루 + 지금 팔로워 수
  try {
    const todayStart = Date.parse(`${today}T00:00:00+09:00`) / 1000;
    const yday = kstDate(new Date((todayStart - 86400) * 1000).toISOString());
    const [acc, fol] = await Promise.all([
      graph(`/v1.0/${conn.threads_user_id}/threads_insights?metric=${ACCOUNT_METRICS.join(',')}&since=${todayStart - 86400}&until=${todayStart}`, token),
      graph(`/v1.0/${conn.threads_user_id}/threads_insights?metric=followers_count`, token)
    ]);
    const m = Object.fromEntries((acc.data || []).map(x => [x.name, x]));
    const clicks = ((m.clicks && m.clicks.link_total_values) || []).map(v => ({ link_url: v.link_url, value: Number(v.value) || 0 }));
    await upsert(env, 'threads_account_metrics', [{
      metric_date: yday, views: metricValue(m.views), likes: metricValue(m.likes), replies: metricValue(m.replies),
      reposts: metricValue(m.reposts), quotes: metricValue(m.quotes), clicks, collected_at: now.toISOString()
    }], 'metric_date');
    // 팔로워 수는 '모은 날' 값으로 따로 (기간을 줄 수 없는 숫자)
    await upsert(env, 'threads_account_metrics', [{ metric_date: today, followers_count: metricValue((fol.data || [])[0]), collected_at: now.toISOString() }], 'metric_date');
    result.account = true;
  } catch (e) { result.errors.push(`계정 숫자: ${e.message}`); }

  await sb(env, 'threads_connection?id=eq.1', { method: 'PATCH', body: JSON.stringify({
    last_collect_at: now.toISOString(), last_error: result.errors.length ? result.errors.join(' / ').slice(0, 500) : null, updated_at: now.toISOString()
  }) });
  return result;
}

// ---------- 사이트에 보여 줄 자료 (최근 35일) ----------
async function insightsData(env) {
  let conn;
  try { conn = await loadConnection(env); }
  catch (e) { if (e.code === 'table_missing') return { status: 200, json: { ready: false, configured: configured(env) } }; throw e; }
  const from = kstDate(new Date(Date.now() - 35 * DAY).toISOString());
  const [posts, metrics, account] = await Promise.all([
    sb(env, `threads_posts?select=media_id,root_id,is_chain,permalink,text_head,posted_at,link_urls&posted_at=gte.${from}T00:00:00%2B09:00&order=posted_at.desc&limit=300`),
    sb(env, `threads_post_metrics?select=media_id,snapshot_date,views,likes,replies,reposts,quotes,shares&snapshot_date=gte.${from}&order=snapshot_date.desc&limit=3000`),
    sb(env, `threads_account_metrics?select=*&metric_date=gte.${from}&order=metric_date.asc&limit=100`)
  ]);
  // 게시물마다 가장 최근 스냅샷만
  const latest = new Map();
  for (const m of metrics || []) if (!latest.has(m.media_id)) latest.set(m.media_id, m);
  return { status: 200, json: {
    ready: true, configured: configured(env),
    connection: conn ? { username: conn.username, expires_at: conn.expires_at, refreshed_at: conn.refreshed_at, last_collect_at: conn.last_collect_at, last_error: conn.last_error } : null,
    posts: (posts || []).map(p => ({ ...p, metrics: latest.get(p.media_id) || null })),
    account: account || []
  } };
}

export async function handleInsightsRequest(body, env, request) {
  if (body.type === 'threads_connect_start') return connectStart(env, request);
  if (body.type === 'threads_collect_now') {
    try { return { status: 200, json: { result: await collectThreadsInsights(env) } }; }
    catch (e) { return { status: e.code === 'table_missing' ? 503 : 502, json: { error: e.message } }; }
  }
  return insightsData(env);
}
