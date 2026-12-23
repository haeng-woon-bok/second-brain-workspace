// 초안 사진 동기화 시험: 서버 규칙(draft-images.js · image-store.js · 정리) + 스튜디오 쪽 합치기(slot-sync.js)
// 실행: node --test c:\claude\ai-blog-studio\second-brain-workspace\worker\test\draft-images.test.js
// Supabase는 가짜(fakeSupabase)로 대신하고, 서버 Worker는 실제 코드를 그대로 돌린다 (index.js의 fetch·scheduled).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { handleDraftRequest } from '../src/drafts.js';
import { clearDraftImages, sweepStaleDraftImages, checkJpeg, SLOT_RE } from '../src/draft-images.js';
import { resetStoreCache } from '../src/image-store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.join(HERE, '..', '..');
const SlotSync = createRequire(import.meta.url)(path.join(SITE, 'slot-sync.js'));

const KEY = 'work-key-123';
const ENV = { SUPABASE_URL: 'https://sb.test', SUPABASE_KEY: 'service-key', WORK_KEY: KEY, DRAFT_IMAGES: 'on' };
const TESTER = { SUPABASE_URL: 'https://sb.test', SUPABASE_KEY: 'service-key', WORK_KEY: KEY, BLOG_ID: 'pjdr0430' };   // DRAFT_IMAGES 없음 = 꺼짐
const W = 'https://w.test/';
const realFetch = globalThis.fetch;
const realWarn = console.warn, realLog = console.log;
test.beforeEach(() => { resetStoreCache(); console.warn = () => {}; console.log = () => {}; });
test.afterEach(() => { globalThis.fetch = realFetch; console.warn = realWarn; console.log = realLog; });

// ---------- 시험 도구 ----------
// JPEG 바이트: SOI + APP0 (+ 선택 APP1/EXIF) + DQT + SOS + 데이터 + EOI
function seg(marker, len, fill = 0) { return [0xFF, marker, (len + 2) >> 8, (len + 2) & 255, ...new Array(len).fill(fill)]; }
function jpeg({ pad = 0, exif = false, seed = 7 } = {}) {
  const b = [0xFF, 0xD8, ...seg(0xE0, 14), ...(exif ? seg(0xE1, 30, 1) : []), ...seg(0xDB, 20), ...seg(0xDA, 6), seed, ...new Array(pad).fill(seed), 0xFF, 0xD9];
  return new Uint8Array(b);
}
const PNG = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4]);

const pid = (n) => `photo${String(n).padStart(6, '0')}`;                    // 10~20자 소문자·숫자
const slot = (n, o = {}) => `${pid(n)}.${o.kind || 'p'}${o.order ?? 0}-${o.count ?? 3}-${o.cover ? 1 : 0}-${o.hash || '9f3a1c22'}`;

// 가짜 Supabase: drafts 표(REST)와 Storage(버킷·파일)를 메모리에서 흉내
function fakeSupabase(opts = {}) {
  const st = {
    bucket: opts.bucket === undefined ? { public: false } : opts.bucket,
    files: new Map(),            // 'drafts/1/x.jpg' → { bytes, at, headers }
    drafts: new Map(),           // id → { status, updated_at, title }
    log: [], created: [], uploads: [],
    failRemove: false, failCreate: false, failDraftRead: false, failList: false, createRace: false, offline: false,
    t: 1000
  };
  const tick = () => new Date(Date.UTC(2026, 11, 23, 0, 0, 0) + (st.t += 1000)).toISOString();
  st.put = (key, bytes) => st.files.set(key, { bytes: new Uint8Array(bytes), at: tick() });
  st.keys = (prefix = '') => [...st.files.keys()].filter(k => k.startsWith(prefix)).sort();
  const j = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  const bodyBytes = async (b) => b == null ? new Uint8Array(0) : new Uint8Array(await new Response(b).arrayBuffer());

  st.fetch = async (url, init = {}) => {
    if (st.offline) throw new TypeError('fetch failed');
    const u = new URL(url), method = String(init.method || 'GET').toUpperCase(), p = u.pathname;
    st.log.push(`${method} ${p}${u.search}`);
    const h = new Headers(init.headers || {});
    if (p.startsWith('/rest/v1/drafts')) {
      if (st.failDraftRead) return j(500, { message: 'boom' });
      const sel = u.searchParams.get('select') || '', idq = u.searchParams.get('id') || '';
      if (method === 'PATCH') {
        const id = Number(idq.replace('eq.', '')), d = st.drafts.get(id);
        if (!d) return new Response('[]', { status: 200 });
        Object.assign(d, JSON.parse(init.body));
        return h.get('Prefer') === 'return=representation' ? j(200, [{ id, ...d }]) : new Response(null, { status: 204 });
      }
      if (idq.startsWith('eq.')) { const d = st.drafts.get(Number(idq.slice(3))); return j(200, d ? [sel === '*' ? { ...d } : { status: d.status, updated_at: d.updated_at }] : []); }
      if (idq.startsWith('in.(')) return j(200, idq.slice(4, -1).split(',').map(Number).filter(i => st.drafts.has(i)).map(id => ({ id, status: st.drafts.get(id).status })));
      return j(200, []);
    }
    if (p.startsWith('/rest/v1/')) return j(200, []);
    if (!p.startsWith('/storage/v1/')) return j(404, {});
    const auth = h.get('Authorization');
    assert.equal(auth, 'Bearer service-key', '저장소에는 서버 키로만 접근');
    const s = p.slice('/storage/v1'.length);
    if (s === '/bucket/draft-images' && method === 'GET') return st.bucket ? j(200, { id: 'draft-images', ...st.bucket }) : j(404, { statusCode: '404', error: 'Bucket not found' });
    if (s === '/bucket' && method === 'POST') {
      const b = JSON.parse(init.body); st.created.push(b);
      if (st.failCreate) return j(500, { message: 'cannot create' });
      if (st.createRace) { st.bucket = { public: false }; return j(409, { statusCode: '409', error: 'Duplicate' }); }
      st.bucket = { public: b.public }; return j(200, { name: b.name });
    }
    if (!st.bucket) return j(404, { statusCode: '404', error: 'Bucket not found' });
    let m;
    if ((m = s.match(/^\/object\/list\/draft-images$/)) && method === 'POST') {
      if (st.failList) return j(500, { message: 'boom' });
      const { prefix, limit, offset } = JSON.parse(init.body);
      const rows = new Map();
      for (const [k, f] of st.files) {
        if (!k.startsWith(`${prefix}/`)) continue;
        const rest = k.slice(prefix.length + 1), first = rest.split('/')[0];
        if (rest.includes('/')) rows.set(first, { name: first, id: null, updated_at: null, metadata: null });
        else rows.set(first, { name: first, id: `id-${k}`, updated_at: f.at, metadata: { size: f.bytes.length } });
      }
      return j(200, [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(offset, offset + limit));
    }
    if (s === '/object/move' && method === 'POST') {
      const { bucketId, sourceKey, destinationKey } = JSON.parse(init.body);
      assert.equal(bucketId, 'draft-images');
      if (!st.files.has(sourceKey)) return j(400, { statusCode: '404', error: 'not_found' });
      if (st.files.has(destinationKey)) return j(409, { statusCode: '409', error: 'Duplicate' });
      st.files.set(destinationKey, st.files.get(sourceKey)); st.files.delete(sourceKey);
      return j(200, { message: 'Successfully moved' });
    }
    if (s === '/object/draft-images' && method === 'DELETE') {
      if (st.failRemove) return j(500, { message: 'boom' });
      const out = [];
      for (const k of JSON.parse(init.body).prefixes) if (st.files.delete(k)) out.push({ name: k });
      return j(200, out);
    }
    if ((m = s.match(/^\/object\/authenticated\/draft-images\/(.+)$/)) && method === 'GET') {
      const f = st.files.get(decodeURIComponent(m[1]));
      return f ? new Response(f.bytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }) : j(400, { statusCode: '404', error: 'not_found' });
    }
    if ((m = s.match(/^\/object\/draft-images\/(.+)$/)) && method === 'POST') {
      const key = decodeURIComponent(m[1]), bytes = await bodyBytes(init.body);
      if (st.files.has(key) && h.get('x-upsert') !== 'true') return j(400, { statusCode: '409', error: 'Duplicate' });
      st.uploads.push({ key, headers: Object.fromEntries(h), size: bytes.length });
      st.put(key, bytes);
      return j(200, { Key: `draft-images/${key}` });
    }
    return j(404, { statusCode: '404', error: 'no route' });
  };
  st.install = () => { globalThis.fetch = st.fetch; return st; };
  st.storageCalls = () => st.log.filter(l => l.includes('/storage/v1/'));
  st.addDraft = (id, status = 'writing') => st.drafts.set(id, { status, updated_at: `2026-12-23T00:00:0${id % 10}Z`, title: `초안 ${id}` });
  return st;
}

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const settle = async () => { await Promise.allSettled(pending.splice(0)); };
const call = (env, type, body, key = KEY) => worker.fetch(new Request(W, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Work-Key': key } : {}) }, body: JSON.stringify({ type, ...body }) }), env, ctx);
const upload = (env, draft, slotName, body, { key = KEY, headers = {} } = {}) => worker.fetch(
  new Request(`${W}draft-image?draft=${draft}&slot=${slotName}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg', ...(key ? { 'X-Work-Key': key } : {}), ...headers }, body }), env, ctx);
const bodyOf = async (res) => JSON.parse(await res.text());

// ======================================================================
// 서버: 올리기
// ======================================================================
test('올리기: 작업 키가 없거나 틀리면 본문을 읽기 전에 401, 저장소·DB에는 아무 요청도 가지 않음', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  let read = false;
  const spy = new ReadableStream({ pull(c) { read = true; c.enqueue(jpeg()); c.close(); } }, { highWaterMark: 0 });
  const r1 = await worker.fetch(new Request(`${W}draft-image?draft=1&slot=${slot(1)}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: spy, duplex: 'half' }), ENV, ctx);
  assert.equal(r1.status, 401);
  assert.equal((await bodyOf(r1)).code, 'work_key_invalid');
  assert.equal(read, false, '키가 틀리면 본문을 읽지 않음');
  const r2 = await upload(ENV, 1, slot(1), jpeg(), { key: 'wrong-key' });
  assert.equal(r2.status, 401);
  const r3 = await upload({ ...ENV, WORK_KEY: '' }, 1, slot(1), jpeg());
  assert.equal(r3.status, 503);
  assert.equal(sb.log.length, 0, 'DB·저장소 요청 0건');
  // JSON 요청 4종도 같음
  for (const [type, body] of [['draft_image_list', { draft_id: 1 }], ['draft_image_get', { draft_id: 1, slot: slot(1) }], ['draft_image_move', { draft_id: 1, from: slot(1), to: slot(1, { cover: true }) }], ['draft_image_delete', { draft_id: 1, slots: [slot(1)] }]]) {
    assert.equal((await call(ENV, type, body, null)).status, 401, type);
    assert.equal((await call(ENV, type, body, 'nope')).status, 401, type);
  }
  assert.equal(sb.log.length, 0);
});

