// 이미지 자리에 담은 사진: 이 브라우저(IndexedDB)에 먼저 저장. 내 환경에서 작업 키가 있으면 slot-sync.js가 뒤에서 서버(비공개)와 맞춘다.
// 기록: { id, draft, label, desc, order, count, blob(PNG), cover, pid?, remote?, base?, jpeg?, at? } — pid 이하는 동기화용 선택 칸(없어도 예전 기록 그대로)
// 네이버는 HTML에 넣은 그림(data:)을 지우고 바깥 주소 그림은 대표 이미지로 못 고르므로,
// 글은 [네이버용 복사]로 한 번, 사진은 한 장씩 그림 데이터(ClipboardItem image/png)로 붙여 넣는다 (2026-12-14 붙여넣기 시험).
(function (global) {
  const MAX_SIDE = 2000;                  // 긴 변 최대
  const MAX_BYTES = 4.5 * 1024 * 1024;    // 한 번에 붙여 넣는 크기를 5MB 아래로
  const JPEG_SIDE = 1600;                 // 확장으로 보내는 사진(JPEG): 긴 변 최대
  const JPEG_BYTES = 2 * 1024 * 1024;     // 한 장 2MB 이하

  // ---------- 저장 ----------
  let dbName = 'dad_studio_images', dbPromise = null;
  const memory = new Map();               // IndexedDB를 못 쓰는 브라우저(일부 비공개 창)용
  let memoryId = 0;

  function open() {
    if (!dbPromise) {
      dbPromise = new Promise((ok) => {
        try {
          const req = indexedDB.open(dbName, 1);
          req.onupgradeneeded = () => req.result.createObjectStore('images', { keyPath: 'id', autoIncrement: true }).createIndex('draft', 'draft');
          req.onsuccess = () => ok(req.result);
          req.onerror = () => ok(null);
        } catch (e) { ok(null); }
      });
    }
    return dbPromise;
  }
  // 한 트랜잭션에서 요청 하나 → 끝나면 그 결과
  async function run(mode, fn) {
    const db = await open();
    if (!db) return undefined;
    return new Promise((ok, no) => {
      const tx = db.transaction('images', mode);
      const req = fn(tx.objectStore('images'));
      tx.oncomplete = () => ok(req && req.result);
      tx.onerror = tx.onabort = () => no(tx.error || new Error('저장 실패'));
    });
  }

  async function list(draft) {
    if (!(await open())) return [...memory.values()].filter(r => r.draft === draft).map(r => ({ ...r }));
    return (await run('readonly', s => s.index('draft').getAll(draft))) || [];
  }
  async function put(record) {
    if (!(await open())) {
      const id = record.id || ++memoryId;
      memory.set(id, { ...record, id });
      return id;
    }
    return run('readwrite', s => s.put(record));
  }
  async function remove(id) {
    if (!(await open())) { memory.delete(id); return; }
    await run('readwrite', s => s.delete(id));
  }
  // 기록 한 건의 일부 칸만 바꿈 (한 트랜잭션에서 읽고 쓰므로 그 사이에 바뀐 다른 칸을 덮어쓰지 않음). 이미 지워진 기록은 되살리지 않고 false
  async function patch(id, fields) {
    const db = await open();
    if (!db) {
      const r = memory.get(id);
      if (!r) return false;
      memory.set(id, { ...r, ...fields });
      return true;
    }
    return new Promise((ok, no) => {
      const tx = db.transaction('images', 'readwrite'), st = tx.objectStore('images');
      let found = false;
      const g = st.get(id);
      g.onsuccess = () => { if (g.result) { found = true; st.put({ ...g.result, ...fields }); } };
      tx.oncomplete = () => ok(found);
      tx.onerror = tx.onabort = () => no(tx.error || new Error('저장 실패'));
    });
  }
  async function clear(draft) {
    for (const r of await list(draft)) await remove(r.id);
  }
  // 새 초안이 처음 서버에 저장돼 번호가 생기면 사진도 그 번호로 옮김
  // (다른 초안으로 옮기면 서버에 있던 이름은 이 초안 것이 아니므로 잊음: pid·jpeg는 그대로)
  async function move(from, to) {
    for (const r of await list(from)) await put({ ...r, draft: to, remote: null, base: null });
  }

  // ---------- 본문의 이미지 자리 ↔ 저장한 사진 ----------
  // slots: NaverFormat.imageSlots() 결과. 자리 번호(order)는 같은 종류(짤·사진·도표) 안에서 셈.
  function describe(slots) {
    const seen = {};
    const total = {};
    slots.forEach(s => { total[s.label] = (total[s.label] || 0) + 1; });
    return slots.map(s => {
      const order = seen[s.label] || 0;
      seen[s.label] = order + 1;
      return { label: s.label, desc: s.desc, order, count: total[s.label] };
    });
  }
  // 설명이 같은 것을 먼저 잇고, 설명을 고친 경우에는 "같은 종류의 자리 수가 그대로일 때만" 순서로 잇는다
  // (자리 줄을 고치는 중에 잠깐 깨져서 순서가 밀려도 다른 사진이 옮겨 붙지 않게)
  function match(slots, records) {
    const infos = describe(slots);
    const found = new Array(infos.length).fill(null);
    const used = new Set();
    const take = (i, r) => { found[i] = r; used.add(r.id); };
    infos.forEach((s, i) => {
      const r = records.find(r => !used.has(r.id) && r.label === s.label && r.desc === s.desc && r.order === s.order);
      if (r) take(i, r);
    });
    infos.forEach((s, i) => {
      if (found[i]) return;
      const near = records.filter(r => !used.has(r.id) && r.label === s.label && r.desc === s.desc)
        .sort((a, b) => Math.abs(a.order - s.order) - Math.abs(b.order - s.order));
      if (near[0]) take(i, near[0]);
    });
    infos.forEach((s, i) => {
      if (found[i]) return;
      const r = records.find(r => !used.has(r.id) && r.label === s.label && r.order === s.order && r.count === s.count);
      if (r) take(i, r);
    });
    // 새 위치·설명을 기억해 둘 것
    const changed = [];
    found.forEach((r, i) => {
      const s = infos[i];
      if (!r || (r.desc === s.desc && r.order === s.order && r.count === s.count)) return;
      Object.assign(r, { desc: s.desc, order: s.order, count: s.count });
      changed.push(r);
    });
    return { found, changed };
  }

  // ---------- 그림 → 붙여 넣을 PNG ----------
  // 다시 그려 저장하므로 사진에 든 위치 정보(EXIF)는 빠진다
  async function toPng(source) {
    let bmp;
    try { bmp = await createImageBitmap(source); }
    catch (e) { throw new Error('이 형식의 사진은 열 수 없습니다(HEIC 등). JPG나 PNG로 바꿔 골라 주세요.'); }
    let scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    for (;;) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * scale));
      c.height = Math.max(1, Math.round(bmp.height * scale));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('PNG 변환 실패')), 'image/png'));
      if (blob.size <= MAX_BYTES || Math.max(c.width, c.height) <= 800) { bmp.close && bmp.close(); return blob; }
      scale *= 0.85;
    }
  }

  // ---------- 그림 → 확장으로 보낼 JPEG (v0.2) ----------
  // 긴 변 1600px · 품질 0.85 · 흰 바탕 · 2MB 이하. 다시 그려 저장하므로 위치 정보(EXIF)가 빠지는 것이 원칙이지만,
  // 아이폰 Safari는 Canvas로 만든 JPEG에도 EXIF 구간(FF E1)을 붙일 수 있어서 한 번 더 잘라 낸다.
  function stripExif(b) {
    if (!(b[0] === 0xFF && b[1] === 0xD8)) return new Blob([b], { type: 'image/jpeg' });
    const keep = [b.subarray(0, 2)];
    let i = 2;
    while (i + 3 < b.length && b[i] === 0xFF && b[i + 1] !== 0xDA) {
      const end = i + 2 + (b[i + 2] << 8 | b[i + 3]);
      if (end > b.length) break;
      if (b[i + 1] !== 0xE1) keep.push(b.subarray(i, end));
      i = end;
    }
    return new Blob([...keep, b.subarray(i)], { type: 'image/jpeg' });
  }
  async function toJpeg(source) {
    let bmp;
    try { bmp = await createImageBitmap(source); }
    catch (e) { throw new Error('이 형식의 사진은 열 수 없습니다(HEIC 등). JPG나 PNG로 바꿔 골라 주세요.'); }
    let scale = Math.min(1, JPEG_SIDE / Math.max(bmp.width, bmp.height)), quality = 0.85;
    for (;;) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * scale));
      c.height = Math.max(1, Math.round(bmp.height * scale));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';                            // 투명한 PNG는 흰 바탕에
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      const raw = await new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('JPEG 변환 실패')), 'image/jpeg', quality));
      const blob = stripExif(new Uint8Array(await raw.arrayBuffer()));
      if (blob.size <= JPEG_BYTES || Math.max(c.width, c.height) <= 400) { bmp.close && bmp.close(); return blob; }
      if (quality > 0.6) quality -= 0.1; else scale *= 0.85;
    }
  }

  const supported = () => !!(global.navigator && navigator.clipboard && navigator.clipboard.write && typeof ClipboardItem !== 'undefined');

  global.SlotImages = { init: (name) => { dbName = name; dbPromise = null; }, list, put, patch, remove, clear, move, describe, match, toPng, toJpeg, stripExif, supported };
})(window);
