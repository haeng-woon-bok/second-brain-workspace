// 네이버로 보내기: 크롬 확장 '인사이트 스튜디오 보내기'(chrome-extension/)와 이어 주는 다리
// 확장이 없으면 화면은 예전 그대로다 ([네이버용 복사]). 확장이 있으면 [네이버로 보내기]가 그 자리를 대신한다.
// 흐름: 빈칸 점검(precheckThen) → 클립보드에 먼저 복사 → 확장에 요청(SEND) → 진행·결과(STATUS)를 마감 바에
// 사진(확장 v0.2 이상, caps에 'images'): 번호와 대표 여부만 보내고, 사진은 네이버 탭이 요청할 때 한 장씩(IMAGE_ASK → IMAGE_DATA) 내줌.
//   보낸 순간의 사진을 이 페이지 메모리에 잡아 두고(pin), 다 받았거나 결과가 오거나 10분이 지나면 놓는다(unpin). 저장하지 않음.
//   예전 확장이거나 사진을 못 넣었으면 기존 차례 복사 띠(startSeq)로 이어 감.
// index.html의 함수(precheckThen, doCopyForNaver, showToast, showPublishBar, photosToSend …)는 버튼을 누를 때 쓴다.
(function (global) {
  const PING_MS = 500;       // 누른 순간 확장이 살아 있는지 확인
  const ACK_MS = 5000;       // 보내기 요청에 답이 올 때까지
  const TITLE_MAX = 200;
  const $ = (id) => document.getElementById(id);

  // ---------- 확장 감지: 확장이 <html data-insight-ext="1">을 달아 둠 ----------
  const isReady = () => document.documentElement.getAttribute('data-insight-ext') === '1';
  function syncButtons() {
    const on = isReady();
    $('btn-send-naver').classList.toggle('hidden', !on);
    $('btn-copy-naver').classList.toggle('hidden', on);
    $('pop-copy-naver').classList.toggle('hidden', !on);
  }

  // ---------- 확장과 주고받기 ----------
  const waiting = new Map();     // 요청 번호 → 답을 받을 함수
  let current = '';              // 지금 보낸 글의 요청 번호 (예전 요청의 소식은 버림)
  let busy = false;

  const newId = () => global.crypto && crypto.randomUUID ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  // 답(PONG·ACK·ERROR)이 ms 안에 없으면 null
  function ask(type, requestId, data, ms) {
    return new Promise((ok) => {
      const end = (m) => { clearTimeout(timer); waiting.delete(requestId); ok(m); };
      const timer = setTimeout(end, ms, null);
      waiting.set(requestId, end);
      window.postMessage({ source: 'insight-studio', v: 1, type, requestId, ...data }, location.origin);
    });
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const m = e.data;
    if (!m || typeof m !== 'object' || m.source !== 'insight-ext' || m.v !== 1) return;
    if (m.type === 'STATUS') { if (m.requestId === current) onStatus(m); return; }
    if (m.type === 'IMAGE_ASK') { giveImage(m); return; }
    if (m.type === 'RELEASE') { unpin(m.requestId); return; }
    const end = waiting.get(m.requestId);
    if (end) end(m);
  });
  const ping = async () => { const m = await ask('PING', newId(), {}, PING_MS); return m && m.type === 'PONG' ? m : null; };
  const canSendImages = (pong) => !!(pong && Array.isArray(pong.caps) && pong.caps.includes('images'));

  // ---------- 사진 잡아 두기: 보낸 순간의 사진을 메모리에만. 최대 10분 (타이머와 시각을 함께 봄) ----------
  const PIN_MS = 10 * 60 * 1000, pins = new Map();       // 요청 번호 → { photos: Map(번호 → 담은 사진), jpeg: Map(번호 → JPEG), until, timer }
  const unpin = (id) => { const p = pins.get(id); if (p) { clearTimeout(p.timer); pins.delete(id); } };
  const pin = (id, list) => pins.set(id, {
    photos: new Map(list.map(p => [p.n, p.rec])), jpeg: new Map(), until: Date.now() + PIN_MS, timer: setTimeout(unpin, PIN_MS, id)
  });
  // 확장이 사진 한 장을 요청했을 때 (IMAGE_ASK): JPEG(긴 변 1600px, 2MB 이하)로 만들어 줌. 없거나 만료면 blob: null
  async function giveImage({ requestId, n }) {
    let p = pins.get(requestId);
    if (p && Date.now() > p.until) { unpin(requestId); p = null; }
    let blob = null;
    if (p && p.photos.has(n)) {
      const rec = p.photos.get(n);
      blob = p.jpeg.get(n) || rec.jpeg || null;
      if (!blob) {
        blob = await SlotImages.toJpeg(rec.blob).catch(() => null);
        if (blob && pins.get(requestId) === p) p.jpeg.set(n, blob);
      }
    }
    window.postMessage({ source: 'insight-studio', v: 1, type: 'IMAGE_DATA', requestId, n, blob }, location.origin);
  }

  // 보낸 서식 개수 (확장이 붙인 뒤 빠진 서식이 있는지 비교). NaverFormat.toHtmlA의 출력 기준
  function countFormats(html) {
    const n = (re) => (String(html).match(re) || []).length;
    return {
      mark: n(/<span style="background-color:/g), bold: n(/<b>/g), heading: n(/<span style="font-size:24px;">/g),
      hr: n(/<hr>/g), link: n(/<a href="/g)
    };
  }

  // ---------- 보내기 ----------
  const titleAction = () => $('draft-title').value.trim() ? { label: '제목도 복사', run: copyTitle } : null;

  // [네이버로 보내기]: 복사와 같은 빈칸 점검을 거친 뒤 보냄
  function sendToNaver() {
    return precheckThen(doSendToNaver, { title: '보내기 전에 잠깐', ok: '그래도 보내기', empty: '⚠️ 보낼 내용이 없습니다.' });
  }
  async function doSendToNaver() {
    if (busy) return;
    const text = $('refined-output').value.trim(), title = $('draft-title').value.replace(/\s+/g, ' ').trim();
    if ([...title].length > TITLE_MAX) { showToast(`⚠️ 제목이 ${TITLE_MAX}자를 넘습니다. 줄인 뒤 다시 눌러 주세요.`); return; }
    const btn = $('btn-send-naver');
    busy = btn.disabled = true;
    try {
      const photos = await photosToSend();       // 보내는 순간의 담은 사진 (자리를 새로 읽음). 확장이 받을 수 있을 때만 씀
      const html = NaverFormat.toHtmlA(text, { cover: coverSlot() }), plain = NaverFormat.toPlain(text);
      const alive = ping();
      // 무슨 일이 있어도 바로 Ctrl+V 할 수 있게 먼저 복사
      const copied = await NaverFormat.copyRich(html, plain).catch(() => false);
      const pong = await alive;
      if (!pong) {
        document.documentElement.removeAttribute('data-insight-ext');
        syncButtons();
        return await copyInstead(copied, '확장 프로그램과 연결이 끊겼습니다. 새로고침(F5)하면 다시 보낼 수 있습니다.');
      }
      if (!global.__studioBlogId) return await copyInstead(copied, '블로그 정보를 아직 불러오지 못했습니다. 새로고침한 뒤 다시 보내 주세요.');

      current = newId();
      const withImages = canSendImages(pong) && photos.length > 0;
      if (withImages) pin(current, photos);                  // 요청이 가기 전에 잡아 둠 (네이버 탭이 곧바로 요청할 수 있음)
      const data = { blogId: global.__studioBlogId, title, html, plain, sentCounts: countFormats(html) };
      if (withImages) data.images = photos.map(p => ({ n: p.n, cover: p.cover }));
      const sentId = current;
      const r = await ask('SEND', sentId, data, ACK_MS);
      if (!r || r.type !== 'ACK') { unpin(sentId); return await copyInstead(copied, wordFor(SEND_ERROR, r && r.code, '확장 프로그램이 답하지 않아 보내지 못했습니다.')); }
      if (!withImages) startSeq();                           // 사진을 확장에 맡기지 않았으면 한 장씩 복사하는 띠
      showPublishBar();
      setPublishStatus('네이버 글쓰기 창에 채우는 중입니다…');
    } finally {
      busy = btn.disabled = false;
    }
  }
  // 확장으로 보낼 수 없을 때: 기존 [네이버용 복사]로 이어 감
  async function copyInstead(copied, why) {
    current = '';
    await doCopyForNaver();
    if (copied) showToast(`⚠️ ${why} 글은 서식째 복사해 두었으니 네이버 글쓰기 본문에 붙여 넣으세요.`, titleAction());
  }

  // ---------- 진행·결과 문구 ----------
  const wordFor = (table, code, other) => Object.hasOwn(table, code) ? table[code] : other;
  const SEND_ERROR = {
    DISCONNECTED: '확장 프로그램과 연결이 끊겼습니다. 새로고침(F5)하면 다시 보낼 수 있습니다.',
    TITLE_TOO_LONG: `제목이 ${TITLE_MAX}자를 넘어 보내지 못했습니다.`,
    HTML_TOO_BIG: '글이 너무 길어 보내지 못했습니다.',
    NO_GESTURE: '버튼을 누른 뒤 시간이 지나 보내지 못했습니다. 다시 눌러 주세요.',
    BAD_IMAGES: '사진 정보가 올바르지 않아 보내지 못했습니다. 사진은 15장까지 넣을 수 있습니다.'
  };
  const WAITING = {
    login: '네이버 로그인을 기다리는 중입니다. 로그인하면 이어서 채웁니다.',
    loading: '네이버 글쓰기 창이 열리기를 기다리는 중입니다.',
    hidden: '네이버 탭을 열어 보면 이어서 채웁니다.',
    popup: '네이버 탭의 안내 창에서 골라 주세요. 닫히면 이어서 채웁니다.',
    click: '네이버 탭에서 본문 칸을 한 번 클릭해 주세요. 이어서 채웁니다.'
  };
  const RESULT = {
    OK: '✅ 네이버에 제목과 본문을 채웠습니다.',
    OK_NO_TITLE: '✅ 네이버에 본문을 채웠습니다. 제목은 직접 적어 주세요.',
    OK_FORMAT: '✅ 네이버에 글을 모두 채웠습니다. 서식 일부는 확인해 주세요.',
    OK_PHOTOS_PARTIAL: '⚠️ 네이버에 글은 채웠지만 사진 일부는 직접 넣어야 합니다.',
    TITLE_MANUAL: '✅ 네이버에 본문을 채웠습니다. 제목은 직접 붙여 주세요.',
    TITLE_MIXED: '✅ 네이버에 본문을 채웠습니다. 제목 칸은 고쳐 주세요.',
    NOT_EMPTY: '⚠️ 네이버에 쓰던 글이 있어 덮어쓰지 않았습니다.',
    BODY_PARTIAL: '⚠️ 네이버에 들어간 본문이 보낸 글과 다릅니다. 확인해 주세요.',
    OTHER_ACCOUNT: '⚠️ 네이버에 다른 계정으로 로그인되어 있어 채우지 않았습니다.',
    EXPIRED: '⚠️ 시간이 지나 보내기를 멈췄습니다. 다시 눌러 주세요.',
    TAB_CLOSED: '네이버 탭이 닫혀 보내기를 멈췄습니다.'
  };
  // 사진 결과를 한 문장으로: 모두 넣었거나, 몇 장만 넣었거나, 못 받았거나
  function photoWords(p) {
    if (!p || !p.total) return '';
    if (p.inserted >= p.total) return ` 사진 ${p.total}장도 넣었습니다. 대표 사진 표시는 직접 확인해 주세요.`;
    if (!p.got) return ' 사진은 받지 못했습니다. 아래 띠에서 한 장씩 복사해 붙여 주세요.';
    return ` 사진은 ${p.inserted}/${p.total}장만 넣었습니다. 나머지는 아래 띠에서 한 장씩 복사해 붙여 주세요.`;
  }
  function onStatus(m) {
    const final = m.state === 'done' || m.state === 'manual' || m.state === 'failed';
    const p = m.photos && m.photos.total ? m.photos : null;
    const text = m.state === 'filling' ? '네이버 글쓰기 창에 채우는 중입니다…'
      : m.state === 'photos' ? `네이버에 사진을 넣는 중입니다 (${m.done}/${m.total}장)…`
      : m.state === 'waiting' ? wordFor(WAITING, m.reason, WAITING.loading)
      : wordFor(RESULT, m.code, '⚠️ 자동으로 채우지 못했습니다. 네이버 탭의 안내에 따라 붙여 넣어 주세요.') + photoWords(p);
    if (final) { unpin(m.requestId); current = ''; }
    // 마감 바를 닫았거나 다른 글로 넘어갔으면 결과만 짧게 알림
    if (!$('publish-bar').classList.contains('hidden')) setPublishStatus(text);
    else if (final) showToast(text);
    // 사진을 다 넣지 못했거나 못 받았으면 한 장씩 복사하는 띠를 켬
    if (final && p && p.inserted < p.total) startSeq();
  }

  global.sendToNaver = sendToNaver;
  global.NaverSend = { isReady, countFormats, pins };

  syncButtons();
  new MutationObserver(syncButtons).observe(document.documentElement, { attributes: true, attributeFilter: ['data-insight-ext'] });
})(window);