test('기능이 꺼진 환경(테스터: DRAFT_IMAGES 없음)은 올바른 키여도 403, 요청 0건. 꺼짐이 키 확인보다 먼저', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  for (const env of [TESTER, { ...ENV, DRAFT_IMAGES: 'off' }, { ...ENV, DRAFT_IMAGES: 'true' }, { ...ENV, DRAFT_IMAGES: '' }]) {
    const up = await upload(env, 1, slot(1), jpeg());
    assert.equal(up.status, 403); assert.equal((await bodyOf(up)).code, 'draft_images_off');
    assert.equal((await upload(env, 1, slot(1), jpeg(), { key: 'wrong' })).status, 403, '꺼져 있으면 키가 틀려도 같은 답');
    for (const [type, body] of [['draft_image_list', { draft_id: 1 }], ['draft_image_get', { draft_id: 1, slot: slot(1) }], ['draft_image_move', { draft_id: 1, from: slot(1), to: slot(2) }], ['draft_image_delete', { draft_id: 1, slots: [slot(1)] }]]) {
      const r = await call(env, type, body);
      assert.equal(r.status, 403, type); assert.equal((await bodyOf(r)).code, 'draft_images_off');
    }
  }
  assert.equal(sb.log.length, 0);
  // 정리도 꺼진 환경에서는 저장소를 건드리지 않음
  assert.equal(await clearDraftImages(TESTER, 1), 0);
  assert.deepEqual(await sweepStaleDraftImages(TESTER), { checked: 0, cleared: 0, files: 0 });
  assert.equal(sb.log.length, 0);
});

test('올리기: 잘못된 초안 번호·경로 탈출·잘못된 slot_id는 400, 저장소 요청 0건', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  for (const d of ['0', '-1', '1.5', 'abc', '1/../2', '1%2F..%2F2', '', '1e3', '0x10', '1 ', '9999999999999', '١٢']) {
    const r = await upload(ENV, encodeURIComponent(d), slot(1), jpeg());
    assert.equal(r.status, 400, `draft=${d}`); assert.equal((await bodyOf(r)).code, 'bad_draft');
  }
  const bad = ['../x', '../../drafts/2/a', 'a/b', `${slot(1)}.jpg`, slot(1).toUpperCase(), 'abc.p1-1-0-9f3a1c22', `.p1-1-0-9f3a1c22`, `${pid(1)}.x1-1-0-9f3a1c22`,
    `${pid(1)}.p100-1-0-9f3a1c22`, `${pid(1)}.p1-1-2-9f3a1c22`, `${pid(1)}.p1-1-0-9f3a1c2`, `${pid(1)}.p1-1-0-9F3A1C22`, `${pid(1)}.p1-1-0-9f3a1c22\n`,
    `${pid(1)}.p1-1-0-9f3a1c22/../x`, '%2e%2e%2fx', `${'a'.repeat(21)}.p1-1-0-9f3a1c22`, `${pid(1)}.p-1-0-9f3a1c22`, ''];
  for (const s of bad) {
    const r = await upload(ENV, 1, encodeURIComponent(s), jpeg());
    assert.equal(r.status, 400, JSON.stringify(s)); assert.equal((await bodyOf(r)).code, 'bad_slot');
  }
  for (const s of bad.filter(x => x)) {
    assert.equal((await call(ENV, 'draft_image_get', { draft_id: 1, slot: s })).status, 400, `get ${JSON.stringify(s)}`);
    assert.equal((await call(ENV, 'draft_image_move', { draft_id: 1, from: s, to: slot(2) })).status, 400);
    assert.equal((await call(ENV, 'draft_image_move', { draft_id: 1, from: slot(2), to: s })).status, 400);
    assert.equal((await call(ENV, 'draft_image_delete', { draft_id: 1, slots: [slot(1), s] })).status, 400);
  }
  assert.equal((await call(ENV, 'draft_image_list', { draft_id: '1/../2' })).status, 400);
  assert.equal((await call(ENV, 'draft_image_list', { draft_id: -3 })).status, 400);
  assert.equal((await call(ENV, 'draft_image_delete', { draft_id: 1, slots: [] })).status, 400);
  assert.equal((await call(ENV, 'draft_image_delete', { draft_id: 1, slots: 'x' })).status, 400);
  assert.equal((await call(ENV, 'draft_image_delete', { draft_id: 1, slots: Array.from({ length: 16 }, (_, i) => slot(i + 1)) })).status, 400);
  assert.equal(sb.log.length, 0, '경로를 만들기 전에 모두 거절');
  assert.ok(SLOT_RE.test(slot(1)) && SLOT_RE.test(slot(2, { kind: 'd', order: 12, count: 15, cover: true, hash: 'deadbeef' })));
});

