// 초안 사진 저장소 (Supabase Storage 비공개 버킷 `draft-images`)
// 저장소를 R2 등으로 바꿀 때는 이 파일만 고치면 되도록, 바깥에는 아래 함수만 보여 준다:
//   ensurePrivateBucket · put · get · list · move · remove
// 경로(key)는 호출하는 쪽(draft-images.js)이 검사한 값으로 조립해서 넘긴다. 여기서는 구간마다 한 번 더 인코딩만 한다.
//
// 쓰는 Supabase Storage 주소 (storage-api 소스에서 확인, 2026-12-23):
//   GET    /storage/v1/bucket/{id}                              버킷 정보 (public 여부)
//   POST   /storage/v1/bucket                                   버킷 만들기
//   POST   /storage/v1/object/{bucket}/{path}                   올리기 (x-upsert: true 이면 덮어씀)
//   GET    /storage/v1/object/authenticated/{bucket}/{path}     내려받기 (서비스 키)
//   POST   /storage/v1/object/list/{bucket}                     목록 { prefix, limit, offset }
//   POST   /storage/v1/object/move                              이름 바꾸기 { bucketId, sourceKey, destinationKey }
//   DELETE /storage/v1/object/{bucket}                          지우기 { prefixes: [...] }

import { supabaseHeaders } from './lib.js';

export const BUCKET = 'draft-images';
export const MAX_BYTES = 2 * 1024 * 1024;
const PAGE = 100;

export class StoreError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status || 0; }
}

const root = (env) => `${String(env.SUPABASE_URL || '').replace(/\/+$/, '')}/storage/v1`;
const enc = (key) => String(key).split('/').map(encodeURIComponent).join('/');
const headers = (env, extra) => ({ ...supabaseHeaders(env), ...extra });

async function call(env, path, init) {
  try { return await fetch(`${root(env)}${path}`, init); }
  catch (e) { throw new StoreError('store_unreachable', `저장소에 연결하지 못했습니다: ${e.message}`); }
}
async function fail(res, what) {
  let detail = '';
  try { const j = await res.json(); detail = j.message || j.error || ''; } catch (e) {}
  throw new StoreError('store_failed', `${what} 실패 (HTTP ${res.status}${detail ? `: ${detail}` : ''})`, res.status);
}

// Supabase는 없는 버킷에 404(또는 본문에 statusCode '404'인 400)를 줌
async function isMissing(res) {
  if (res.status === 404) return true;
  if (res.status !== 400) return false;
  try { const j = await res.clone().json(); return String(j.statusCode) === '404'; } catch (e) { return false; }
}

// 버킷이 비공개인지 확인한 결과를 잠깐(60초) 기억: 같은 Worker 안에서 요청마다 다시 묻지 않게
const verified = new Map();   // SUPABASE_URL → 확인한 시각(ms)
const VERIFIED_MS = 60 * 1000;
export function resetStoreCache() { verified.clear(); }

// 반환: 'ok' | 'missing' (create가 false일 때 없으면). 공개 버킷이면 StoreError('bucket_public')
// create가 true이면 없을 때 한 번 만든다 (비공개 · 2MB · JPEG만)
export async function ensurePrivateBucket(env, { create = false } = {}) {
  const now = Date.now(), seen = verified.get(env.SUPABASE_URL);
  if (seen && now - seen < VERIFIED_MS) return 'ok';
  let res = await call(env, `/bucket/${BUCKET}`, { headers: headers(env) });
  if (await isMissing(res)) {
    if (!create) return 'missing';
    const made = await call(env, '/bucket', {
      method: 'POST', headers: headers(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false, file_size_limit: MAX_BYTES, allowed_mime_types: ['image/jpeg'] })
    });
    // 동시에 만들어 이미 있다는 답(409 또는 본문 409)은 다시 조회해서 확인
    if (!made.ok && !(await madeByOther(made))) {
      throw new StoreError('bucket_create_failed', `버킷을 만들지 못했습니다 (HTTP ${made.status})`, made.status);
    }
    res = await call(env, `/bucket/${BUCKET}`, { headers: headers(env) });
  }
  if (!res.ok) await fail(res, '버킷 확인');
  const info = await res.json().catch(() => ({}));
  if (info.public !== false) throw new StoreError('bucket_public', '사진 버킷이 공개로 되어 있어 사용하지 않습니다.');
  verified.set(env.SUPABASE_URL, now);
  return 'ok';
}
async function madeByOther(res) {
  if (res.status === 409) return true;
  try { const j = await res.clone().json(); return String(j.statusCode) === '409'; } catch (e) { return false; }
}

