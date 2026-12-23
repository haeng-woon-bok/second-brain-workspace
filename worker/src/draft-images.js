// 초안 사진 동기화 (폰에서 담은 사진이 PC의 같은 초안에도 보이게). 내 환경 전용: wrangler.toml [vars] DRAFT_IMAGES = "on"
// 사진 자체는 비공개 버킷(image-store.js)에 두고, 이 Worker가 작업 키를 확인한 뒤에만 올리고 내려 준다.
//
//   POST /draft-image?draft=<초안 번호>&slot=<slot_id>   본문은 JPEG 바이트 그대로 (JSON이 아님 → index.js가 JSON 읽기 전에 분기)
//   JSON: draft_image_list · draft_image_get · draft_image_move · draft_image_delete
//
// 검사 순서(올리기): ① 기능 켜짐 ② 작업 키(본문을 읽기 전에) ③ 초안 번호·slot_id 모양 ④ 2MB 이하·JPEG·EXIF 없음
//                   ⑤ 작성 중인 초안이고 사진이 15장 미만 ⑥ 버킷이 비공개 ⑦ 경로는 여기서 조립
// 사진 경로는 `drafts/<초안 번호>/<slot_id>.jpg` 한 가지뿐이고, 클라이언트가 보낸 문자열을 그대로 쓰지 않는다.

import { supabaseHeaders } from './lib.js';
import { checkWorkKey } from './drafts.js';
import * as store from './image-store.js';

export const DRAFT_IMAGE_TYPES = new Set(['draft_image_list', 'draft_image_get', 'draft_image_move', 'draft_image_delete']);
export const MAX_PHOTOS = 15;
export const MAX_BYTES = store.MAX_BYTES;

// slot_id 예: mb3k2x4q9a7c.p2-7-1-9f3a1c22  (사진 번호표 . 종류(짤 m·사진 p·도표 d·이미지 i) + 순서 - 개수 - 대표 - 설명 해시)
export const SLOT_RE = /^[a-z0-9]{10,20}\.[mpdi]\d{1,2}-\d{1,2}-[01]-[0-9a-f]{8}$/;

const json = (status, obj) => ({ status, json: obj });
const OFF = () => json(403, { error: '사진 동기화가 꺼져 있습니다.', code: 'draft_images_off' });
const isOn = (env) => String(env.DRAFT_IMAGES || '') === 'on';

function toId(v) {
  const s = String(v ?? '');
  const n = /^\d{1,12}$/.test(s) ? Number(s) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
const keyOf = (draftId, slot) => `drafts/${draftId}/${slot}.jpg`;
const slotOfName = (name) => (String(name).endsWith('.jpg') ? String(name).slice(0, -4) : null);

// JPEG 맨 앞부분만 훑어 CPU를 거의 쓰지 않음. 반환: null(통과) | 'not_jpeg' | 'has_exif'
export function checkJpeg(b) {
  if (!b || b.length < 4 || b[0] !== 0xFF || b[1] !== 0xD8 || b[2] !== 0xFF) return 'not_jpeg';
  for (let i = 2; i + 3 < b.length && b[i] === 0xFF; i += 2 + (b[i + 2] << 8 | b[i + 3])) {
    if (b[i + 1] === 0xE1) return 'has_exif';          // EXIF·XMP (위치 정보가 들어갈 수 있는 구간)
    if (b[i + 1] === 0xDA) return null;                // 그림 데이터 시작 → 통과
  }
  return 'not_jpeg';
}

// 작업 키 확인. 맞으면 null, 아니면 { status, json }. 틀린 시도는 IP당 분당 10회로 제한(추측 방지)
async function authorize(request, env) {
  const auth = await checkWorkKey(request, env);
  if (auth === 'ok') return null;
  if (auth === 'not_configured') return json(503, { error: '서버에 작업 키(WORK_KEY)가 아직 설정되지 않았습니다.', code: 'work_key_not_configured' });
  if (env.AI_LIMITER) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.AI_LIMITER.limit({ key: `auth:${ip}` });
    if (!success) return json(429, { error: '요청이 너무 많습니다. 1분 뒤 다시 시도해 주세요.' });
  }
  return json(401, { error: '작업 키가 올바르지 않습니다.', code: 'work_key_invalid' });
}