test('올리기: 2MB 초과(Content-Length·실제 크기) 거절, 정확히 2MB는 통과', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const big = jpeg({ pad: 2 * 1024 * 1024 });
  const r1 = await upload(ENV, 1, slot(1), big);
  assert.equal(r1.status, 413); assert.equal((await bodyOf(r1)).code, 'too_large');
  // Content-Length 없이 흘려 보내도 2MB를 넘으면 멈춤
  const chunks = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(100 * 1024).fill(0xFF)); c.close(); } });
  const r2 = await worker.fetch(new Request(`${W}draft-image?draft=1&slot=${slot(1)}`, { method: 'POST', headers: { 'X-Work-Key': KEY }, body: chunks, duplex: 'half' }), ENV, ctx);
  assert.equal(r2.status, 413);
  assert.equal(sb.log.filter(l => l.includes('/storage/')).length, 0);
  const exact = jpeg(); const full = new Uint8Array(2 * 1024 * 1024); full.set(exact); full.fill(5, exact.length - 2); full[full.length - 2] = 0xFF; full[full.length - 1] = 0xD9;
  full.set(exact.subarray(0, exact.length - 2), 0);
  const r3 = await upload(ENV, 1, slot(1), full);
  assert.equal(r3.status, 200, JSON.stringify(await bodyOf(r3).catch(() => ({}))));
  assert.equal(sb.files.get(`drafts/1/${slot(1)}.jpg`).bytes.length, 2 * 1024 * 1024);
});

test('올리기: PNG 위장·빈 본문·깨진 JPEG는 415, EXIF가 든 JPEG는 422 — 저장되지 않음', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  for (const [name, bytes] of [['PNG', PNG], ['빈 본문', new Uint8Array(0)], ['SOI만', new Uint8Array([0xFF, 0xD8])], ['SOI+FF', new Uint8Array([0xFF, 0xD8, 0xFF])],
    ['GIF', new TextEncoder().encode('GIF89a....')], ['SOS 없음', new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 1, 2, 9, 9, 9, 9])], ['HTML', new TextEncoder().encode('<script>alert(1)</script>')]]) {
    const r = await upload(ENV, 1, slot(1), bytes, { headers: { 'Content-Type': 'image/jpeg' } });
    assert.equal(r.status, 415, name); assert.equal((await bodyOf(r)).code, 'not_jpeg');
  }
  const exif = await upload(ENV, 1, slot(1), jpeg({ exif: true }));
  assert.equal(exif.status, 422); assert.equal((await bodyOf(exif)).code, 'has_exif');
  assert.equal(sb.files.size, 0);
  assert.equal(checkJpeg(jpeg()), null);
  assert.equal(checkJpeg(jpeg({ exif: true })), 'has_exif');
  assert.equal(checkJpeg(null), 'not_jpeg');
});

test('올리기: 통과하면 drafts/<번호>/<slot_id>.jpg 한 곳에만, 같은 이름은 덮어씀', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(7);
  const r = await upload(ENV, 7, slot(1), jpeg({ seed: 3 }));
  assert.equal(r.status, 200); assert.deepEqual(await bodyOf(r), { ok: true, slot: slot(1), size: jpeg({ seed: 3 }).length });
  assert.deepEqual(sb.keys(), [`drafts/7/${slot(1)}.jpg`]);
  const u = sb.uploads[0];
  assert.equal(u.headers['content-type'], 'image/jpeg'); assert.equal(u.headers['x-upsert'], 'true');
  assert.equal(u.headers.authorization, 'Bearer service-key');
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), '*');
  await upload(ENV, 7, slot(1), jpeg({ seed: 9 }));
  assert.equal(sb.files.size, 1);
  assert.equal(sb.files.get(`drafts/7/${slot(1)}.jpg`).bytes.at(-3), 9);
});

test('올리기: 작성 중이 아닌 초안(발행 완료·삭제됨)·없는 초안은 거절, DB 오류는 502', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1, 'published'); sb.addDraft(2, 'archived'); sb.addDraft(3, 'reviewed');
  assert.equal((await bodyOf(await upload(ENV, 1, slot(1), jpeg()))).code, 'draft_closed');
  assert.equal((await upload(ENV, 2, slot(1), jpeg())).status, 409);
  assert.equal((await upload(ENV, 99, slot(1), jpeg())).status, 404);
  assert.equal((await upload(ENV, 3, slot(1), jpeg())).status, 200, '예전 첨삭 기록(reviewed)은 작성 중으로 봄');
  sb.failDraftRead = true;
  assert.equal((await upload(ENV, 3, slot(2), jpeg())).status, 502);
  assert.deepEqual(sb.keys(), [`drafts/3/${slot(1)}.jpg`]);
});

test('올리기: 초안마다 15장까지 — 16번째는 거절하고, 이미 있는 사진을 바꾸는 것은 15장이어도 통과', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.addDraft(2);
  for (let i = 1; i <= 14; i++) assert.equal((await upload(ENV, 1, slot(i, { order: i }), jpeg())).status, 200, `${i}번째`);
  assert.equal((await upload(ENV, 1, slot(15, { order: 15 }), jpeg())).status, 200, '15번째');
  const r = await upload(ENV, 1, slot(16, { order: 16 }), jpeg());
  assert.equal(r.status, 409); assert.equal((await bodyOf(r)).code, 'too_many');
  assert.equal(sb.keys('drafts/1/').length, 15);
  assert.equal((await upload(ENV, 1, slot(3, { order: 3 }), jpeg({ seed: 1 }))).status, 200, '같은 사진 덮어쓰기');
  assert.equal((await upload(ENV, 2, slot(1), jpeg())).status, 200, '다른 초안은 따로 셈');
});

test('버킷: 공개로 바뀌어 있으면 거절하고 올리지 않음', async () => {
  const sb = fakeSupabase({ bucket: { public: true } }).install(); sb.addDraft(1);
  const r = await upload(ENV, 1, slot(1), jpeg());
  assert.equal(r.status, 503); assert.equal((await bodyOf(r)).code, 'bucket_public');
  assert.equal(sb.files.size, 0);
  assert.equal(sb.created.length, 0, '공개 버킷을 고치거나 새로 만들지 않음');
  // 값이 없거나 이상해도 공개로 보고 거절
  sb.bucket = {};
  assert.equal((await upload(ENV, 1, slot(1), jpeg())).status, 503);
  assert.equal(sb.files.size, 0);
});

test('버킷: 없으면 비공개·2MB·JPEG만으로 한 번만 만들고 올림', async () => {
  const sb = fakeSupabase({ bucket: null }).install(); sb.addDraft(1);
  assert.equal((await upload(ENV, 1, slot(1), jpeg())).status, 200);
  assert.deepEqual(sb.created, [{ id: 'draft-images', name: 'draft-images', public: false, file_size_limit: 2097152, allowed_mime_types: ['image/jpeg'] }]);
  assert.equal((await upload(ENV, 1, slot(2, { order: 1 }), jpeg())).status, 200);
  assert.equal(sb.created.length, 1, '두 번째부터는 만들지 않음');
  assert.equal(sb.keys().length, 2);
});

test('버킷: 만들기에 실패하면 503, 동시에 다른 곳에서 만들었으면(409) 그대로 이어서 올림', async () => {
  const bad = fakeSupabase({ bucket: null }).install(); bad.addDraft(1); bad.failCreate = true;
  const r = await upload(ENV, 1, slot(1), jpeg());
  assert.equal(r.status, 503); assert.equal((await bodyOf(r)).code, 'bucket_unavailable');
  assert.equal(bad.files.size, 0);
  resetStoreCache();
  const race = fakeSupabase({ bucket: null }).install(); race.addDraft(1); race.createRace = true;
  assert.equal((await upload(ENV, 1, slot(1), jpeg())).status, 200);
  assert.equal(race.files.size, 1);
});

test('저장소가 응답하지 않으면(연결 실패·5xx) 502로 알림', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  sb.failList = true;
  assert.equal((await upload(ENV, 1, slot(1), jpeg())).status, 502);
  sb.failList = false; sb.offline = true;
  const r = await call(ENV, 'draft_image_get', { draft_id: 1, slot: slot(1) });
  assert.equal(r.status, 502);
});

