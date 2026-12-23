// 초안 저장 API (설계 docs/REVIEW_DESIGN.md 3단계)
// 모든 요청은 X-Work-Key 헤더가 Worker Secret WORK_KEY와 일치해야 한다.
//
// type: drafts_list | draft_get | draft_save | draft_archive | feedback_add | feedback_list | feedback_update
// 초안 상태: writing(작성 중) · reviewed(예전 첨삭 기록, 화면에서는 작성 중) · published(발행 완료, published_url 선택) · archived(삭제)
// (첨삭 기능은 2026-12-22 제거. DB의 draft_reviews 표와 기록은 그대로 둠)

import { supabaseHeaders } from './lib.js';
import { clearDraftImages } from './draft-images.js';

// 작업 키가 있어야 하는 요청 (초안 + 건의하기)
export const DRAFT_TYPES = new Set(['drafts_list', 'draft_get', 'draft_save', 'draft_archive', 'feedback_add', 'feedback_list', 'feedback_update']);

// 건의하기 표(public.feedback)가 아직 없을 때 안내
export const FEEDBACK_TABLE_MISSING = { error: '건의하기 테이블이 아직 준비되지 않았습니다.', code: 'table_missing' };

const LIMITS = { title: 300, memo: 20000, body: 30000, tags: 500 };

// ---------- 작업 키 ----------
async function sha256(s) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s))));
}

// 반환: 'ok' | 'not_configured' | 'invalid'
// 콘솔/파이프로 Secret을 넣을 때 섞이는 줄바꿈·BOM 제거
const cleanKey = (s) => String(s || '').replace(/^﻿/, '').trim();

export async function checkWorkKey(request, env) {
  const expected = cleanKey(env.WORK_KEY);
  if (!expected) return 'not_configured';
  const given = cleanKey(request.headers.get('X-Work-Key'));
  if (!given) return 'invalid';
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  const equal = crypto.subtle.timingSafeEqual
    ? crypto.subtle.timingSafeEqual(a, b)
    : a.every((v, i) => v === b[i]);
  return equal ? 'ok' : 'invalid';
}

// ---------- Supabase REST ----------
async function sb(env, path, { method = 'GET', body, prefer } = {}) {
  const headers = { ...supabaseHeaders(env), 'Content-Type': 'application/json' };
  if (prefer) headers['Prefer'] = prefer;
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.hint)) || `HTTP ${res.status}`;
    const err = new Error(`DB 오류: ${msg}`);
    err.status = res.status;
    err.code = data && typeof data === 'object' ? data.code || null : null;
    throw err;
  }
  return data;
}

// PostgREST: 표가 없으면 PGRST205("Could not find the table ... in the schema cache") 또는 42P01("relation ... does not exist")
// (컬럼이 없다는 오류도 비슷한 문구라 '표'일 때만 골라냄)
export function isTableMissing(e) {
  if (!e) return false;
  if (e.code === 'PGRST205' || e.code === '42P01') return true;
  return /could not find the table|\brelation\b.*does not exist/i.test(String(e.message || ''));
}

function toId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function clip(v, max) {
  return String(v ?? '').slice(0, max);
}

export function sanitizeDraft(input) {
  const out = {};
  for (const k of ['title', 'memo', 'body', 'tags']) {
    if (input[k] !== undefined) out[k] = clip(input[k], LIMITS[k]);
  }
  if (input.news !== undefined) {
    const n = input.news;
    out.news = n && typeof n === 'object' && n.title
      ? { title: clip(n.title, 300), summary: clip(n.summary, 1000), link: clip(n.link, 1000) }
      : null;
  }
  if (input.status !== undefined && ['writing', 'reviewed', 'published'].includes(input.status)) out.status = input.status;
  if (input.ai_ratio !== undefined) {
    const r = Number(input.ai_ratio);
    out.ai_ratio = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : null;
  }
  if (input.published_url !== undefined) {
    const u = String(input.published_url || '');
    out.published_url = /^https?:\/\//.test(u) ? clip(u, 500) : null;
  }
  return out;
}

// ---------- handlers ----------
// 건의하기: 남길 때의 화면 정보는 정해진 항목만 짧게 저장
function sanitizeFeedbackContext(c) {
  const x = c && typeof c === 'object' ? c : {};
  return {
    draft_id: toId(x.draft_id),
    draft_title: clip(x.draft_title, 120),
    body_chars: Number.isFinite(Number(x.body_chars)) ? Math.max(0, Math.min(100000, Math.round(Number(x.body_chars)))) : null,
    screen: clip(x.screen, 200),
    ua: clip(x.ua, 200)
  };
}

// 발행 완료·삭제된 초안의 사진을 뒤에서 지움: 지우기가 실패해도 상태 변경은 그대로 성공 (남은 사진은 아침 작업이 다시 지움)
function cleanLater(env, ctx, id) {
  const job = Promise.resolve().then(() => clearDraftImages(env, id)).catch(e => console.warn('초안 사진 정리 실패:', id, e.message));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
}

export async function handleDraftRequest(body, env, ctx) {
  if (String(body.type || '').startsWith('feedback_')) {
    try {
      return await handleFeedback(body, env);
    } catch (e) {
      if (isTableMissing(e)) return { status: 503, json: { ...FEEDBACK_TABLE_MISSING } };
      throw e;
    }
  }
  return handleDraft(body, env, ctx);
}