// 초안 상태: { status, updated_at } | null(없음)
async function draftInfo(env, id) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/drafts?select=status,updated_at&id=eq.${id}`, { headers: supabaseHeaders(env) });
  if (!res.ok) throw new Error(`DB 오류: HTTP ${res.status}`);
  const rows = await res.json();
  return rows.length ? rows[0] : null;
}
const inProgress = (d) => !!d && (d.status === 'writing' || d.status === 'reviewed' || !d.status);

// 본문을 상한까지만 읽음 (Content-Length를 속여도 2MB를 넘으면 멈춤). 넘으면 null
async function readCapped(request, max) {
  const len = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(len) && len > max) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch (e) {} return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

function storeFailure(e) {
  if (e instanceof store.StoreError) {
    if (e.code === 'bucket_public') return json(503, { error: e.message, code: 'bucket_public' });
    if (e.code === 'bucket_create_failed') return json(503, { error: '사진 저장소를 준비하지 못했습니다.', code: 'bucket_unavailable' });
    return json(502, { error: '사진 저장소가 응답하지 않습니다.', code: e.code });
  }
  return json(502, { error: e.message || '사진 저장소 오류', code: 'store_failed' });
}

// ---------- 올리기: POST /draft-image?draft=&slot= ----------
export async function handleDraftImageUpload(request, env) {
  if (!isOn(env)) return OFF();                                           // ①
  const denied = await authorize(request, env);                          // ② (본문은 아직 읽지 않음)
  if (denied) return denied;
  const url = new URL(request.url);
  const draftId = toId(url.searchParams.get('draft'));                   // ③
  const slot = url.searchParams.get('slot') || '';
  if (!draftId) return json(400, { error: '초안 번호가 올바르지 않습니다.', code: 'bad_draft' });
  if (!SLOT_RE.test(slot)) return json(400, { error: '사진 이름이 올바르지 않습니다.', code: 'bad_slot' });

  const bytes = await readCapped(request, MAX_BYTES);                    // ④
  if (!bytes) return json(413, { error: '사진은 2MB 이하여야 합니다.', code: 'too_large' });
  const bad = checkJpeg(bytes);
  if (bad === 'not_jpeg') return json(415, { error: 'JPEG 사진만 올릴 수 있습니다.', code: 'not_jpeg' });
  if (bad === 'has_exif') return json(422, { error: '위치 정보(EXIF)가 든 사진은 올릴 수 없습니다.', code: 'has_exif' });

  try {
    const draft = await draftInfo(env, draftId);                         // ⑤
    if (!draft) return json(404, { error: '초안을 찾을 수 없습니다.', code: 'draft_not_found' });
    if (!inProgress(draft)) return json(409, { error: '작성 중인 초안에만 사진을 올립니다.', code: 'draft_closed' });
    const have = await store.list(env, `drafts/${draftId}`);
    const mine = `${slot}.jpg`;
    if (have.length >= MAX_PHOTOS && !have.some(f => f.name === mine)) return json(409, { error: `사진은 초안마다 ${MAX_PHOTOS}장까지입니다.`, code: 'too_many' });

    await store.ensurePrivateBucket(env, { create: true });               // ⑥ (없으면 한 번 만들고, 공개면 거절)
    await store.put(env, keyOf(draftId, slot), bytes);                    // ⑦
    return json(200, { ok: true, slot, size: bytes.length });
  } catch (e) {
    return storeFailure(e);
  }
}

// ---------- JSON 요청 4개: 작업 키는 index.js가 확인한 뒤 호출 ----------
// 반환: { status, json } 또는 { status:200, binary: ReadableStream, contentType } (내려받기)
export async function handleDraftImageRequest(body, env) {
  if (!isOn(env)) return OFF();
  const draftId = toId(body.draft_id);
  if (!draftId) return json(400, { error: '초안 번호가 올바르지 않습니다.', code: 'bad_draft' });
  try {
    switch (body.type) {
      case 'draft_image_list': {
        const draft = await draftInfo(env, draftId);
        if (!draft) return json(404, { error: '초안을 찾을 수 없습니다.', code: 'draft_not_found' });
        const files = await store.list(env, `drafts/${draftId}`);
        const images = files.map(f => ({ slot: slotOfName(f.name), updated_at: f.updated_at, size: f.size })).filter(f => f.slot && SLOT_RE.test(f.slot));
        return json(200, { draft: { status: draft.status || 'writing', updated_at: draft.updated_at || null }, images });
      }
      case 'draft_image_get': {
        const slot = String(body.slot || '');
        if (!SLOT_RE.test(slot)) return json(400, { error: '사진 이름이 올바르지 않습니다.', code: 'bad_slot' });
        const res = await store.get(env, keyOf(draftId, slot));
        if (!res) return json(404, { error: '사진을 찾을 수 없습니다.', code: 'not_found' });
        return { status: 200, binary: res.body, contentType: 'image/jpeg' };
      }
      case 'draft_image_move': {
        const from = String(body.from || ''), to = String(body.to || '');
        if (!SLOT_RE.test(from) || !SLOT_RE.test(to)) return json(400, { error: '사진 이름이 올바르지 않습니다.', code: 'bad_slot' });
        if (from === to) return json(200, { ok: true, moved: false });
        const draft = await draftInfo(env, draftId);
        if (!draft) return json(404, { error: '초안을 찾을 수 없습니다.', code: 'draft_not_found' });
        if (!inProgress(draft)) return json(409, { error: '작성 중인 초안에서만 바꿀 수 있습니다.', code: 'draft_closed' });
        const moved = await store.move(env, keyOf(draftId, from), keyOf(draftId, to));
        return moved ? json(200, { ok: true, moved: true }) : json(404, { error: '사진을 찾을 수 없습니다.', code: 'not_found' });
      }
      case 'draft_image_delete': {
        const slots = Array.isArray(body.slots) ? body.slots.map(String) : null;
        if (!slots || !slots.length || slots.length > MAX_PHOTOS || !slots.every(s => SLOT_RE.test(s))) return json(400, { error: '지울 사진 목록이 올바르지 않습니다.', code: 'bad_slot' });
        const removed = await store.remove(env, [...new Set(slots)].map(s => keyOf(draftId, s)));
        return json(200, { ok: true, removed });
      }
    }
  } catch (e) {
    return storeFailure(e);
  }
  return json(400, { error: 'Invalid request' });
}

// ---------- 정리 ----------
// 발행 완료·삭제된 초안의 사진을 모두 지움 (drafts.js가 ctx.waitUntil로 부름). 기능이 꺼져 있으면 아무것도 하지 않음
export async function clearDraftImages(env, draftId) {
  if (!isOn(env)) return 0;
  const id = toId(draftId);
  if (!id) return 0;
  const files = await store.list(env, `drafts/${id}`);
  return store.remove(env, files.map(f => `drafts/${id}/${f.name}`));
}

// 아침 작업(30 22 * * *)에서: 사진이 남은 초안 중 발행 완료·삭제됨·없어진 초안의 사진을 지움 (정리가 실패했을 때의 안전망)
// 초안 상태를 읽지 못하면 아무것도 지우지 않는다. 한 번에 최대 200개 초안까지.
export async function sweepStaleDraftImages(env) {
  if (!isOn(env)) return { checked: 0, cleared: 0, files: 0 };
  const ids = (await store.listFolders(env, 'drafts', 200)).map(toId).filter(Boolean);
  if (!ids.length) return { checked: 0, cleared: 0, files: 0 };
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/drafts?select=id,status&id=in.(${ids.join(',')})`, { headers: supabaseHeaders(env) });
  if (!res.ok) throw new Error(`DB 오류: HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('초안 상태를 읽지 못했습니다');
  const status = new Map(rows.map(r => [Number(r.id), r.status]));
  let cleared = 0, files = 0;
  for (const id of ids) {
    const s = status.get(id);                          // undefined = 초안이 없어짐
    if (s === 'writing' || s === 'reviewed') continue;
    files += await clearDraftImages(env, id);
    cleared++;
  }
  return { checked: ids.length, cleared, files };
}