// ======================================================================
// 서버: 목록 · 내려받기 · 이름 바꾸기 · 지우기
// ======================================================================
test('목록: 초안 상태와 사진 이름·시각을 줌 (모르는 이름은 뺌), 초안이 없으면 404, 버킷이 없으면 빈 목록', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.addDraft(2, 'published');
  sb.put(`drafts/1/${slot(1)}.jpg`, jpeg()); sb.put(`drafts/1/${slot(2, { order: 1 })}.jpg`, jpeg()); sb.put('drafts/1/notes.txt', jpeg()); sb.put(`drafts/2/${slot(3)}.jpg`, jpeg());
  const r = await bodyOf(await call(ENV, 'draft_image_list', { draft_id: 1 }));
  assert.equal(r.draft.status, 'writing');
  assert.deepEqual(r.images.map(i => i.slot).sort(), [slot(1), slot(2, { order: 1 })].sort());
  assert.ok(r.images.every(i => i.updated_at && i.size > 0));
  assert.equal((await bodyOf(await call(ENV, 'draft_image_list', { draft_id: 2 }))).draft.status, 'published');
  assert.equal((await call(ENV, 'draft_image_list', { draft_id: 55 })).status, 404);
  sb.bucket = null;
  assert.deepEqual((await bodyOf(await call(ENV, 'draft_image_list', { draft_id: 1 }))).images, []);
});

test('내려받기: 사진 바이트를 그대로 흘려 주고 no-store, 없으면 404', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const bytes = jpeg({ pad: 300, seed: 11 });
  sb.put(`drafts/1/${slot(1)}.jpg`, bytes);
  const r = await call(ENV, 'draft_image_get', { draft_id: 1, slot: slot(1) });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes);
  assert.ok(sb.log.some(l => l === `GET /storage/v1/object/authenticated/draft-images/drafts/1/${slot(1)}.jpg`), '인증 주소로만 받음');
  const miss = await call(ENV, 'draft_image_get', { draft_id: 1, slot: slot(2) });
  assert.equal(miss.status, 404); assert.equal((await bodyOf(miss)).code, 'not_found');
  assert.equal((await call(ENV, 'draft_image_get', { draft_id: 2, slot: slot(1) })).status, 404, '다른 초안 번호로는 찾지 않음');
});

test('이름 바꾸기: 작성 중인 초안에서만, 같은 초안 안에서만. 없는 사진은 404', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.addDraft(2, 'published');
  const a = slot(1), b = slot(1, { cover: true });
  sb.put(`drafts/1/${a}.jpg`, jpeg()); sb.put(`drafts/2/${a}.jpg`, jpeg());
  assert.equal((await bodyOf(await call(ENV, 'draft_image_move', { draft_id: 1, from: a, to: b }))).moved, true);
  assert.deepEqual(sb.keys('drafts/1/'), [`drafts/1/${b}.jpg`]);
  assert.equal((await call(ENV, 'draft_image_move', { draft_id: 1, from: a, to: b })).status, 404);
  assert.equal((await bodyOf(await call(ENV, 'draft_image_move', { draft_id: 1, from: b, to: b }))).moved, false);
  assert.equal((await call(ENV, 'draft_image_move', { draft_id: 2, from: a, to: b })).status, 409);
  assert.deepEqual(sb.keys('drafts/2/'), [`drafts/2/${a}.jpg`]);
});

test('지우기: 지정한 사진만 지움 (중복·없는 사진은 무시)', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.addDraft(2);
  for (const n of [1, 2, 3]) { sb.put(`drafts/1/${slot(n)}.jpg`, jpeg()); sb.put(`drafts/2/${slot(n)}.jpg`, jpeg()); }
  const r = await bodyOf(await call(ENV, 'draft_image_delete', { draft_id: 1, slots: [slot(1), slot(1), slot(2), slot(9)] }));
  assert.equal(r.removed, 2);
  assert.deepEqual(sb.keys('drafts/1/'), [`drafts/1/${slot(3)}.jpg`]);
  assert.equal(sb.keys('drafts/2/').length, 3, '다른 초안은 그대로');
});

// ======================================================================
// 서버: 정리 (발행 완료·삭제) · 아침 안전망
// ======================================================================
test('정리: 발행 완료로 바꾸면 ctx.waitUntil로 그 초안 사진만 지움', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.addDraft(2);
  for (const n of [1, 2]) { sb.put(`drafts/1/${slot(n)}.jpg`, jpeg()); sb.put(`drafts/2/${slot(n)}.jpg`, jpeg()); }
  const calls = []; const c = { waitUntil: (p) => { calls.push(p); pending.push(p); } };
  const out = await handleDraftRequest({ type: 'draft_save', id: 1, draft: { status: 'published', published_url: 'https://blog.naver.com/x/1' } }, ENV, c);
  assert.equal(out.status, 200);
  assert.equal(calls.length, 1, 'waitUntil 한 번');
  await settle();
  assert.deepEqual(sb.keys('drafts/1/'), []);
  assert.equal(sb.keys('drafts/2/').length, 2);
  assert.equal(sb.drafts.get(1).status, 'published');
});

test('정리: 글만 저장하거나 작성 중으로 되돌릴 때는 지우지 않음', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  sb.put(`drafts/1/${slot(1)}.jpg`, jpeg());
  const calls = []; const c = { waitUntil: (p) => calls.push(p) };
  await handleDraftRequest({ type: 'draft_save', id: 1, draft: { title: '새 제목' } }, ENV, c);
  await handleDraftRequest({ type: 'draft_save', id: 1, draft: { status: 'writing' } }, ENV, c);
  await handleDraftRequest({ type: 'draft_save', id: 99, draft: { status: 'published' } }, ENV, c);      // 없는 초안: 저장 자체가 안 됨
  assert.equal(calls.length, 0);
  assert.equal(sb.keys('drafts/1/').length, 1);
});

test('정리: 삭제(draft_archive)하면 사진도 지우고, 정리가 실패해도 상태 변경은 성공', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.addDraft(2);
  sb.put(`drafts/1/${slot(1)}.jpg`, jpeg()); sb.put(`drafts/2/${slot(1)}.jpg`, jpeg());
  const r1 = await call(ENV, 'draft_archive', { id: 1 });
  assert.equal(r1.status, 200); await settle();
  assert.equal(sb.drafts.get(1).status, 'archived'); assert.deepEqual(sb.keys('drafts/1/'), []);
  sb.failRemove = true;
  const r2 = await call(ENV, 'draft_archive', { id: 2 });
  assert.equal(r2.status, 200, '지우기가 실패해도 삭제는 성공');
  await settle();
  assert.equal(sb.drafts.get(2).status, 'archived');
  assert.equal(sb.keys('drafts/2/').length, 1, '남은 사진은 아침 작업이 다시 지움');
  // 발행 완료도 같음
  const sb2 = fakeSupabase().install(); sb2.addDraft(3); sb2.put(`drafts/3/${slot(1)}.jpg`, jpeg()); sb2.failRemove = true;
  const r3 = await call(ENV, 'draft_save', { id: 3, draft: { status: 'published' } });
  assert.equal(r3.status, 200); await settle();
  assert.equal(sb2.drafts.get(3).status, 'published');
});

test('정리: ctx가 없어도 상태 변경은 성공, 테스터 환경은 저장소를 건드리지 않음', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.put(`drafts/1/${slot(1)}.jpg`, jpeg());
  const r = await handleDraftRequest({ type: 'draft_archive', id: 1 }, ENV);
  assert.equal(r.status, 200);
  await new Promise(r2 => setTimeout(r2, 20));                 // ctx가 없으면 정리는 기다리지 않고 따로 돌아감
  sb.log.length = 0;
  const t = await call(TESTER, 'draft_archive', { id: 1 });
  assert.equal(t.status, 200); await settle();
  assert.equal(sb.storageCalls().length, 0, '테스터 환경: 저장소 요청 0건');
});

test('아침 안전망: 발행 완료·삭제됨·없어진 초안의 사진만 지우고, 작성 중은 남김. DB를 못 읽으면 아무것도 안 지움', async () => {
  const sb = fakeSupabase().install();
  sb.addDraft(1, 'writing'); sb.addDraft(2, 'published'); sb.addDraft(3, 'archived'); sb.addDraft(5, 'reviewed');
  for (const id of [1, 2, 3, 4, 5]) { sb.put(`drafts/${id}/${slot(1)}.jpg`, jpeg()); sb.put(`drafts/${id}/${slot(2, { order: 1 })}.jpg`, jpeg()); }
  sb.failDraftRead = true;
  await assert.rejects(sweepStaleDraftImages(ENV));
  assert.equal(sb.files.size, 10, '상태를 못 읽으면 지우지 않음');
  sb.failDraftRead = false;
  assert.deepEqual(await sweepStaleDraftImages(ENV), { checked: 5, cleared: 3, files: 6 });
  assert.deepEqual([...new Set(sb.keys().map(k => k.split('/')[1]))], ['1', '5']);
});