async function handleFeedback(body, env) {
  switch (body.type) {
    case 'feedback_add': {
      const message = String(body.message || '').trim().slice(0, 2000);
      if (message.length < 2) return { status: 400, json: { error: '건의 내용을 적어 주세요.' } };
      const rows = await sb(env, 'feedback', {
        method: 'POST', prefer: 'return=representation',
        body: { message, context: sanitizeFeedbackContext(body.context) }
      });
      return { status: 200, json: { id: rows[0]?.id } };
    }

    case 'feedback_list': {
      const rows = await sb(env, 'feedback?select=id,created_at,updated_at,message,context,status,reply&order=created_at.desc&limit=100');
      return { status: 200, json: { feedback: rows } };
    }

    case 'feedback_update': {
      const id = toId(body.id);
      if (!id) return { status: 400, json: { error: 'id가 필요합니다.' } };
      const patch = { updated_at: new Date().toISOString() };
      if (['new', 'done'].includes(body.status)) patch.status = body.status;
      if (body.reply !== undefined) patch.reply = clip(body.reply, 1000) || null;
      const rows = await sb(env, `feedback?id=eq.${id}`, { method: 'PATCH', prefer: 'return=representation', body: patch });
      if (!rows.length) return { status: 404, json: { error: '건의를 찾을 수 없습니다.' } };
      return { status: 200, json: { feedback: rows[0] } };
    }
  }
  return { status: 400, json: { error: 'Invalid request' } };
}

// 초안 목록: 작성 중(최근 50개)과 발행 완료(최근 500개)를 따로 조회 → 발행 완료가 쌓여도 작성 중 초안이 밀려나지 않음
// 발행 완료는 메모를 빼고 가볍게 읽되, 제목이 없는 글만 메모를 더 읽음 (목록 이름으로 씀)
async function listDrafts(env) {
  const cols = 'id,title,status,ai_ratio,published_url,updated_at,created_at';
  const [writing, published] = await Promise.all([
    sb(env, `drafts?select=${cols},memo&status=in.(writing,reviewed)&order=updated_at.desc&limit=50`),
    sb(env, `drafts?select=${cols}&status=eq.published&order=updated_at.desc&limit=500`)
  ]);
  const byId = new Map();   // 두 조회 사이에 상태가 바뀐 초안도 한 번만
  for (const r of [...writing, ...published]) byId.set(r.id, { ...byId.get(r.id), ...r });
  const nameless = [...byId.values()].filter(r => r.memo === undefined && !String(r.title || '').trim()).map(r => toId(r.id)).filter(Boolean).slice(0, 50);
  if (nameless.length) {
    const memos = await sb(env, `drafts?select=id,memo&id=in.(${nameless.join(',')})`);
    for (const m of memos) if (byId.has(m.id)) byId.get(m.id).memo = m.memo;
  }
  return [...byId.values()]
    .sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0))
    .map(r => ({ ...r, memo: String(r.memo || '').slice(0, 80) }));
}

async function handleDraft(body, env, ctx) {
  switch (body.type) {
    case 'drafts_list':
      return { status: 200, json: { drafts: await listDrafts(env) } };

    case 'draft_get': {
      const id = toId(body.id);
      if (!id) return { status: 400, json: { error: 'id가 필요합니다.' } };
      const rows = await sb(env, `drafts?select=*&id=eq.${id}`);
      if (!rows.length) return { status: 404, json: { error: '초안을 찾을 수 없습니다.' } };
      return { status: 200, json: { draft: rows[0] } };
    }

    case 'draft_save': {
      const fields = sanitizeDraft(body.draft || {});
      const id = toId(body.id);
      const now = new Date().toISOString();

      if (!id) {
        const rows = await sb(env, 'drafts', { method: 'POST', body: { ...fields, updated_at: now }, prefer: 'return=representation' });
        return { status: 200, json: { id: rows[0].id, updated_at: rows[0].updated_at, created: true } };
      }

      // 상태·발행 주소만 바꿀 때(발행 완료 처리)는 updated_at을 그대로 둠: 글을 마지막으로 고친 날이 남고, 열려 있는 다른 탭의 저장과도 부딪히지 않음
      const keys = Object.keys(fields);
      const statusOnly = keys.length > 0 && keys.every(k => k === 'status' || k === 'published_url');
      const patch = statusOnly ? fields : { ...fields, updated_at: now };

      // 낙관적 잠금: 클라이언트가 마지막으로 본 updated_at과 다르면 409 (다른 기기에서 수정됨)
      let filter = `drafts?id=eq.${id}`;
      if (body.base_updated_at && !body.force) filter += `&updated_at=eq.${encodeURIComponent(body.base_updated_at)}`;
      const rows = await sb(env, filter, { method: 'PATCH', body: patch, prefer: 'return=representation' });
      if (rows.length) {
        if (fields.status === 'published') cleanLater(env, ctx, id);
        return { status: 200, json: { id, updated_at: rows[0].updated_at, created: false } };
      }

      const current = await sb(env, `drafts?select=*&id=eq.${id}`);
      if (!current.length) return { status: 404, json: { error: '초안을 찾을 수 없습니다.' } };
      return { status: 409, json: { error: '다른 곳에서 먼저 수정된 초안입니다.', draft: current[0] } };
    }

    case 'draft_archive': {
      const id = toId(body.id);
      if (!id) return { status: 400, json: { error: 'id가 필요합니다.' } };
      await sb(env, `drafts?id=eq.${id}`, { method: 'PATCH', body: { status: 'archived', updated_at: new Date().toISOString() } });
      cleanLater(env, ctx, id);
      return { status: 200, json: { id, archived: true } };
    }
  }
  return { status: 400, json: { error: 'Invalid request' } };
}
