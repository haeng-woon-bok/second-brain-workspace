// 폰↔PC 초안 사진 동기화 (내 환경 전용). 담은 사진은 항상 이 브라우저(IndexedDB)에 먼저 저장하고, 서버(비공개 버킷)에는 뒤에서 맞춘다.
// - 켜지는 조건: 내 환경(?studio=main) + 작업 키가 있을 때. 아니면 사진 요청을 한 건도 보내지 않는다.
// - 서버가 꺼져 있거나 키가 틀리거나 저장소가 안 되면 조용히 끄고, 사진은 지금처럼 이 브라우저에서만 쓴다.
// - 서버 쪽 규칙(검사 순서·2MB·JPEG·15장)은 worker/src/draft-images.js 참고.
//
// 사진 이름(slot_id): `<사진 번호표>.<종류><순서>-<개수>-<대표 0/1>-<설명 해시>` 예) mb3k2x4q9a7c.p2-7-1-9f3a1c22
//   종류: 짤 m · 사진 p · 도표 d · 이미지 i. 같은 사진은 어느 기기에서도 같은 번호표(pid)를 가진다.
//   서버에는 이 이름으로만 둔다. 내려받는 기기는 본문의 자리(종류·순서·설명 해시)와 맞춰 붙인다.
// 기록에 더하는 칸 (모두 선택, 없어도 예전 기록 그대로 동작):
//   pid 번호표 · remote 서버에 있는 이름(마지막으로 맞춘) · base 그때의 내 이름(그 뒤 내가 바꿨는지 알려고) · jpeg 올릴 JPEG · at 담은 시각
//
// 합치는 규칙 (plan):
//   이 기기에만 있음 → 올림 / 서버에만 있음 → 내려받음
//   올렸던 사진이 서버에서 빠짐 → 다른 기기에서 뺀 것으로 보고 로컬도 뺌 (연속 2번 확인한 뒤에만)
//   서버 목록이 통째로 비었음 → 로컬은 절대 지우지 않고 다시 올림
//   같은 자리(종류·순서·설명)에 사진이 둘 → 나중에 담은 것(번호표가 큰 것)만 (연속 2번 확인한 뒤에만)
//   대표 표시 · 자리 이동: 내가 바꿨으면 서버 이름을 바꾸고, 다른 기기에서 바꿨으면 대표 표시만 따라감
//   발행 완료·삭제된 초안 → 서버에서 지워지므로 동기화를 멈추고 서버 이름을 잊음 (되돌리면 다시 올림)
(function (global) {
  'use strict';
  const NAME = /^([a-z0-9]{10,20})\.([mpdi])(\d{1,2})-(\d{1,2})-([01])-([0-9a-f]{8})$/;
  const KIND = { '짤': 'm', '사진': 'p', '도표': 'd', '이미지': 'i' };
  const LABEL = { m: '짤', p: '사진', d: '도표', i: '이미지' };
  const MAX_PHOTOS = 15;          // 서버도 초안마다 15장까지
  const MAX_BYTES = 2 * 1024 * 1024;
  const CONFIRM = 2;              // 지우는 판단은 연속 이 횟수만큼 같을 때만 (잠깐 어긋난 목록에 지우지 않게)
  const POLL_MS = 20000;
  const KICK_MS = 1500;
  const TOMB_KEEP_MS = 10 * 60 * 1000;

  // ---------- 이름 ----------
  // 설명 해시: 같은 설명이면 어느 기기에서나 같은 8자리 (FNV-1a)
  function hash8(s) {
    let h = 0x811c9dc5;
    const t = String(s || '').trim();
    for (let i = 0; i < t.length; i++) { h = (h ^ t.charCodeAt(i)) >>> 0; h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
  }
  function newPid() {
    const rnd = () => Math.random().toString(36).slice(2).padEnd(8, '0');
    return (Date.now().toString(36) + rnd()).replace(/[^a-z0-9]/g, '').slice(0, 16);
  }
  function slotId(r) {
    const kind = KIND[r && r.label];
    if (!kind || !r.pid || !/^[a-z0-9]{10,20}$/.test(r.pid)) return null;
    const { order, count } = r;
    if (!Number.isInteger(order) || !Number.isInteger(count) || order < 0 || order > 99 || count < 1 || count > 99) return null;
    return `${r.pid}.${kind}${order}-${count}-${r.cover ? 1 : 0}-${hash8(r.desc)}`;
  }
  function parseSlot(id) {
    const m = NAME.exec(String(id || ''));
    return m ? { pid: m[1], label: LABEL[m[2]], order: Number(m[3]), count: Number(m[4]), cover: Number(m[5]), hash: m[6] } : null;
  }
  const timeOf = (s) => Date.parse(s && s.updated_at) || 0;

  // 서버에만 있는 사진을 본문의 어느 자리에 붙일지: 같은 종류·순서에 설명 해시가 같은 자리 → 같은 종류·순서 → 같은 종류·설명 해시
  function resolveSlot(slots, p) {
    const same = slots.filter(s => s.label === p.label && s.order === p.order);
    return same.find(s => hash8(s.desc) === p.hash) || same[0] || slots.find(s => s.label === p.label && hash8(s.desc) === p.hash) || null;
  }

  // ---------- 합치기 계획 (순수 함수: 화면·네트워크 없이 시험할 수 있게) ----------
  // local: 이 초안의 로컬 기록(pid 있음) · server: [{ slot, updated_at }] · slots: 본문의 자리(describe 결과)
  // tomb: 내가 뺀 사진의 pid · closed: 초안이 작성 중이 아님
  function plan({ local, server, slots, tomb, closed }) {
    const out = { clearRemote: [], deleteServer: [], upload: [], move: [], adopt: [], setRemote: [], download: [], suspects: [], limited: false };
    if (closed) { out.clearRemote = local.filter(r => r.remote || r.base); return out; }
    const tombSet = new Set(tomb || []);
    const byPid = new Map();
    for (const s of server) {
      const p = parseSlot(s.slot);
      if (!p) continue;                                       // 이 기능이 만든 이름이 아니면 건드리지 않음
      if (tombSet.has(p.pid)) { out.deleteServer.push(s.slot); continue; }   // 내가 뺀 사진 → 서버에서도 지움 (다시 내려받지 않음)
      const prev = byPid.get(p.pid);
      if (!prev) { byPid.set(p.pid, { ...s, parsed: p }); continue; }
      const [keep, drop] = timeOf(s) >= timeOf(prev) ? [{ ...s, parsed: p }, prev] : [prev, { ...s, parsed: p }];
      out.deleteServer.push(drop.slot);                       // 같은 사진이 이름 둘로 남은 경우 나중 것만
      byPid.set(p.pid, keep);
    }
    const live = byPid.size;                                  // 서버에 있는 (지울 것 빼고) 사진 수

    const keep = [];                                          // 서버와 맞춰 둘 로컬 기록
    for (const r of local) {
      const cur = slotId(r);
      if (!cur) continue;                                     // 번호표나 자리가 이름이 될 수 없는 기록은 동기화하지 않음
      const s = byPid.get(r.pid);
      if (!s) {
        if (r.remote && live > 0) { out.suspects.push({ kind: 'missing', key: `missing:${r.pid}`, rec: r }); continue; }
        out.upload.push(r);                                   // 아직 안 올렸거나, 서버 목록이 통째로 비었음 → 로컬은 두고 올림
        keep.push(r);
        continue;
      }
      const base = r.base || r.remote || null;
      const localChanged = base ? cur !== base : cur !== s.slot;
      if (cur === s.slot) { if (r.remote !== s.slot || r.base !== cur) out.setRemote.push({ rec: r, remote: s.slot, base: cur }); }
      else if (localChanged) out.move.push({ rec: r, from: s.slot, to: cur });          // 내가 바꿈(대표·자리) → 서버 이름을 바꿈
      else out.adopt.push({ rec: r, cover: s.parsed.cover === 1, remote: s.slot, base: slotId({ ...r, cover: s.parsed.cover === 1 }) });   // 다른 기기에서 바꿈 → 대표 표시만 따라감
      keep.push(r);
    }

    // 서버에만 있는 사진: 내려받을 후보
    const have = new Set(local.map(r => r.pid));
    const cands = [];
    for (const [pid, s] of byPid) {
      if (have.has(pid)) continue;
      const slot = resolveSlot(slots || [], s.parsed);
      if (!slot) continue;                                    // 본문에 이 자리가 아직 없음 → 본문이 오면 그때
      cands.push({ pid, slot: s.slot, parsed: s.parsed, label: slot.label, order: slot.order, count: slot.count, desc: slot.desc, at: timeOf(s) });
    }

    // 같은 자리(종류·순서·설명)에 두 장 → 나중에 담은 것만
    const groups = new Map();
    const add = (g, x) => { const k = `${g.label}|${g.order}|${hash8(g.desc)}`; (groups.get(k) || groups.set(k, []).get(k)).push(x); };
    keep.forEach(r => add(r, { rec: r }));
    cands.forEach(c => add(c, { cand: c }));
    const lose = new Set();
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      // 나중에 담은 쪽 = 번호표(pid)가 큰 쪽: 번호표는 담은 시각으로 시작하므로 모든 기기가 같은 결론을 냄 (기기마다 시계·기준이 달라 서로의 사진을 지워 버리는 것을 막음)
      g.sort((a, b) => ((a.rec || a.cand).pid < (b.rec || b.cand).pid ? 1 : -1));
      for (const x of g.slice(1)) {
        const pid = (x.rec || x.cand).pid;
        lose.add(pid);
        out.suspects.push({ kind: 'dup', key: `dup:${pid}`, rec: x.rec || null, cand: x.cand || null, pid });
      }
    }
    out.upload = out.upload.filter(r => !lose.has(r.pid));
    out.download = cands.filter(c => !lose.has(c.pid));

    // 15장 넘게는 올리지 않음 (서버도 거절)
    const room = Math.max(0, MAX_PHOTOS - live);
    if (out.upload.length > room) { out.upload.sort((a, b) => (a.at || 0) - (b.at || 0)); out.upload = out.upload.slice(0, room); out.limited = true; }
    return out;
  }

  // ---------- 동기화 몸체 ----------
  // cfg: { studio, getKey(), workerUrl, fetch, images(SlotImages), getSlots(), onChange(), storage, tombKey, now(), visible(), setInterval/clearInterval/setTimeout/clearTimeout }
  function create(cfg) {
    const F = (...a) => (cfg.fetch || global.fetch).apply(global, a);
    const now = cfg.now || (() => Date.now());
    const images = cfg.images;
    const state = { off: null, offKey: null, running: null, again: false, misses: new Map(), lastError: null, limited: false, current: null };
    const timers = { set: cfg.setTimeout || global.setTimeout.bind(global), clear: cfg.clearTimeout || global.clearTimeout.bind(global),
      every: cfg.setInterval || global.setInterval.bind(global), stop: cfg.clearInterval || global.clearInterval.bind(global) };

    const key = () => String((cfg.getKey && cfg.getKey()) || '');
    function enabled() {
      if (cfg.studio !== 'main' || !key()) return false;
      if (state.off && state.offKey !== key()) { state.off = null; state.offKey = null; }   // 작업 키를 바꾸면 다시 시도
      return !state.off;
    }
    const turnOff = (why) => { if (!state.off) { state.off = why; state.offKey = key(); if (cfg.onChange) cfg.onChange({ off: why }); } };

    // ----- 내가 뺀 사진 기억 (서버에서 지우는 데 실패해도, 다시 내려받지 않게) -----
    const store = cfg.storage || { getItem() { return null; }, setItem() {} };
    const tombKey = cfg.tombKey || 'dad_studio_slot_tomb';
    function readTomb() { try { const v = JSON.parse(store.getItem(tombKey) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; } }
    function writeTomb(t) { try { store.setItem(tombKey, JSON.stringify(t)); } catch (e) {} }
    function removed(draftId, rec) {
      if (!draftId || draftId === 'local' || !rec || !rec.pid || !(rec.remote || enabled())) return;
      const t = readTomb(), id = String(draftId);
      t[id] = [...(t[id] || []).filter(x => x.pid !== rec.pid), { pid: rec.pid, t: now() }].slice(-200);
      writeTomb(t);
    }

    // ----- 서버 호출 -----
    function failure(res, data) { const e = new Error((data && data.error) || `HTTP ${res.status}`); e.status = res.status; e.code = data && data.code; return e; }
    async function json(type, payload) {
      const res = await F(cfg.workerUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Work-Key': key() }, body: JSON.stringify({ type, ...payload }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw failure(res, data);
      return data;
    }
    const api = {
      list: (draftId) => json('draft_image_list', { draft_id: draftId }),
      move: (draftId, from, to) => json('draft_image_move', { draft_id: draftId, from, to }),
      remove: (draftId, slots) => json('draft_image_delete', { draft_id: draftId, slots }),
      async get(draftId, slot) {
        const res = await F(cfg.workerUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Work-Key': key() }, body: JSON.stringify({ type: 'draft_image_get', draft_id: draftId, slot }) });
        if (!res.ok) throw failure(res, await res.json().catch(() => ({})));
        return res.blob();
      },
      async upload(draftId, slot, blob) {
        const res = await F(`${cfg.workerUrl}draft-image?draft=${encodeURIComponent(draftId)}&slot=${encodeURIComponent(slot)}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Work-Key': key() }, body: blob });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw failure(res, data);
        return data;
      }
    };

    // 오류를 나눔: 'off'(동기화를 끔) · 'retry'(나중에 다시) · 'skip'(이 사진만 건너뜀)
    function classify(e) {
      const st = e && e.status, code = e && e.code;
      if (st === 401 || code === 'work_key_invalid' || code === 'work_key_not_configured') return ['off', 'key'];
      if (code === 'draft_images_off') return ['off', 'off'];
      if (code === 'bucket_public' || code === 'bucket_unavailable') return ['off', 'bucket'];
      if (!st || st >= 500 || st === 429) return ['retry', null];
      return ['skip', null];
    }

    // ----- 한 번 맞추기 -----
    async function round(draftId) {
      let listing;
      try { listing = await api.list(draftId); }
      catch (e) {
        const [kind, why] = classify(e);
        // 아직 이 기능이 없는 예전 서버: 이 요청을 모르면 코드 없는 400('Invalid request')으로 답함 → 이 페이지에서는 조용히 끄고 다시 묻지 않음
        const oldServer = e && e.status === 400 && !e.code;
        if (kind === 'off') turnOff(why);
        else if (oldServer) turnOff('unsupported');
        state.lastError = e;
        return { ok: false, reason: kind === 'off' || oldServer ? 'off' : e && e.status === 404 ? 'draft_missing' : 'error' };
      }
      state.lastError = null;
      const closed = !['writing', 'reviewed'].includes(listing.draft && listing.draft.status);
      const tombAll = readTomb(), id = String(draftId);
      const tombs = (tombAll[id] || []);
      let local = await images.list(draftId);
      for (const r of local) if (!r.pid) { const pid = newPid(); await images.patch(r.id, { pid }); r.pid = pid; }
      const slots = (cfg.getSlots && cfg.getSlots(draftId)) || [];      // 화면에 열려 있는 초안일 때만 본문의 자리를 줌 (다른 초안 본문에 붙이지 않게)
      const p = plan({ local, server: listing.images || [], slots, tomb: tombs.map(x => x.pid), closed });
      const done = { uploaded: 0, downloaded: 0, moved: 0, removedLocal: 0, removedServer: 0 };
      let changed = false;
      const stopAll = { v: false };
      const guard = async (fn) => {
        if (stopAll.v) return;
        try { await fn(); }
        catch (e) { const [kind, why] = classify(e); if (kind === 'off') { turnOff(why); stopAll.v = true; } state.lastError = e; }
      };

      if (closed) {
        for (const r of p.clearRemote) await images.patch(r.id, { remote: null, base: null });
        state.misses.clear();
        return { ok: true, closed: true, ...done };
      }

      // 내가 뺀 사진·같은 사진의 중복 이름: 서버에서 지움
      if (p.deleteServer.length) await guard(async () => { await api.remove(draftId, p.deleteServer.slice(0, MAX_PHOTOS)); done.removedServer += p.deleteServer.length; });

      // 지우는 판단은 연속 CONFIRM번 같을 때만
      const seen = new Set();
      for (const sus of p.suspects) {
        seen.add(sus.key);
        const n = (state.misses.get(sus.key) || 0) + 1;
        state.misses.set(sus.key, n);
        if (n < CONFIRM) continue;
        state.misses.delete(sus.key);
        if (sus.kind === 'missing') { await images.remove(sus.rec.id); done.removedLocal++; changed = true; }
        else {
          if (sus.rec) {
            const s = (listing.images || []).find(x => (parseSlot(x.slot) || {}).pid === sus.pid);
            await images.remove(sus.rec.id); done.removedLocal++; changed = true;
            if (s) await guard(async () => { await api.remove(draftId, [s.slot]); done.removedServer++; });
          } else if (sus.cand) await guard(async () => { await api.remove(draftId, [sus.cand.slot]); done.removedServer++; });
        }
      }
      for (const k of [...state.misses.keys()]) if (!seen.has(k)) state.misses.delete(k);

      for (const x of p.setRemote) await images.patch(x.rec.id, { remote: x.remote, base: x.base });
      for (const x of p.adopt) {
        const coverChanged = !!x.rec.cover !== x.cover;
        await images.patch(x.rec.id, { cover: x.cover, remote: x.remote, base: x.base });
        if (coverChanged) changed = true;
      }
      for (const m of p.move) await guard(async () => {
        await api.move(draftId, m.from, m.to);
        await images.patch(m.rec.id, { remote: m.to, base: m.to }); done.moved++;
      });

      for (const r of p.upload) await guard(async () => {
        const name = slotId(r);
        let jpeg = r.jpeg;
        if (!jpeg || jpeg.size > MAX_BYTES) {
          jpeg = await images.toJpeg(r.blob);
          await images.patch(r.id, { jpeg });
        }
        if (jpeg.size > MAX_BYTES) return;
        try { await api.upload(draftId, name, jpeg); }
        catch (e) {
          if (e && e.code === 'too_many') { state.limited = true; return; }
          if (e && e.code === 'draft_closed') return;
          const [kind] = classify(e);
          if (kind === 'skip') return;                       // 이 사진만 서버가 받지 않음 (로컬에는 그대로)
          throw e;
        }
        const alive = await images.patch(r.id, { remote: name, base: name });
        if (!alive) { await api.remove(draftId, [name]); return; }   // 올리는 사이에 뺐다면 서버 것도 바로 지움
        done.uploaded++;
      });

      for (const d of p.download) await guard(async () => {
        const jpeg = await api.get(draftId, d.slot);
        if (!jpeg || jpeg.size > MAX_BYTES || jpeg.size < 4) return;
        const png = await images.toPng(jpeg);
        const rec = { draft: draftId, label: d.label, desc: d.desc, order: d.order, count: d.count, cover: d.parsed.cover === 1, blob: png, jpeg, pid: d.pid, remote: d.slot, at: d.at };
        rec.base = slotId(rec);
        // 받는 사이에 이 사진을 뺐거나 같은 번호표가 이미 생겼으면 저장하지 않음
        const cur = readTomb()[id] || [];
        if (cur.some(x => x.pid === d.pid) || (await images.list(draftId)).some(r => r.pid === d.pid)) return;
        await images.put(rec); done.downloaded++; changed = true;
      });

      // 서버에서 사라진 것이 확인된 오래된 '뺌' 기록은 정리
      const onServer = new Set((listing.images || []).map(x => (parseSlot(x.slot) || {}).pid));
      const stale = tombs.filter(x => !onServer.has(x.pid) && now() - x.t > TOMB_KEEP_MS);
      if (stale.length) { const t = readTomb(); t[id] = (t[id] || []).filter(x => !stale.some(s => s.pid === x.pid)); writeTomb(t); }

      if (changed && cfg.onChange) cfg.onChange({ changed: true });
      return { ok: true, closed: false, limited: p.limited, ...done };
    }

    // 한 번에 하나씩: 돌고 있는 중에 또 부르면 끝난 뒤 한 번 더
    async function sync(draftId) {
      if (!enabled()) return { ok: false, reason: 'disabled' };
      if (!Number.isInteger(draftId) || draftId <= 0) return { ok: false, reason: 'no_draft' };
      if (cfg.online && !cfg.online()) return { ok: false, reason: 'offline' };
      if (state.running) { state.again = true; return state.running; }
      state.current = draftId;
      state.running = (async () => {
        try {
          let r = await round(draftId);
          for (let i = 0; i < 2 && state.again && enabled(); i++) { state.again = false; r = await round(draftId); }
          return r;
        } catch (e) { state.lastError = e; return { ok: false, reason: 'error' }; }
        finally { state.running = null; state.again = false; }
      })();
      return state.running;
    }

    // 로컬을 바꾼 뒤(사진 담기·빼기·대표 바꾸기·초안 번호가 생김) 잠깐 뒤에 맞춤
    let kickTimer = null;
    function kick(getId) {
      if (!enabled()) return;
      timers.clear(kickTimer);
      kickTimer = timers.set(() => { const id = typeof getId === 'function' ? getId() : getId; if (id) sync(id); }, KICK_MS);
    }
    // 발행 되돌리기: 서버에서 지워진 사진이므로 이 기기에 남은 사진을 모두 다시 올림
    async function reuploadAll(draftId) {
      if (!enabled() || !Number.isInteger(draftId)) return;
      for (const r of await images.list(draftId)) await images.patch(r.id, { remote: null, base: null });
      const t = readTomb(); delete t[String(draftId)]; writeTomb(t);
      return sync(draftId);
    }

    // 주기: 초안을 열 때(호출하는 쪽) · 화면이 다시 보일 때 · 보이는 동안 20초마다
    let interval = null;
    function start(getId) {
      const visible = () => (cfg.visible ? cfg.visible() : true);
      const tick = () => { const id = getId(); if (id && visible()) sync(id); };
      if (cfg.addVisibilityListener) cfg.addVisibilityListener(tick);
      interval = timers.every(tick, POLL_MS);
    }
    function stop() { if (interval) timers.stop(interval); timers.clear(kickTimer); }

    // 사진 안내 문구: 지금 실제로 서버와 맞추고 있는지에 따라 (동기화가 꺼졌으면 이 브라우저에만)
    function note() {
      return enabled()
        ? '담은 사진은 이 브라우저에 저장되고, 같은 초안을 여는 내 다른 기기에도 비공개로 맞춰집니다. 발행 완료나 삭제하면 서버 사진은 지워집니다.'
        : '담은 사진은 이 브라우저에만 저장되고 서버로 올라가지 않습니다.';
    }

    return { enabled, sync, kick, removed, reuploadAll, start, stop, note, state, api, _round: round };
  }

  global.SlotSync = { create, plan, hash8, newPid, slotId, parseSlot, resolveSlot, MAX_PHOTOS, CONFIRM };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.SlotSync;
})(typeof window !== 'undefined' ? window : globalThis);