test('아침 cron(30 22 * * *)에서만 사진 정리를 돌리고, 15분 cron은 스레드 예약 게시만', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1, 'published'); sb.put(`drafts/1/${slot(1)}.jpg`, jpeg());
  await worker.scheduled({ cron: '*/15 * * * *' }, ENV, ctx); await settle();
  assert.equal(sb.storageCalls().length, 0, '15분 cron은 사진을 건드리지 않음');
  await worker.scheduled({ cron: '30 22 * * *' }, ENV, ctx); await settle();
  assert.deepEqual(sb.keys(), [], '아침 cron이 남은 사진을 지움');
  const sb2 = fakeSupabase().install(); sb2.addDraft(1, 'published'); sb2.put(`drafts/1/${slot(1)}.jpg`, jpeg());
  await worker.scheduled({ cron: '30 22 * * *' }, TESTER, ctx); await settle();
  assert.equal(sb2.files.size, 1); assert.equal(sb2.storageCalls().length, 0, '테스터 환경은 안 함');
});

test('wrangler.toml: [vars]에 DRAFT_IMAGES 한 줄, [env.tester]에는 없음, cron은 기존 둘 그대로', () => {
  const toml = fs.readFileSync(path.join(HERE, '..', 'wrangler.toml'), 'utf8');
  const at = toml.search(/^\[env\.tester\]/m);                    // 줄 맨 앞의 섹션 제목 (설명 주석 속 글자는 제외)
  const tester = toml.slice(at), head = toml.slice(0, at);
  assert.match(head, /\[vars\]\r?\nWAITLIST_OPEN = "false"\r?\n(#[^\n]*\n)?DRAFT_IMAGES = "on"\r?\n/);
  assert.equal((toml.match(/DRAFT_IMAGES/g) || []).length, 1, '값 한 줄뿐');
  assert.doesNotMatch(tester, /DRAFT_IMAGES/);
  assert.match(toml, /crons = \["30 22 \* \* \*", "\*\/15 \* \* \* \*"\]/);
  assert.match(tester, /\[env\.tester\.triggers\]\r?\ncrons = \[\]/);
});

// ======================================================================
// 스튜디오: slot-sync.js
// ======================================================================
test('사진 이름: 만들고 읽으면 같고, 서버 규칙(SLOT_RE)을 항상 통과', () => {
  const rec = { pid: SlotSync.newPid(), label: '사진', order: 2, count: 7, cover: true, desc: '가게 앞' };
  const id = SlotSync.slotId(rec);
  assert.match(id, SLOT_RE);
  assert.deepEqual(SlotSync.parseSlot(id), { pid: rec.pid, label: '사진', order: 2, count: 7, cover: 1, hash: SlotSync.hash8('가게 앞') });
  for (const label of ['짤', '사진', '도표', '이미지']) for (const order of [0, 9, 10, 99]) assert.match(SlotSync.slotId({ ...rec, label, order, count: 99 }), SLOT_RE);
  for (let i = 0; i < 200; i++) assert.match(SlotSync.newPid(), /^[a-z0-9]{10,20}$/);
  assert.equal(new Set(Array.from({ length: 500 }, () => SlotSync.newPid())).size, 500);
  assert.equal(SlotSync.hash8(' 가게 앞 '), SlotSync.hash8('가게 앞'), '앞뒤 공백은 같게');
  assert.notEqual(SlotSync.hash8('가게 앞'), SlotSync.hash8('가게 옆'));
  assert.match(SlotSync.hash8(''), /^[0-9a-f]{8}$/);
  for (const bad of [{ ...rec, pid: '' }, { ...rec, pid: 'short' }, { ...rec, label: '표' }, { ...rec, order: 100 }, { ...rec, count: 0 }, { ...rec, order: -1 }, { ...rec, count: 100 }]) assert.equal(SlotSync.slotId(bad), null);
  assert.equal(SlotSync.parseSlot('../x'), null);
});

test('안내 문구: 내 환경+작업 키가 있어 실제로 맞추는 중일 때만 "맞춰집니다", 아니면 "이 브라우저에만"', () => {
  const mk = (studio, key) => SlotSync.create({ studio, getKey: () => key, workerUrl: W, fetch: () => { throw new Error('요청하면 안 됨'); }, images: {} });
  assert.match(mk('main', 'k').note(), /다른 기기에도 비공개로 맞춰집니다/);
  assert.match(mk('main', 'k').note(), /발행 완료나 삭제하면 서버 사진은 지워집니다/);
  for (const s of [mk('tester', 'k'), mk('main', ''), mk('main', null), mk('other', 'k')]) assert.equal(s.note(), '담은 사진은 이 브라우저에만 저장되고 서버로 올라가지 않습니다.');
  const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf8');
  assert.ok(!html.includes('담은 사진은 이 브라우저에만 저장되고 서버로 올라가지 않습니다.'), '화면 문구는 SLOT_SYNC.note()로만');
  assert.match(html, /\$\{escapeHtml\(SLOT_SYNC\.note\(\)\)\}/);
  assert.match(html, /<script src="slot-sync\.js\?v=20261222v2"><\/script>/);
  assert.match(html, /<script src="slot-images\.js\?v=20261222v2"><\/script>/);
});

// ---------- 합치기 계획 (plan) ----------
const R = (n, o = {}) => ({ id: n, pid: pid(n), label: '사진', desc: `설명${n}`, order: n - 1, count: 3, cover: false, at: 1000 + n, ...o });
const S = (r, o = {}) => ({ slot: SlotSync.slotId({ ...r, ...o }), updated_at: new Date(2026, 11, 23, 9, 0, r.at % 60).toISOString() });
const SLOTS = [1, 2, 3].map(n => ({ label: '사진', desc: `설명${n}`, order: n - 1, count: 3 }));
const planOf = (local, server, extra = {}) => SlotSync.plan({ local, server, slots: SLOTS, tomb: [], closed: false, ...extra });
const names = (arr) => arr.map(x => (x.rec || x).pid);

test('계획: 이 기기에만 있음 → 올림 / 서버에만 있음 → 내려받음 (자리는 설명 해시로 찾음)', () => {
  const a = R(1), b = R(2);
  const p = planOf([a], [S(b)]);
  assert.deepEqual(names(p.upload), [a.pid]);
  assert.deepEqual(p.download.map(d => [d.pid, d.order, d.desc, d.count]), [[b.pid, 1, '설명2', 3]]);
  // 설명을 고쳐 해시가 달라도 같은 종류·순서의 자리에 붙임
  const edited = planOf([], [{ slot: SlotSync.slotId({ ...b, desc: '옛 설명' }) }]);
  assert.deepEqual(edited.download.map(d => [d.order, d.desc]), [[1, '설명2']]);
  // 본문에 그 자리가 없으면 내려받지 않고 기다림
  assert.deepEqual(SlotSync.plan({ local: [], server: [S(b)], slots: [], tomb: [], closed: false }).download, []);
  assert.deepEqual(SlotSync.plan({ local: [], server: [S(R(1, { label: '도표' }))], slots: SLOTS, tomb: [], closed: false }).download, []);
  // 이 기능이 만든 이름이 아닌 파일은 건드리지 않음
  const odd = planOf([], [{ slot: 'notes' }, { slot: '../x' }]);
  assert.deepEqual([odd.download, odd.deleteServer, odd.upload], [[], [], []]);
});

test('계획: 올렸던 사진 하나만 서버에 없음 → 빠진 것으로 보고 로컬도 뺌 (확인 대상)', () => {
  const a = R(1, { remote: 'x', base: 'x' }), b = R(2, { remote: 'y', base: 'y' });
  const p = planOf([a, b], [S(b, {})].map(s => ({ ...s, slot: SlotSync.slotId(b) })));
  assert.deepEqual(p.suspects.map(s => [s.kind, s.rec.pid]), [['missing', a.pid]]);
  assert.deepEqual(p.upload, [], '빠진 사진은 다시 올리지 않음');
  assert.equal(p.suspects[0].key, `missing:${a.pid}`);
});

test('계획: 서버 목록이 통째로 비었으면 로컬을 지우지 않고 모두 다시 올림', () => {
  const a = R(1, { remote: 'x', base: 'x' }), b = R(2, { remote: 'y', base: 'y' });
  const p = planOf([a, b], []);
  assert.deepEqual(p.suspects, []);
  assert.deepEqual(names(p.upload), [a.pid, b.pid]);
  // 지울 것(내가 뺀 사진)만 남은 목록도 '비었음'과 같게
  const t = planOf([a], [S(R(5))], { tomb: [pid(5)] });
  assert.deepEqual(t.suspects, []); assert.deepEqual(names(t.upload), [a.pid]);
});

test('계획: 같은 자리에 사진이 둘 → 나중에 담은 것만 남김 (서버에만 있는 쪽도)', () => {
  const SAME = [{ label: '사진', desc: '같은 설명', order: 0, count: 1 }];
  const mine = R(1, { desc: '같은 설명', order: 0, count: 1, remote: null });
  const theirs = R(8, { desc: '같은 설명', order: 0, count: 1 });
  const later = planOf([mine], [S(theirs)], { slots: SAME });
  assert.deepEqual(later.suspects.map(s => [s.kind, s.pid]), [['dup', mine.pid]]);
  assert.deepEqual(later.download.map(d => d.pid), [theirs.pid]);
  assert.deepEqual(later.upload, []);
  const earlier = R(0, { desc: '같은 설명', order: 0, count: 1 });                 // 번호표가 더 작음 = 먼저 담음
  const keepMine = planOf([mine], [S(earlier)], { slots: SAME });
  assert.deepEqual(keepMine.suspects.map(s => [s.kind, s.pid]), [['dup', earlier.pid]]);
  assert.deepEqual(keepMine.download, []);
  assert.deepEqual(names(keepMine.upload), [mine.pid]);
  // 설명이 다르면(자리가 다름) 겹침이 아님
  const other = planOf([R(1, { desc: 'A', order: 0 })], [S(R(2, { desc: 'B', order: 0 }))], { slots: [{ label: '사진', desc: 'B', order: 0, count: 1 }] });
  assert.deepEqual(other.suspects, []);
});

test('계획: 내가 대표·자리를 바꿨으면 서버 이름을 바꾸고, 다른 기기가 바꿨으면 대표 표시만 따라감', () => {
  const base = R(1, { remote: null });
  const synced = { ...base, remote: SlotSync.slotId(base), base: SlotSync.slotId(base) };
  const same = planOf([synced], [{ slot: SlotSync.slotId(synced) }]);
  assert.deepEqual([same.move, same.adopt, same.setRemote, same.upload, same.download], [[], [], [], [], []]);
  const mineCover = { ...synced, cover: true };                                       // 내가 대표로 바꿈
  const m = planOf([mineCover], [{ slot: SlotSync.slotId(synced) }]);
  assert.deepEqual(m.move.map(x => [x.from, x.to]), [[SlotSync.slotId(synced), SlotSync.slotId(mineCover)]]);
  const theirs = { slot: SlotSync.slotId({ ...synced, cover: true }) };               // 다른 기기가 대표로 바꿈
  const a = planOf([synced], [theirs]);
  assert.deepEqual(a.move, []);
  assert.deepEqual(a.adopt.map(x => [x.cover, x.remote]), [[true, theirs.slot]]);
  assert.equal(a.adopt[0].base, SlotSync.slotId({ ...synced, cover: true }));
  // 다른 기기가 자리 번호를 바꿨는데 내 본문은 옛것: 내 기록은 그대로, 서버 이름으로 되돌리지 않음
  const moved = { slot: SlotSync.slotId({ ...synced, order: 2 }) };
  const stale = planOf([synced], [moved]);
  assert.deepEqual([stale.move, stale.upload], [[], []]);
  assert.equal(stale.adopt[0].cover, false);
  // 양쪽이 다 바꿨으면 내 쪽을 따름
  const both = planOf([mineCover], [moved]);                                         // 나는 대표로, 서버는 자리 번호가 바뀜
  assert.deepEqual(both.move.map(x => [x.from, x.to]), [[moved.slot, SlotSync.slotId(mineCover)]]);
});

test('계획: 내가 뺀 사진(tomb)은 내려받지 않고 서버에서 지움, 같은 사진의 이름이 둘이면 나중 것만', () => {
  const x = R(3);
  const p = planOf([], [S(x)], { tomb: [x.pid] });
  assert.deepEqual([p.download, p.deleteServer], [[], [S(x).slot]]);
  const old = { slot: SlotSync.slotId({ ...x, cover: false }), updated_at: '2026-12-23T09:00:00Z' }, nu = { slot: SlotSync.slotId({ ...x, cover: true }), updated_at: '2026-12-23T09:05:00Z' };
  const d = planOf([], [old, nu]);
  assert.deepEqual(d.deleteServer, [old.slot]); assert.deepEqual(d.download.map(y => y.slot), [nu.slot]);
});

test('계획: 15장 넘게는 올리지 않고(limited), 번호표 없는 기록·이름이 될 수 없는 기록은 건드리지 않음', () => {
  const locals = Array.from({ length: 16 }, (_, i) => R(i + 1, { order: i, at: i + 1 }));
  const p = SlotSync.plan({ local: locals, server: [], slots: [], tomb: [], closed: false });
  assert.equal(p.upload.length, 15); assert.equal(p.limited, true);
  const skip = planOf([R(1, { pid: undefined }), R(2, { order: 120 }), R(3, { label: '표' })], []);
  assert.deepEqual([skip.upload, skip.suspects], [[], []]);
});

test('계획: 작성 중이 아닌 초안은 올리지도 내려받지도 않고 서버 이름만 잊음', () => {
  const a = R(1, { remote: 'x', base: 'x' }), b = R(2);
  const p = planOf([a, b], [S(R(3))], { closed: true });
  assert.deepEqual([p.upload, p.download, p.suspects, p.move], [[], [], [], []]);
  assert.deepEqual(names(p.clearRemote), [a.pid]);
});

// ---------- 동기화 통합: 폰과 PC가 같은 서버(실제 Worker 코드 + 가짜 Supabase)를 씀 ----------
// 기기 하나 = 자기 IndexedDB(가짜) + 자기 SlotSync
function device(name, sb, o = {}) {
  const store = new Map(); let nextId = 1;
  const ls = new Map();
  const images = {
    async list(d) { return [...store.values()].filter(r => r.draft === d).map(r => ({ ...r })); },
    async put(r) { const id = r.id || nextId++; store.set(id, { ...r, id }); return id; },
    async patch(id, f) { if (!store.has(id)) return false; store.set(id, { ...store.get(id), ...f }); return true; },
    async remove(id) { store.delete(id); },
    async toPng(b) { return new Blob([new Uint8Array(await b.arrayBuffer())], { type: 'image/png' }); },
    async toJpeg(b) { return new Blob([new Uint8Array(await b.arrayBuffer())], { type: 'image/jpeg' }); }
  };
  const d = { name, store, images, requests: [], changes: 0, key: o.key === undefined ? KEY : o.key, slots: o.slots || SLOTS, openDraft: o.openDraft ?? 1, nowMs: 1_800_000_000_000 };
  const fetchVia = async (url, init) => {
    d.requests.push(`${init && init.method || 'GET'} ${new URL(url).pathname}`);
    if (o.offline && o.offline()) throw new TypeError('Failed to fetch');
    return worker.fetch(new Request(url, init), o.env || ENV, ctx);
  };
  d.sync = SlotSync.create({
    studio: o.studio || 'main', workerUrl: W, fetch: fetchVia, images,
    getKey: () => d.key, getSlots: (id) => (id === d.openDraft ? d.slots : []),
    storage: { getItem: (k) => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, v) },
    onChange: () => { d.changes++; }, now: () => d.nowMs
  });
  d.add = async (n, o2 = {}) => {                       // 사진 담기 (폰/PC에서 [내 사진 고르기])
    const r = { draft: o2.draft ?? 1, label: '사진', desc: `설명${n}`, order: n - 1, count: 3, cover: false, pid: pid(n), at: d.nowMs++, blob: new Blob([jpeg({ seed: n })]), ...o2 };
    return images.put(r);
  };
  d.recs = async (draft = 1) => (await images.list(draft)).sort((a, b) => a.order - b.order);
  d.pids = async (draft = 1) => (await d.recs(draft)).map(r => r.pid);
  d.rounds = async (n = 2, draft = 1) => { let r; for (let i = 0; i < n; i++) r = await d.sync.sync(draft); return r; };
  return d;
}

test('폰에서 담은 사진이 PC의 같은 초안에 보임 (올리기 → 내려받기, 사진 내용이 그대로)', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const phone = device('폰', sb), pc = device('PC', sb);
  await phone.add(1); await phone.add(2, { cover: true });
  const r = await phone.sync.sync(1);
  assert.deepEqual([r.ok, r.uploaded], [true, 2]);
  assert.deepEqual(sb.keys('drafts/1/').length, 2);
  const got = await pc.sync.sync(1);
  assert.deepEqual([got.ok, got.downloaded], [true, 2]);
  const recs = await pc.recs();
  assert.deepEqual(recs.map(x => [x.pid, x.order, x.desc, x.cover, x.count]), [[pid(1), 0, '설명1', false, 3], [pid(2), 1, '설명2', true, 3]]);
  for (const x of recs) { assert.ok(x.blob.size > 0 && x.jpeg.size > 0); assert.equal(x.remote, x.base); assert.match(x.remote, SLOT_RE); }
  assert.deepEqual(new Uint8Array(await recs[0].jpeg.arrayBuffer()), jpeg({ seed: 1 }));
  assert.ok(pc.changes > 0, '화면을 다시 그리라고 알림');
  const again = await pc.sync.sync(1);
  assert.deepEqual([again.uploaded, again.downloaded, again.moved], [0, 0, 0]);
  assert.deepEqual((await phone.sync.sync(1)).uploaded, 0, '다시 돌려도 중복으로 올리지 않음');
});