export async function put(env, key, bytes) {
  const res = await call(env, `/object/${BUCKET}/${enc(key)}`, {
    method: 'POST', body: bytes,
    headers: headers(env, { 'Content-Type': 'image/jpeg', 'x-upsert': 'true', 'Cache-Control': 'no-store' })
  });
  if (!res.ok) await fail(res, '사진 올리기');
}

// 반환: Response(본문은 스트림 그대로) 또는 null(없음)
export async function get(env, key) {
  const res = await call(env, `/object/authenticated/${BUCKET}/${enc(key)}`, { headers: headers(env) });
  if (res.ok) return res;
  if (await isMissing(res)) return null;
  await fail(res, '사진 내려받기');
}

// prefix 바로 아래의 파일 목록 [{ name, updated_at, size }] (폴더는 뺌). 버킷이 없으면 []
export async function list(env, prefix) {
  const out = [];
  for (let offset = 0; ; offset += PAGE) {
    const res = await call(env, `/object/list/${BUCKET}`, {
      method: 'POST', headers: headers(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } })
    });
    if (await isMissing(res)) return out;
    if (!res.ok) await fail(res, '사진 목록');
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) throw new StoreError('store_failed', '사진 목록 응답이 올바르지 않습니다.');
    for (const r of rows) {
      if (r && r.id && r.name) out.push({ name: r.name, updated_at: r.updated_at || r.created_at || null, size: Number(r.metadata && r.metadata.size) || 0 });
    }
    if (rows.length < PAGE || offset > 10000) return out;
  }
}
// prefix 바로 아래의 폴더 이름들 (예: drafts/ 아래의 초안 번호). 버킷이 없으면 []
export async function listFolders(env, prefix, max = 500) {
  const out = [];
  for (let offset = 0; out.length < max; offset += PAGE) {
    const res = await call(env, `/object/list/${BUCKET}`, {
      method: 'POST', headers: headers(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } })
    });
    if (await isMissing(res)) return out;
    if (!res.ok) await fail(res, '폴더 목록');
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) throw new StoreError('store_failed', '폴더 목록 응답이 올바르지 않습니다.');
    for (const r of rows) if (r && r.name && !r.id) out.push(r.name);
    if (rows.length < PAGE) break;
  }
  return out.slice(0, max);
}

export async function move(env, from, to) {
  const res = await call(env, '/object/move', {
    method: 'POST', headers: headers(env, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ bucketId: BUCKET, sourceKey: from, destinationKey: to })
  });
  if (res.ok) return true;
  if (await isMissing(res)) return false;
  await fail(res, '사진 이름 바꾸기');
}

export async function remove(env, keys) {
  if (!keys.length) return 0;
  let removed = 0;
  for (let i = 0; i < keys.length; i += PAGE) {
    const res = await call(env, `/object/${BUCKET}`, {
      method: 'DELETE', headers: headers(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefixes: keys.slice(i, i + PAGE) })
    });
    if (await isMissing(res)) continue;
    if (!res.ok) await fail(res, '사진 지우기');
    const rows = await res.json().catch(() => []);
    removed += Array.isArray(rows) ? rows.length : 0;
  }
  return removed;
}
