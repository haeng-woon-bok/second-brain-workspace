// Cloudflare Worker: slack-second-brain (이름만 남음. Slack 멘션 경로는 2026-12-22 제거)
// 필요한 환경 변수: SUPABASE_URL, SUPABASE_KEY, GEMINI_API_KEY, WORK_KEY
// 바인딩: AI_LIMITER (Rate Limiting, wrangler.toml)

import { supabaseHeaders } from './lib.js';
import { handleWebDraft } from './draft.js';
import { DRAFT_TYPES, checkWorkKey, handleDraftRequest } from './drafts.js';
import { DRAFT_IMAGE_TYPES, handleDraftImageUpload, handleDraftImageRequest, sweepStaleDraftImages } from './draft-images.js';
import { NEWS_TYPES, handleNewsRequest } from './news.js';
import { handlePostDigests } from './digests.js';
import { getPublishDates, sortByPublished } from './published.js';
import { IMAGE_TYPES, MARK_TYPES, handleImageRequest } from './images.js';
import { initProfile, profileInfo } from './profile.js';
import { handleThreadsDraft, handleThreadsQueue, THREADS_TYPES, THREADS_KEY_TYPES } from './threads.js';
import { handleWaitlist } from './waitlist.js';
import { INSIGHT_TYPES, handleInsightsRequest, handleCallback, handleMetaCallback, collectThreadsInsights } from './threads-insights.js';
import { SCHEDULE_TYPES, handleScheduleRequest, publishDueThreads } from './threads-schedule.js';

// 아카이브 목록에 필요한 컬럼만 조회 (embedding·본문 전체 제외 → 응답 크기 대폭 감소)
const ARCHIVE_COLUMNS = 'id,created_at,title,summary,tags,source_url';
const ARCHIVE_LIMIT = 200;

// Gemini를 호출하는 웹 요청 타입 (Rate Limiting 대상)
const AI_TYPES = new Set(['web_draft', 'related_posts', 'post_digests', 'threads_draft', 'threads_queue_build']);