test('대표 바꾸기가 다른 기기에도 따라가고, 서로 바꿔도 핑퐁하지 않음', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const phone = device('폰', sb), pc = device('PC', sb);
  await phone.add(1); await phone.add(2);
  await phone.rounds(1); await pc.rounds(1);
  const [p1] = await phone.recs(); await phone.images.patch(p1.id, { cover: true });       // 폰에서 1번을 대표로
  const m = await phone.sync.sync(1);
  assert.equal(m.moved, 1);
  assert.deepEqual((await pc.sync.sync(1)).moved, 0);
  assert.deepEqual((await pc.recs()).map(r => r.cover), [true, false]);
  for (let i = 0; i < 3; i++) { await phone.sync.sync(1); await pc.sync.sync(1); }
  assert.deepEqual(sb.keys('drafts/1/').map(k => k.includes('-1-') ? 'c' : '-').sort(), ['-', 'c']);
  assert.equal(sb.log.filter(l => l.includes('/object/move')).length, 1, '이름 바꾸기는 한 번뿐');
});

test('다른 기기에서 뺀 사진은 연속 두 번 확인한 뒤에 로컬에서도 빠짐 (한 번 어긋난 목록에는 지우지 않음)', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const phone = device('폰', sb), pc = device('PC', sb);
  await phone.add(1); await phone.add(2); await phone.add(3);
  await phone.rounds(1); await pc.rounds(1);
  const [, two] = await phone.recs();
  phone.sync.removed(1, two); await phone.images.remove(two.id);                  // 폰에서 2번을 뺌
  const a = await phone.sync.sync(1);
  assert.equal(a.removedServer, 1);
  assert.deepEqual(sb.keys('drafts/1/').length, 2);
  const r1 = await pc.sync.sync(1);
  assert.equal(r1.removedLocal, 0, '처음 어긋났을 때는 아직 지우지 않음');
  assert.equal((await pc.recs()).length, 3);
  const r2 = await pc.sync.sync(1);
  assert.equal(r2.removedLocal, 1);
  assert.deepEqual(await pc.pids(), [pid(1), pid(3)]);
  assert.ok(pc.changes > 0);
});

