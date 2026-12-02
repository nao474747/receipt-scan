/* 領収書 連続スキャン — iPhone Safari 用（ホーム画面に追加して使う）
 *
 * 流れ：カメラを常時表示 → 画面が静止したら自動撮影 → 受付（Apps Script）へ送信（最大3件同時）
 *       → 結果を一覧に表示。撮影はAIの読み取りを待たずに続けられる。
 * 二重登録の防止：
 *   段階1（ここ）  撮影済みの紙が置かれたままなら撮らない。何もない台（背景）も撮らない。
 *   段階2（ここ＋受付）1枚ごとにIDを付け、再送しても受付側で1回だけ登録。
 *   段階3（受付）   日付＋金額＋支払先が同じなら「重複候補」として保留。
 */
(() => {
  'use strict';

  // ---- 調整値 ----
  const TICK_MS = 120;          // 判定の間隔
  const SAMPLE_W = 64, SAMPLE_H = 48;
  const MOTION_STILL = 3.0;     // 前フレームとの差がこれ未満なら「止まっている」
  const MOTION_BIG = 12;        // これ以上なら「手が入った」とみなす
  const SAME_SCENE = 4.0;       // 撮影済みの画面との差がこれ未満なら同じ紙
  const BG_SCENE = 6.0;         // 背景（何もない台）との差がこれ未満なら撮らない
  const STILL_MS = 900;         // この時間止まっていたら撮る
  const COOLDOWN_MS = 1200;     // 撮影後の最短間隔
  const MAX_SIDE = 1600;        // 送信画像の長辺
  const CONCURRENCY = 3;
  const RETRY_WAIT = [2000, 5000, 10000, 20000];
  const KEEP_ITEMS = 100;

  const $ = (s) => document.querySelector(s);
  const video = $('#video');
  const hintEl = $('#hint'), stillBar = $('#stillBar'), listEl = $('#list');

  // ---- 設定 ----
  const settings = {
    get url() { return localStorage.getItem('rs.url') || ''; },
    set url(v) { localStorage.setItem('rs.url', v.trim()); },
    get token() { return localStorage.getItem('rs.token') || ''; },
    set token(v) { localStorage.setItem('rs.token', v.trim()); },
  };
  // 設定用リンク  …/#u=<URL>&t=<合言葉>  で開くと保存する。
  // iPhoneはホーム画面のアプリとSafariで保存領域が別なので、リンクはアドレスに残す
  // （このページのままホーム画面に追加すると、アイコンから開くたびに設定が入る）。
  (function importFromHash() {
    if (!location.hash.includes('u=')) return;
    // 同じリンクは1回だけ取り込む（設定画面で手直しした値を、アイコンから開くたびに上書きしない）
    if (localStorage.getItem('rs.lastHash') === location.hash) return;
    localStorage.setItem('rs.lastHash', location.hash);
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get('u')) settings.url = p.get('u');
    if (p.get('t')) settings.token = p.get('t');
  })();
  // Safariで開いているときは、ホーム画面への追加を案内する
  if (!navigator.standalone && !matchMedia('(display-mode: standalone)').matches && /iPhone|iPad/.test(navigator.userAgent)) {
    const tip = document.getElementById('a2hs');
    if (tip) tip.hidden = false;
  }

  // ---- 一覧（端末内に最新100件を保持） ----
  /** @type {Array<{id:string,status:string,thumb:string,image?:string,res?:any,tries:number,err?:string,sig?:Float32Array,at:number}>} */
  let items = [];
  try { items = JSON.parse(localStorage.getItem('rs.items') || '[]').filter((it) => it.status !== 'sending'); } catch { items = []; }
  const save = () => {
    const keep = items.filter((it) => it.status !== 'sending' && it.status !== 'not_receipt').slice(0, KEEP_ITEMS)
      .map(({ id, status, thumb, res, at }) => ({ id, status, thumb, res, at }));
    try { localStorage.setItem('rs.items', JSON.stringify(keep)); } catch { /* 容量超過は無視 */ }
  };

  let sessionCount = 0;
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

  // ---- 開始 ----
  let audioCtx = null;
  $('#btnStart').addEventListener('click', start);
  $('#btnSettings0').addEventListener('click', openSettings);
  $('#btnSettings').addEventListener('click', openSettings);

  async function start() {
    if (!settings.url || !settings.token) { openSettings(); return; }
    try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { audioCtx = null; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } },
      });
      video.srcObject = stream;
      await video.play();
    } catch (e) {
      alert('カメラを使えません：' + (e && e.message || e) + '\n設定 > Safari > カメラ を「許可」にしてください。');
      return;
    }
    $('#start').hidden = true;
    $('#app').hidden = false;
    keepAwake();
    setHint(auto ? "idle" : "manual");
    render();
    setInterval(tick, TICK_MS);
  }

  // 画面が消えないようにする（対応端末のみ）
  let wakeLock = null;
  async function keepAwake() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch { /* 非対応 */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !$('#app').hidden) keepAwake(); });
  window.addEventListener('beforeunload', (e) => {
    if (items.some((it) => it.status === 'sending')) { e.preventDefault(); e.returnValue = ''; }
  });

  // ---- 自動撮影の判定 ----
  let auto = false; // 既定はOFF（丸ボタンで撮影）。上の「自動」で切り替え
  $('#btnAuto').addEventListener('click', () => {
    auto = !auto;
    $('#btnAuto').setAttribute('aria-pressed', String(auto));
    $('#btnAuto').textContent = auto ? '自動 ON' : '自動 OFF';
    stillSince = 0; setHint(auto ? 'idle' : 'manual');
  });
  $('#btnShutter').addEventListener('click', () => capture(true));

  const small = document.createElement('canvas');
  small.width = SAMPLE_W; small.height = SAMPLE_H;
  const sctx = small.getContext('2d', { willReadFrequently: true });

  let prevSig = null;        // 前フレーム
  let lastShotSig = null;    // 最後に撮った画面
  let background = null;     // 「領収書なし」と判定された画面
  let rearmed = true;        // 撮影後に手が入ったか／画面が変わったか
  let stillSince = 0;
  let lastShotAt = 0;

  function sample() {
    if (!video.videoWidth) return null;
    sctx.drawImage(video, 0, 0, SAMPLE_W, SAMPLE_H);
    const d = sctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
    const g = new Float32Array(SAMPLE_W * SAMPLE_H);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) g[j] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    // 明るさの変化（露出の自動調整）に引っぱられないよう平均を引く
    let m = 0; for (const v of g) m += v; m /= g.length;
    for (let j = 0; j < g.length; j++) g[j] -= m;
    return g;
  }
  const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

  function tick() {
    const sig = sample();
    if (!sig) return;
    const motion = prevSig ? diff(sig, prevSig) : 99;
    prevSig = sig;
    if (!auto) { stillBar.style.width = '0'; return; }

    if (motion >= MOTION_BIG) rearmed = true;
    if (lastShotSig && diff(sig, lastShotSig) >= SAME_SCENE * 2) rearmed = true;

    if (motion >= MOTION_STILL) { stillSince = 0; stillBar.style.width = '0'; setHint('moving'); return; }

    // 止まっている
    if (background && diff(sig, background) < BG_SCENE) { stillSince = 0; stillBar.style.width = '0'; setHint('idle'); return; }
    if (lastShotSig && (!rearmed || diff(sig, lastShotSig) < SAME_SCENE)) { stillSince = 0; stillBar.style.width = '0'; setHint('same'); return; }

    const now = performance.now();
    if (!stillSince) stillSince = now;
    const p = Math.min(1, (now - stillSince) / STILL_MS);
    stillBar.style.width = (p * 100) + '%';
    setHint('steady');
    if (p >= 1 && now - lastShotAt > COOLDOWN_MS) capture(false, sig);
  }

  const HINTS = {
    idle: '領収書を置いてください', moving: '動いています…', steady: 'そのまま…',
    same: '撮影済み — 次の領収書へ', manual: '下の丸ボタンで撮影',
  };
  let hintKey = '';
  function setHint(k) { if (k !== hintKey) { hintKey = k; hintEl.textContent = HINTS[k]; } }

  // ---- 撮影 ----
  const big = document.createElement('canvas');
  const thumbC = document.createElement('canvas');

  function capture(manual, sig) {
    if (!video.videoWidth) return;
    sig = sig || sample();
    const vw = video.videoWidth, vh = video.videoHeight;
    const k = Math.min(1, MAX_SIDE / Math.max(vw, vh));
    big.width = Math.round(vw * k); big.height = Math.round(vh * k);
    big.getContext('2d').drawImage(video, 0, 0, big.width, big.height);
    const image = big.toDataURL('image/jpeg', 0.85).split(',')[1];
    const tk = 300 / Math.max(vw, vh);
    thumbC.width = Math.round(vw * tk); thumbC.height = Math.round(vh * tk);
    thumbC.getContext('2d').drawImage(video, 0, 0, thumbC.width, thumbC.height);
    const thumb = thumbC.toDataURL('image/jpeg', 0.7);

    lastShotSig = sig; rearmed = false; stillSince = 0; lastShotAt = performance.now();
    stillBar.style.width = '0';
    flash(); beep(880, 0.08);

    const item = { id: newId(), status: 'sending', thumb, image, tries: 0, sig, at: Date.now(), manual };
    items.unshift(item);
    render();
    pump();
  }

  function flash() {
    const f = $('#flash');
    f.classList.add('on');
    requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('on')));
  }
  function beep(freq, dur) {
    if (!audioCtx) return;
    try {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = freq; g.gain.value = 0.15;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + dur);
    } catch { /* 無音でよい */ }
  }

  // ---- 送信キュー ----
  let active = 0;
  function pump() {
    while (active < CONCURRENCY) {
      const next = items.slice().reverse().find((it) => it.status === 'sending' && !it.inflight && !(it.waitUntil > Date.now()));
      if (!next) break;
      send(next);
    }
  }
  setInterval(pump, 1000);

  async function post(body) {
    const r = await fetch(settings.url, {
      method: 'POST',
      // text/plain にすると事前確認（CORS preflight）なしで Apps Script に届く
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: settings.token, ...body }),
      redirect: 'follow',
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  async function send(item) {
    item.inflight = true; active++;
    try {
      const res = await post({ action: 'scan', id: item.id, image: item.image });
      if (!res.ok) {
        if (res.error === 'unauthorized') { fail(item, '合言葉が違います（設定を確認）', false); return; }
        throw new Error(res.error || '受付エラー');
      }
      applyResult(item, res);
    } catch (e) {
      fail(item, explain(e), true);
    } finally {
      item.inflight = false; active--;
      render(); save(); pump();
    }
  }

  // 通信エラーを、直し方が分かる言葉にする
  function explain(e) {
    const m = String(e && e.message || e);
    if (/Load failed|Failed to fetch|NetworkError/i.test(m)) {
      return navigator.onLine === false ? '電波がありません' : '受付につながりません（Apps Scriptの公開設定「全員」を確認）';
    }
    if (/JSON|Unexpected token|SyntaxError/i.test(m)) return '受付から想定外の返事（デプロイを「新バージョン」で出し直す）';
    return m;
  }

  function fail(item, msg, retry) {
    item.err = msg;
    if (retry && item.tries < RETRY_WAIT.length) {
      item.waitUntil = Date.now() + RETRY_WAIT[item.tries++];
      return; // sending のまま。同じIDで送り直す（受付側で1回だけ登録）
    }
    item.status = 'error';
    beep(220, 0.25);
  }

  function applyResult(item, res) {
    item.res = res; item.err = '';
    item.status = res.status;
    if (res.status === 'not_receipt') {
      background = item.sig || background; // 何もない台を覚えて、以後は撮らない
      setTimeout(() => { items = items.filter((x) => x !== item); render(); }, 2500);
    } else {
      delete item.image;
      if (res.status === 'ok' || res.status === 'check') sessionCount++;
      if (res.status === 'duplicate') beep(330, 0.2);
    }
  }

  // ---- 表示 ----
  const LABEL = { sending: '読み取り中', ok: '登録', check: '要確認', duplicate: '重複候補', error: '失敗', not_receipt: '領収書なし', discarded: '破棄' };
  const yen = (n) => n ? '¥' + Number(n).toLocaleString('ja-JP') : '¥—';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function render() {
    $('#counter').textContent = sessionCount + '件';
    listEl.innerHTML = items.filter((it) => it.status !== 'discarded').map((it) => {
      const r = it.res || {};
      let main, sub = '', acts = '';
      if (it.status === 'sending') {
        main = '<span class="payee">読み取っています…</span>';
        if (it.err) sub = '再送します：' + esc(it.err);
      } else if (it.status === 'error') {
        main = '<span class="payee">送信できませんでした</span>';
        sub = esc(it.err || '');
        acts = '<button data-act="retry">再送</button>';
      } else if (it.status === 'not_receipt') {
        main = '<span class="payee">領収書が見つかりません</span>';
      } else {
        main = `<span class="amount">${yen(r.amount)}</span><span class="payee">${esc(r.payee || '支払先不明')}</span>`;
        sub = esc(r.date || '日付不明');
        if (it.status === 'check') sub += '　' + esc(r.check || '');
        if (it.status === 'duplicate') {
          const m = r.match || {};
          sub += `　既に登録あり：${esc(m.date || '')} ${esc(m.payee || '')} ${yen(m.amount)}${r.matchRow ? `（${r.matchRow}行目）` : ''}`;
          acts = '<button data-act="confirm" class="primary">別の支払いなので登録</button><button data-act="discard">破棄</button>';
        }
      }
      return `<li class="item ${it.status}" data-id="${esc(it.id)}">
        <img src="${it.thumb}" alt="" />
        <div class="body"><div class="main">${main}</div>${sub ? `<div class="sub">${sub}</div>` : ''}${acts ? `<div class="acts">${acts}</div>` : ''}</div>
        <span class="badge">${LABEL[it.status] || it.status}</span>
      </li>`;
    }).join('');
  }

  listEl.addEventListener('click', async (e) => {
    const li = e.target.closest('.item');
    if (!li) return;
    const item = items.find((x) => x.id === li.dataset.id);
    if (!item) return;
    const act = e.target.closest('button')?.dataset.act;
    if (act === 'retry') {
      if (!item.image) { toast('画像が残っていないため再送できません'); return; }
      item.status = 'sending'; item.tries = 0; item.waitUntil = 0; render(); pump(); return;
    }
    if (act === 'confirm' || act === 'discard') {
      try {
        const res = await post({ action: act, id: item.id });
        if (!res.ok) throw new Error(res.error);
        if (act === 'confirm') { item.res = { ...item.res, ...res }; item.status = 'ok'; sessionCount++; }
        else item.status = 'discarded';
        render(); save();
      } catch (err) { toast('失敗しました：' + (err.message || err)); }
      return;
    }
    if (['ok', 'check', 'duplicate'].includes(item.status)) openEdit(item);
  });

  // ---- 修正 ----
  const dlgEdit = $('#dlgEdit');
  let editing = null;
  function openEdit(item) {
    editing = item;
    const r = item.res || {};
    $('#editImg').src = item.thumb;
    $('#edDate').value = r.date || '';
    $('#edPayee').value = r.payee || '';
    $('#edAmount').value = r.amount || '';
    dlgEdit.showModal();
  }
  dlgEdit.addEventListener('close', async () => {
    if (dlgEdit.returnValue !== 'save' || !editing) return;
    const item = editing; editing = null;
    try {
      const res = await post({ action: 'update', id: item.id, date: $('#edDate').value, payee: $('#edPayee').value, amount: $('#edAmount').value });
      if (!res.ok) throw new Error(res.error);
      item.res = { ...item.res, ...res, check: '' };
      if (item.status === 'check') item.status = 'ok';
      render(); save(); toast('直しました');
    } catch (err) { toast('保存できませんでした：' + (err.message || err)); }
  });

  // ---- 設定画面 ----
  const dlgSettings = $('#dlgSettings');
  function openSettings() {
    $('#inUrl').value = settings.url;
    $('#inToken').value = settings.token;
    $('#testResult').textContent = '';
    dlgSettings.showModal();
  }
  dlgSettings.addEventListener('close', () => {
    if (dlgSettings.returnValue !== 'save') return;
    settings.url = $('#inUrl').value;
    settings.token = $('#inToken').value;
    toast('保存しました');
  });
  $('#btnTest').addEventListener('click', async () => {
    const out = $('#testResult');
    out.textContent = '確認中…';
    try {
      const r = await fetch($('#inUrl').value.trim(), {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ token: $('#inToken').value.trim(), action: 'ping' }),
      });
      const j = await r.json();
      out.textContent = j.ok ? 'つながりました ✓' : (j.error === 'unauthorized' ? '合言葉が違います' : 'エラー：' + j.error);
    } catch (e) { out.textContent = explain(e); }
  });

  let toastTimer = 0;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2200);
  }

  // テスト用の窓口（自動テストからのみ使う）
  window.__rs = { get items() { return items; }, get hint() { return hintKey; } };
})();