export default {
  async fetch(request, env, ctx) {
    initProfile(env);   // 이 Worker가 맡은 블로그 (BLOG_ID / BLOG_NAME)
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Work-Key',
    };
    const jsonResponse = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
    // 스레드 연결 (블로그 주인 전용): Threads 허용 후 돌아오는 곳, Meta의 연결 해제·데이터 삭제 알림
    const path = new URL(request.url).pathname;
    if (path === '/threads/callback' && request.method === 'GET') return handleCallback(request, env, ctx);
    if (path === '/threads/deauthorize' && request.method === 'POST') return handleMetaCallback(request, env, 'deauthorize');
    if (path === '/threads/delete' && request.method === 'POST') return handleMetaCallback(request, env, 'delete');
    if (path === '/threads/deleted') return new Response('스레드 연결 정보(토큰)를 지웠습니다. Your Threads connection data has been deleted.', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    if (request.method !== 'POST') return new Response('OK', { status: 200 });
    // 초안 사진 올리기: 본문이 JPEG 바이트라서 JSON을 읽기 전에 따로 처리 (작업 키 확인도 그 안에서, 본문 읽기 전에)
    if (path === '/draft-image') {
      const r = await handleDraftImageUpload(request, env);
      return jsonResponse(r.json, r.status);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }

    // Rate Limiting: IP당 분당 10회 (Gemini 호출 요청만)
    if (AI_TYPES.has(body.type) && env.AI_LIMITER) {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const { success } = await env.AI_LIMITER.limit({ key: `${body.type}:${ip}` });
      if (!success) return jsonResponse({ error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' }, 429);
    }

    // 첫 화면: 내 글 목록 + 블로그 정보 (뉴스 조회는 2026-12-22 화면에서 빼면서 제거 → 초기 로딩 경량화)
    if (body.type === 'get_init_data') {
      let archives = [];
      // 네이버 발행일은 글 목록 조회와 동시에 (6시간 캐시)
      const publishDatesPromise = getPublishDates(ctx);
      try {
        const sbRes = await fetch(
          `${env.SUPABASE_URL}/rest/v1/my_insights?select=${ARCHIVE_COLUMNS}&order=id.desc&limit=${ARCHIVE_LIMIT}`,
          { headers: supabaseHeaders(env) }
        );
        if (sbRes.ok) archives = sortByPublished(await sbRes.json(), await publishDatesPromise);
      } catch (e) {}
      return jsonResponse({ archives, profile: profileInfo() });
    }

    if (body.type === 'post_digests') {
      try {
        const { status, json } = await handlePostDigests(body, env);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    if (NEWS_TYPES.has(body.type)) {
      try {
        const { status, json } = await handleNewsRequest(body, env, ctx);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    if (IMAGE_TYPES.has(body.type)) {
      // ★·숨기기·복사 횟수 저장은 작업 키가 맞을 때만
      if (MARK_TYPES.has(body.type)) {
        const auth = await checkWorkKey(request, env);
        if (auth === 'not_configured') return jsonResponse({ error: '서버에 작업 키(WORK_KEY)가 아직 설정되지 않았습니다.', code: 'work_key_not_configured' }, 503);
        if (auth !== 'ok') {
          if (env.AI_LIMITER) {
            const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
            const { success } = await env.AI_LIMITER.limit({ key: `auth:${ip}` });
            if (!success) return jsonResponse({ error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' }, 429);
          }
          return jsonResponse({ error: '작업 키가 올바르지 않습니다.', code: 'work_key_invalid' }, 401);
        }
      }
      try {
        const r = await handleImageRequest(body, env, ctx);
        if (r.binary) return new Response(r.binary, { status: 200, headers: { ...corsHeaders, 'Content-Type': r.contentType, 'Cache-Control': 'private, max-age=3600' } });
        return jsonResponse(r.json, r.status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    if (THREADS_TYPES.has(body.type)) {
      if (THREADS_KEY_TYPES.has(body.type)) {
        const auth = await checkWorkKey(request, env);
        if (auth === 'not_configured') return jsonResponse({ error: '서버에 작업 키(WORK_KEY)가 아직 설정되지 않았습니다.', code: 'work_key_not_configured' }, 503);
        if (auth !== 'ok') {
          if (env.AI_LIMITER) {
            const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
            const { success } = await env.AI_LIMITER.limit({ key: `auth:${ip}` });
            if (!success) return jsonResponse({ error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' }, 429);
          }
          return jsonResponse({ error: '작업 키가 올바르지 않습니다.', code: 'work_key_invalid' }, 401);
        }
      }
      try {
        const { status, json } = await handleThreadsQueue(body, env, ctx);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    // 얼리 액세스 신청 (랜딩 페이지, 로그인 없이). wrangler.toml WAITLIST_OPEN = "true" 일 때만 받음
    if (body.type === 'waitlist_join') {
      if (String(env.WAITLIST_OPEN || '') !== 'true') return jsonResponse({ error: '아직 신청을 받지 않습니다. 곧 열 예정입니다.', code: 'waitlist_closed' }, 503);
      if (env.AI_LIMITER) {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        const { success } = await env.AI_LIMITER.limit({ key: `waitlist:${ip}` });
        if (!success) return jsonResponse({ error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' }, 429);
      }
      try {
        const { status, json } = await handleWaitlist(body, env);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    if (INSIGHT_TYPES.has(body.type) || SCHEDULE_TYPES.has(body.type)) {
      const auth = await checkWorkKey(request, env);
      if (auth === 'not_configured') return jsonResponse({ error: '서버에 작업 키(WORK_KEY)가 아직 설정되지 않았습니다.', code: 'work_key_not_configured' }, 503);
      if (auth !== 'ok') {
        if (env.AI_LIMITER) {
          const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
          const { success } = await env.AI_LIMITER.limit({ key: `auth:${ip}` });
          if (!success) return jsonResponse({ error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' }, 429);
        }
        return jsonResponse({ error: '작업 키가 올바르지 않습니다.', code: 'work_key_invalid' }, 401);
      }
      try {
        const { status, json } = SCHEDULE_TYPES.has(body.type) ? await handleScheduleRequest(body, env) : await handleInsightsRequest(body, env, request);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    if (body.type === 'threads_draft') {
      try {
        const { status, json } = await handleThreadsDraft(body, env, ctx);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    if (body.type === 'web_draft') {
      try {
        const { status, json } = await handleWebDraft(body, env, ctx);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    // 초안 사진 (목록·내려받기·이름 바꾸기·지우기): 작업 키가 맞을 때만. 내 환경에서만 켜짐 (DRAFT_IMAGES)
    if (DRAFT_IMAGE_TYPES.has(body.type)) {
      if (String(env.DRAFT_IMAGES || '') !== 'on') return jsonResponse({ error: '사진 동기화가 꺼져 있습니다.', code: 'draft_images_off' }, 403);
      const auth = await checkWorkKey(request, env);
      if (auth === 'not_configured') return jsonResponse({ error: '서버에 작업 키(WORK_KEY)가 아직 설정되지 않았습니다.', code: 'work_key_not_configured' }, 503);
      if (auth !== 'ok') {
        if (env.AI_LIMITER) {
          const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
          const { success } = await env.AI_LIMITER.limit({ key: `auth:${ip}` });
          if (!success) return jsonResponse({ error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' }, 429);
        }
        return jsonResponse({ error: '작업 키가 올바르지 않습니다.', code: 'work_key_invalid' }, 401);
      }
      try {
        const r = await handleDraftImageRequest(body, env);
        if (r.binary) return new Response(r.binary, { status: 200, headers: { ...corsHeaders, 'Content-Type': r.contentType, 'Cache-Control': 'no-store' } });
        return jsonResponse(r.json, r.status);
      } catch (e) {
        return jsonResponse({ error: e.message }, 502);
      }
    }

    if (DRAFT_TYPES.has(body.type)) {
      const auth = await checkWorkKey(request, env);
      if (auth === 'not_configured') {
        return jsonResponse({ error: '서버에 작업 키(WORK_KEY)가 아직 설정되지 않았습니다.', code: 'work_key_not_configured' }, 503);
      }
      if (auth !== 'ok') {
        // 키 추측 방지: 실패한 시도도 IP당 분당 10회로 제한
        if (env.AI_LIMITER) {
          const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
          const { success } = await env.AI_LIMITER.limit({ key: `auth:${ip}` });
          if (!success) return jsonResponse({ error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' }, 429);
        }
        return jsonResponse({ error: '작업 키가 올바르지 않습니다.', code: 'work_key_invalid' }, 401);
      }
      try {
        const { status, json } = await handleDraftRequest(body, env, ctx);
        return jsonResponse(json, status);
      } catch (e) {
        return jsonResponse({ error: e.message }, e.status === 401 || e.status === 403 ? 500 : 502);
      }
    }

    return jsonResponse({ error: 'Invalid request' }, 400);
  },

  // Cron (wrangler.toml [triggers]) — 연결 전이면 아무것도 안 함
  // - '30 22 * * *' 매일 아침: 스레드 인사이트 모으기
  // - '*/15 * * * *' 15분마다: 시간이 된 스레드 예약 글 올리기
  async scheduled(event, env, ctx) {
    initProfile(env);
    if (event.cron === '30 22 * * *') {
      ctx.waitUntil(collectThreadsInsights(env).then(
        r => console.log('스레드 인사이트 수집:', JSON.stringify(r)),
        e => console.warn('스레드 인사이트 수집 실패:', e.message)
      ));
      // 발행 완료·삭제된 초안에 남은 사진 정리 (정리가 실패했을 때의 안전망. DRAFT_IMAGES가 꺼진 환경에서는 아무것도 안 함)
      ctx.waitUntil(sweepStaleDraftImages(env).then(
        r => { if (r.cleared) console.log('초안 사진 정리:', JSON.stringify(r)); },
        e => console.warn('초안 사진 정리 실패:', e.message)
      ));
      return;
    }
    ctx.waitUntil(publishDueThreads(env).then(
      r => { if (r.due) console.log('스레드 예약 게시:', JSON.stringify(r)); },
      e => console.warn('스레드 예약 게시 실패:', e.message)
    ));
  }
};