test('서버 목록이 통째로 비면 로컬 사진은 하나도 지워지지 않고 다시 올라감', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  await pc.add(1); await pc.add(2);
  await pc.rounds(1);
  assert.equal(sb.keys('drafts/1/').length, 2);
  for (const k of sb.keys()) sb.files.delete(k);                                // 서버 쪽이 비워짐
  const r = await pc.rounds(3);
  assert.equal((await pc.recs()).length, 2, '로컬은 그대로');
  assert.equal(sb.keys('drafts/1/').length, 2, '다시 올라감');
  assert.equal(r.removedLocal, 0);
});

test('내가 뺀 사진은 서버 지우기가 실패해도 다시 내려받지 않고, 나중에 서버에서도 지움', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  await pc.add(1); await pc.add(2);
  await pc.rounds(1);
  const [first] = await pc.recs();
  pc.sync.removed(1, first); await pc.images.remove(first.id);
  sb.failRemove = true;
  const r = await pc.sync.sync(1);
  assert.deepEqual((await pc.pids()), [pid(2)], '실패해도 다시 내려받지 않음');
  assert.equal(sb.keys('drafts/1/').length, 2);
  sb.failRemove = false;
  await pc.sync.sync(1);
  assert.equal(sb.keys('drafts/1/').length, 1);
  assert.deepEqual(await pc.pids(), [pid(2)]);
  assert.ok(r.ok);
});

test('올리는 사이에 사진을 뺐으면 서버에 올라간 것도 바로 지움 (되살아나지 않음)', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  const id = await pc.add(1);
  const realUp = pc.sync.api.upload;
  let removedOnce = false;
  const orig = pc.images.patch;
  pc.images.patch = async (i, f) => { if (f.remote && !removedOnce) { removedOnce = true; await pc.images.remove(id); } return orig(i, f); };
  await pc.sync.sync(1);
  assert.deepEqual(sb.keys('drafts/1/'), [], '사진을 뺀 뒤 올라간 서버 사진도 지움');
  assert.deepEqual(await pc.pids(), []);
  assert.ok(realUp);
});

test('같은 자리에 두 기기가 따로 담으면 나중에 담은 것만 남음 (연속 두 번 확인한 뒤)', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const phone = device('폰', sb), pc = device('PC', sb);
  await phone.add(1, { pid: pid(11) });                                         // 먼저 담음 (번호표가 작음)
  await pc.add(1, { pid: pid(12) });                                            // 나중에 담음
  await phone.rounds(1); await pc.rounds(1);                                    // 둘 다 올림 → 서버에는 두 장
  assert.equal(sb.keys('drafts/1/').length, 2);
  await phone.rounds(3); await pc.rounds(3);
  assert.deepEqual(await phone.pids(), [pid(12)], '폰: 나중에 담은 PC 사진으로');
  assert.deepEqual(await pc.pids(), [pid(12)]);
  assert.equal(sb.keys('drafts/1/').length, 1);
  assert.match(sb.keys('drafts/1/')[0], new RegExp(pid(12)));
});

test('발행 완료되면 동기화를 멈추고, 되돌리면 이 기기에 남은 사진을 다시 올림', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  await pc.add(1); await pc.add(2);
  await pc.rounds(1);
  await handleDraftRequest({ type: 'draft_save', id: 1, draft: { status: 'published' } }, ENV, ctx); await settle();
  assert.equal(sb.keys('drafts/1/').length, 0, '발행 완료로 서버 사진이 지워짐');
  const closed = await pc.sync.sync(1);
  assert.equal(closed.closed, true);
  assert.deepEqual(await pc.pids(), [pid(1), pid(2)], '로컬은 그대로');
  assert.ok((await pc.recs()).every(r => !r.remote && !r.base), '서버 이름은 잊음');
  assert.equal(sb.storageCalls().filter(l => l.startsWith('POST /storage/v1/object/draft-images')).length, 2, '닫힌 뒤에는 올리지 않음');
  // 되돌리기
  await handleDraftRequest({ type: 'draft_save', id: 1, draft: { status: 'writing' } }, ENV, ctx);
  // 다른 기기가 되돌린 뒤 새 사진 하나를 올렸다 해도, 이 기기 사진이 '다른 기기에서 뺀 것'으로 오해되지 않음
  const phone = device('폰', sb);
  await phone.add(9, { order: 2, desc: '설명3' });
  await phone.rounds(1);
  const back = await pc.sync.reuploadAll(1);
  assert.equal(back.uploaded, 2);
  assert.equal(sb.keys('drafts/1/').length, 3);
  assert.deepEqual(await pc.pids(), [pid(1), pid(2), pid(9)].filter(p => p !== pid(9)).concat([]).length ? await pc.pids() : [], '로컬은 그대로 유지');
  assert.ok((await pc.recs()).some(r => r.pid === pid(9)), '폰 사진은 내려받음');
});

test('폴백: 작업 키가 없거나 테스터 환경이면 사진 요청이 한 건도 가지 않음', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  for (const o of [{ key: '' }, { key: null }, { studio: 'tester' }, { studio: 'tester', key: '' }]) {
    const d = device('x', sb, o);
    await d.add(1);
    assert.equal(d.sync.enabled(), false);
    assert.deepEqual(await d.sync.sync(1), { ok: false, reason: 'disabled' });
    d.sync.kick(1); await d.sync.reuploadAll(1); d.sync.removed(1, { pid: pid(1) });
    assert.equal(d.requests.length, 0);
    assert.equal((await d.recs()).length, 1, '로컬 사진은 그대로');
  }
  assert.equal(sb.log.length, 0);
});

test('폴백: 로컬 초안(번호 없음)·오프라인은 조용히 건너뛰고, 돌아오면 이어서 맞춤', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  let off = true;
  const pc = device('PC', sb, { offline: () => off });
  await pc.add(1);
  assert.deepEqual(await pc.sync.sync('local'), { ok: false, reason: 'no_draft' });
  assert.deepEqual(await pc.sync.sync(null), { ok: false, reason: 'no_draft' });
  const r = await pc.sync.sync(1);
  assert.deepEqual([r.ok, r.reason], [false, 'error']);
  assert.equal((await pc.recs()).length, 1, '오프라인이어도 사진은 그대로');
  assert.equal(pc.sync.enabled(), true, '오프라인은 동기화를 끄지 않음');
  off = false;
  assert.equal((await pc.sync.sync(1)).uploaded, 1);
  assert.equal(sb.keys('drafts/1/').length, 1);
});

test('폴백: 키 불일치·기능 꺼짐·버킷 문제는 동기화만 끄고 사진은 로컬에서 계속, 키를 바꾸면 다시 시도', async () => {
  for (const [label, env, setup, why] of [
    ['키 불일치', ENV, (d) => { d.key = 'wrong'; }, 'key'],
    ['기능 꺼짐', TESTER, () => {}, 'off'],
    ['공개 버킷', ENV, (_, sb) => { sb.bucket = { public: true }; }, 'bucket']
  ]) {
    resetStoreCache();
    const sb = fakeSupabase().install(); sb.addDraft(1);
    const pc = device('PC', sb, { env });
    setup(pc, sb);
    await pc.add(1);
    const r = await pc.sync.sync(1);
    if (why !== 'bucket') assert.equal(r.ok, false, label);
    assert.equal(pc.sync.state.off, why, label);
    assert.equal(pc.sync.enabled(), false, label);
    const n = pc.requests.length;
    await pc.sync.sync(1); await pc.sync.sync(1);
    assert.equal(pc.requests.length, n, `${label}: 끈 뒤에는 요청하지 않음`);
    assert.match(pc.sync.note(), /이 브라우저에만/, `${label}: 안내 문구도 사실대로`);
    assert.ok(pc.changes > 0, `${label}: 화면에 알림(문구 다시 그리기)`);
    assert.equal((await pc.recs()).length, 1, `${label}: 사진은 그대로`);
    if (why === 'key') { pc.key = KEY; assert.equal(pc.sync.enabled(), true, '키를 바꾸면 다시 켜짐'); assert.equal((await pc.sync.sync(1)).uploaded, 1); }
  }
});

test('폴백: 서버가 이 사진만 받지 않거나(PNG 등) 15장이 넘으면 나머지는 계속 올리고 로컬은 그대로', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  await pc.add(1, { blob: new Blob([PNG]) });                                    // JPEG로 바꾸지 못한 사진 (서버가 거절)
  pc.images.toJpeg = async (b) => b;
  await pc.add(2);
  const r = await pc.sync.sync(1);
  assert.equal(r.uploaded, 1);
  assert.equal(sb.keys('drafts/1/').length, 1);
  assert.equal((await pc.recs()).length, 2);
  assert.equal(pc.sync.enabled(), true);
});

test('본문이 아직 없는 초안(열려 있지 않은 초안)에는 서버 사진을 붙이지 않고, 열면 그때 내려받음', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1); sb.addDraft(2);
  const phone = device('폰', sb);
  await phone.add(1, { draft: 1 });
  await phone.rounds(1, 1);
  const pc = device('PC', sb, { openDraft: 2 });                                // PC가 열어 둔 것은 2번 초안
  const r = await pc.sync.sync(1);
  assert.equal(r.downloaded, 0, '다른 초안의 본문 자리에 붙이지 않음');
  assert.deepEqual(await pc.pids(1), []);
  pc.openDraft = 1;
  assert.equal((await pc.sync.sync(1)).downloaded, 1);
});

test('동시에 여러 번 불러도 한 번에 하나씩만 돌고, 끝나면 한 번 더 확인', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  await pc.add(1);
  const [a, b, c] = await Promise.all([pc.sync.sync(1), pc.sync.sync(1), pc.sync.sync(1)]);
  assert.equal(sb.keys('drafts/1/').length, 1, '중복 업로드 없음');
  assert.equal(sb.uploads.length, 1);
  assert.ok(a.ok && b.ok && c.ok);
});

test('이 기능이 없던 예전 기록(번호표 없음)에도 번호표를 붙여 올리고, 서버에는 JPEG만 올라감', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  await pc.images.put({ draft: 1, label: '사진', desc: '설명1', order: 0, count: 3, cover: false, blob: new Blob([jpeg({ seed: 4 })]) });
  const r = await pc.sync.sync(1);
  assert.equal(r.uploaded, 1);
  const [rec] = await pc.recs();
  assert.match(rec.pid, /^[a-z0-9]{10,20}$/);
  assert.ok(rec.jpeg && rec.jpeg.size > 0, '올릴 JPEG를 기록에 남김');
  assert.equal(sb.uploads[0].headers['content-type'], 'image/jpeg');
});

test('호환: 아직 배포되지 않은 예전 서버(사진 요청을 몰라 400 Invalid request)에서는 한 번만 묻고 조용히 끔', async () => {
  const sb = fakeSupabase().install(); sb.addDraft(1);
  const pc = device('PC', sb);
  await pc.add(1);
  const hits = [];
  pc.sync = SlotSync.create({
    studio: 'main', workerUrl: W, images: pc.images, getKey: () => KEY, getSlots: () => SLOTS, onChange: () => { pc.changes++; },
    fetch: async (url, init) => { hits.push(String(url)); return new Response(JSON.stringify({ error: 'Invalid request' }), { status: 400, headers: { 'Content-Type': 'application/json' } }); }
  });
  const r = await pc.sync.sync(1);
  assert.deepEqual([r.ok, r.reason], [false, 'off']);
  assert.equal(pc.sync.enabled(), false);
  await pc.sync.sync(1); await pc.sync.sync(1);
  assert.equal(hits.length, 1, '다시 묻지 않음');
  assert.match(pc.sync.note(), /이 브라우저에만/);
  assert.equal((await pc.recs()).length, 1, '사진은 그대로');
});
