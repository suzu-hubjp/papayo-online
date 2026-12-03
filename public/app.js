'use strict';
const $ = id => document.getElementById(id);
const SUIT = { S: '♠ スペード', H: '♥ ハート', C: '♣ クラブ', D: '♦ ダイヤ', P: 'パヨー' };
const SUIT_MARK = { S: '♠', H: '♥', C: '♣', D: '♦', P: 'P' };
// BGA風: プレイヤーごとの固定カラー (座席順で割り当て、全員の画面で同じ色)
const PLAYER_COLORS = ['#d32f2f', '#1565c0', '#2e7d32', '#ef6c00', '#6a1b9a', '#00838f', '#ad1457', '#4e342e'];
const playerColor = p => PLAYER_COLORS[(p && p.colorIdx != null ? p.colorIdx : 0) % PLAYER_COLORS.length];
let lastNoticeText = '';
let ws, state = null, selected = new Set();
let session = JSON.parse(localStorage.getItem('papayo-online-room') || 'null');
let prevHandIds = new Set();   // 手札アニメーション用: 前回表示した手札
let prevTrickKey = '';         // 場札アニメーション用
let renderedLogSeq = 0;        // ログの新規行アニメーション用

function toast(msg) { const t = $('toast'); t.textContent = msg; t.style.display = 'block'; setTimeout(() => t.style.display = 'none', 3000); }

/* ===== UIモード (PC表示 / スマホ表示) =====
   端末ごとのローカル設定で、サーバー・ルーム・対戦相手には一切影響しない (クロスプレイ対応)。
   切り替えは body のクラスを差し替えるだけで、再読み込みも WebSocket 切断も発生しない。
   そのため部屋から退出させられることはなく、手札や進行状態もそのまま保持される。
   選択はルームセッションとは別キーに保存し、切り替え処理はセッション保存には一切触れない。 */
const UI_MODE_KEY = 'papayo-ui-mode';
let uiMode = (() => {
  const saved = localStorage.getItem(UI_MODE_KEY);
  if (saved === 'pc' || saved === 'sp') return saved; // 手動選択が最優先
  return window.innerWidth <= 900 ? 'sp' : 'pc';       // 初回だけ画面幅から自動判定
})();
function applyUiMode(mode, save) {
  uiMode = mode;
  document.body.classList.toggle('ui-pc', mode === 'pc');
  document.body.classList.toggle('ui-sp', mode === 'sp');
  $('uiPcBtn').classList.toggle('active', mode === 'pc');
  $('uiSpBtn').classList.toggle('active', mode === 'sp');
  if (save) localStorage.setItem(UI_MODE_KEY, mode);
  // 座標ベースのゴーストは旧レイアウト前提なので消去する (実カードの表示には影響しない)
  const layer = $('fxLayer'); if (layer) layer.innerHTML = '';
  // 【重要】切り替えでは render() しない。全体を再レンダーすると手札・場札・ログのDOMが
  // 作り直され、進行中のアニメーション (場札を隠す処理やその復帰タイマー)、パス選択、
  // クリック操作 (押下中に対象要素が差し替わるとクリック自体が成立しなくなる) と競合し、
  // 短時間で複数回切り替えると操作できなくなる。表示モードで変わるのはアリーナの
  // 実サイズだけなので、頂点位置だけを既存スロットに対して再計算する (状態・接続には触れない)。
  repositionSlots();
}
// アリーナ内の各プレイヤースロットを、現在の実サイズに合わせて正多角形の頂点位置へ置き直す。
// DOM要素は作り直さず style だけを更新する (render() の配置計算と同じ式・同じ順序)。
function repositionSlots() {
  if (!state || state.phase === 'lobby') return;
  const arena = $('trickArea'); if (!arena) return;
  const slots = arena.querySelectorAll('.slot');
  const n = state.players.length;
  if (!slots.length || slots.length !== n) return;
  const aW = arena.clientWidth || 900, aH = arena.clientHeight || 560;
  const radius = Math.min(aW * 0.42, aH * 0.34);
  slots.forEach((slot, k) => {
    const ang = (90 + k * (360 / n)) * Math.PI / 180;
    slot.style.left = `${(aW / 2 + radius * Math.cos(ang)) / aW * 100}%`;
    slot.style.top = `${(aH / 2 + radius * Math.sin(ang)) / aH * 100}%`;
  });
}
$('uiPcBtn').onclick = () => applyUiMode('pc', true);
$('uiSpBtn').onclick = () => applyUiMode('sp', true);
applyUiMode(uiMode, false);

/* ===== 移動アニメーション (FLIP風ゴースト方式) =====
   ゴーストは #fxLayer 上の使い捨て要素で、実DOMのカードとは分離して管理する。
   状態の再描画で実カードが作り直されても、ゴースト側だけが飛んで消えるので二重表示・消失が起きない。
   他人のカードの移動は必ず裏面ゴーストで表現し、手札の中身は一切使わない。 */
const REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
const slotEl = pid => document.querySelector(`#trickArea .slot[data-player-id="${pid}"]`);
const slotRectOf = pid => { const el = slotEl(pid); return el ? el.getBoundingClientRect() : null; };
const handAreaRect = () => { const el = $('hand'); return el ? el.getBoundingClientRect() : null; };
const deckRectOf = () => { const el = document.querySelector('#trickArea .deckPile'); return el ? el.getBoundingClientRect() : null; };
// 再描画の直前に、現在の手札カードとスロットの実位置を記録しておく (移動の発生元になる)
function captureRects() {
  const handRects = new Map(), slotRects = new Map(), slotCardRects = new Map();
  document.querySelectorAll('#hand .card[data-card-id]').forEach(el => handRects.set(el.dataset.cardId, el.getBoundingClientRect()));
  document.querySelectorAll('#trickArea .slot[data-player-id]').forEach(el => {
    slotRects.set(el.dataset.playerId, el.getBoundingClientRect());
    const c = el.querySelector('.card'); if (c) slotCardRects.set(el.dataset.playerId, c.getBoundingClientRect());
  });
  return { handRects, slotRects, slotCardRects };
}
function backGhost(w = 54, h = 76) {
  const d = document.createElement('div');
  d.className = 'card ghost back';
  d.style.width = `${w}px`; d.style.height = `${h}px`;
  return d;
}
// from の中心から to の中心へ、ゴーストを実際に移動させる
function flyGhost(el, from, to, opts = {}) {
  if (REDUCED || !from || !to) return;
  const layer = $('fxLayer'); if (!layer) return;
  const duration = opts.duration || 420, delay = opts.delay || 0;
  el.style.left = `${from.left}px`; el.style.top = `${from.top}px`;
  if (!el.style.width) { el.style.width = `${from.width}px`; el.style.height = `${from.height}px`; }
  layer.appendChild(el);
  const tw = el.offsetWidth || from.width, th = el.offsetHeight || from.height;
  const dx = (to.left + to.width / 2) - (from.left + tw / 2);
  const dy = (to.top + to.height / 2) - (from.top + th / 2);
  const s = opts.endScale != null ? opts.endScale : Math.max(.2, Math.min(1.3, to.width / Math.max(tw, 1)));
  const anim = el.animate([
    { transform: 'translate(0,0) scale(1)', opacity: 1 },
    { transform: `translate(${dx}px,${dy}px) scale(${s})`, opacity: opts.endOpacity != null ? opts.endOpacity : 1 },
  ], { duration, delay, easing: 'cubic-bezier(.22,.8,.32,1)', fill: 'forwards' });
  const done = () => el.remove();
  if (anim) { anim.onfinish = done; anim.oncancel = done; }
  setTimeout(done, delay + duration + 150); // 保険: 終了イベントが来なくても必ず消す
}
window.addEventListener('resize', () => { const l = $('fxLayer'); if (l) l.innerHTML = ''; });

function runAnimations(prev, next, cap) {
  if (!prev || REDUCED) return;
  try {
    // 6. 手番移行パルス
    if (next.currentTurnId && next.currentTurnId !== prev.currentTurnId) {
      const s = slotEl(next.currentTurnId); if (s) s.classList.add('turn-pulse');
    }
    // 1. 配布: 山札 (卓中央) → 各プレイヤーの持ち札方向
    if (next.phase === 'passing' && prev.phase !== 'passing') dealAnim(next);
    // 2. パス受け取り: 右隣 → 各プレイヤーの持ち札方向
    if (prev.phase === 'passing' && next.phase === 'playing') passAnim(next);
    // 5. ダイス
    if (next.papayooSuit && next.papayooSuit !== prev.papayooSuit) diceAnim(next);
    // 3. 出す: 新しく場に出たカードを発生元からスロットへ飛ばす
    const prevPlayed = new Set((prev.trick || []).map(t => `${t.playerId}:${t.card.id}`));
    for (const t of (next.trick || [])) if (!prevPlayed.has(`${t.playerId}:${t.card.id}`)) playAnim(t, next, cap);
    // 4. トリック回収: 場札全部が勝者の方へ飛んで縮む
    if (prev.trickResolving && prev.trick && prev.trick.length && next.trick.length === 0 && next.lastTrick) collectAnim(prev, next, cap);
  } catch (e) { /* アニメーションの失敗でゲーム表示を止めない */ }
}
// 配布: 中央の山札から、自分の分は手札エリアへ、他人の分はその人のスロット (持ち札表示) へ順に集まる
function dealAnim(next) {
  const deck = deckRectOf(); if (!deck) return;
  const per = Math.min((next.players[0] && next.yourHand.length) || (next.players[0] && next.players[0].handCount) || 0, 6);
  next.players.forEach((p, order) => {
    const dest = p.id === next.youId ? handAreaRect() : slotRectOf(p.id);
    if (!dest) return;
    for (let i = 0; i < per; i++) {
      const g = backGhost(54, 76);
      const from = { left: deck.left + deck.width / 2 - 27, top: deck.top + deck.height / 2 - 38, width: 54, height: 76 };
      const to = { left: dest.left + dest.width / 2 - 27 + ((i % 3) - 1) * 12, top: dest.top + dest.height / 2 - 38, width: 54, height: 76 };
      flyGhost(g, from, to, { duration: 430, delay: i * 80 + order * 45, endScale: p.id === next.youId ? .95 : .55, endOpacity: 0 });
    }
  });
}
// パス: 渡す人の持ち札位置から、受け取る人の持ち札位置へ裏面の束が飛ぶ (自分⇔隣も含む全員分)
function passAnim(next) {
  const n = next.players.length;
  const count = Math.min(next.passCount || 3, 3);
  next.players.forEach((p, i) => {
    const srcP = next.players[(i - 1 + n) % n]; // p は右隣 (配列の前) から受け取る
    const src = srcP.id === next.youId ? handAreaRect() : slotRectOf(srcP.id);
    const dest = p.id === next.youId ? handAreaRect() : slotRectOf(p.id);
    if (!src || !dest) return;
    for (let k = 0; k < count; k++) {
      const g = backGhost(54, 76);
      const from = { left: src.left + src.width / 2 - 27, top: src.top + src.height / 2 - 38, width: 54, height: 76 };
      const to = { left: dest.left + dest.width / 2 - 27 + (k - 1) * 9, top: dest.top + dest.height / 2 - 38, width: 54, height: 76 };
      flyGhost(g, from, to, { duration: 460, delay: k * 110, endScale: p.id === next.youId ? .95 : .55, endOpacity: 0 });
    }
  });
}
// 出す: 自分は手札の実位置から、他人はその人のスロット付近から、場札スロットへ飛ばす。実カードは着地まで隠す
function playAnim(t, next, cap) {
  const slot = slotEl(t.playerId); if (!slot) return;
  const real = slot.querySelector('.card'); if (!real) return;
  const to = real.getBoundingClientRect();
  const from = t.playerId === next.youId
    ? (cap.handRects.get(t.card.id) || handAreaRect())
    : (cap.slotRects.get(t.playerId) || slot.getBoundingClientRect());
  if (!from) return;
  const g = cardEl(t.card);
  g.classList.add('ghost'); g.classList.remove('play-in');
  g.style.width = `${from.width}px`; g.style.height = `${from.height}px`;
  real.style.visibility = 'hidden';
  // 復帰タイマーは flyGhost より先に予約する。アニメーション側で例外があっても
  // 実カードが hidden のまま残らないよう、復帰はこのタイマーが独立に保証する。
  setTimeout(() => { real.style.visibility = ''; }, 380);
  flyGhost(g, from, to, { duration: 360 });
}
// 回収: 表示ラグ (サーバー側1250ms) の後、場札が勝者のネームプレートへ飛びながら縮小して消える (約400ms)
function collectAnim(prev, next, cap) {
  const wSlot = slotEl(next.lastTrick.winnerId); if (!wSlot) return;
  const plate = wSlot.querySelector('.plate');
  const to = (plate || wSlot).getBoundingClientRect();
  prev.trick.forEach((t, i) => {
    const from = cap.slotCardRects.get(t.playerId); if (!from) return;
    const g = cardEl(t.card);
    g.classList.add('ghost'); g.classList.remove('play-in');
    g.style.width = `${from.width}px`; g.style.height = `${from.height}px`;
    flyGhost(g, from, to, { duration: 400, delay: i * 35, endScale: .22, endOpacity: .2 });
  });
}
// ダイス: スート記号が短時間コロコロ切り替わってから確定スートで止まり、ポップする (約560ms、クライアント完結)
let diceTimer = null;
function diceAnim(next) {
  const chip = document.querySelector('#trickArea .diceChip'); if (!chip) return;
  const marks = ['♠', '♥', '♣', '♦'];
  const finalMark = { S: '♠', H: '♥', C: '♣', D: '♦' }[next.papayooSuit];
  const finalName = { S: 'スペード', H: 'ハート', C: 'クラブ', D: 'ダイヤ' }[next.papayooSuit];
  chip.classList.add('rolling');
  let i = 0;
  clearInterval(diceTimer);
  diceTimer = setInterval(() => {
    chip.textContent = `🎲 ${marks[i % 4]} …`;
    i++;
    if (i >= 8) {
      clearInterval(diceTimer);
      chip.classList.remove('rolling');
      chip.textContent = `🎲 パパヨー: ${finalMark} ${finalName}の7`;
      chip.classList.add('pop');
    }
  }, 70);
}
function connect(cb) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  ws.onopen = cb;
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.type === 'joined') { session = { code: m.code, token: m.token }; localStorage.setItem('papayo-online-room', JSON.stringify(session)); }
    if (m.type === 'roomDissolved') {
      // 部屋が解散された: 保存済みセッションを消してトップページに戻る (自動で古い部屋に戻らない)
      session = null;
      localStorage.removeItem('papayo-online-room');
      state = null; selected.clear(); prevHandIds = new Set(); prevTrickKey = ''; renderedLogSeq = 0; lastNoticeText = '';
      resetDissolveUi();
      render();
      toast(m.message || 'ホストが部屋を解散しました');
      return;
    }
    if (m.type === 'error') {
      // 解散済みなど、もう存在しない部屋への再接続はセッションを破棄してトップに留まる
      if (session && (m.message.includes('部屋が見つかりません') || m.message.includes('再接続できませんでした'))) {
        session = null; localStorage.removeItem('papayo-online-room');
      }
      toast(m.message);
    }
    if (m.type === 'state') { const prev = state; const cap = captureRects(); state = m; render(); runAnimations(prev, m, cap); }
  };
  ws.onclose = () => toast('接続が切れました。再読み込みすると再接続できます');
}
const send = obj => ws.send(JSON.stringify(obj));

$('createBtn').onclick = () => { const name = $('nameInput').value.trim(); if (!name) return toast('名前を入れてね'); connect(() => send({ type: 'create', name })); };
$('joinBtn').onclick = () => {
  const name = $('nameInput').value.trim(), code = $('codeInput').value.trim().toUpperCase();
  if (!name) return toast('名前を入れてね'); if (code.length !== 4) return toast('コードは4文字だよ');
  connect(() => send({ type: 'join', name, code }));
};
// 再接続: 保存済みセッションがあれば自動で入り直す
if (session) connect(() => send({ type: 'reconnect', code: session.code, token: session.token }));

$('addCpuBtn').onclick = () => send({ type: 'addCpu' });
$('startBtn').onclick = () => send({ type: 'start' });
// 部屋の解散 (ホスト専用・ロビーのみ): 誤操作防止に確認を1回挟む
function resetDissolveUi() {
  const c = $('dissolveConfirm'); if (c) c.classList.add('hidden');
  const b = $('dissolveBtn'); if (b) b.disabled = false;
}
$('dissolveBtn').onclick = () => { $('dissolveConfirm').classList.remove('hidden'); $('dissolveBtn').disabled = true; };
$('dissolveNo').onclick = resetDissolveUi;
$('dissolveYes').onclick = () => send({ type: 'dissolve' });
const pushSettings = () => { if (state && state.isHost) send({ type: 'settings', rounds: $('roundsSel').value, cpuLevel: $('cpuSel').value }); };
$('roundsSel').onchange = pushSettings; $('cpuSel').onchange = pushSettings;

// 縦長トランプ風カード: 角 (数字+スート) / 中央 (大きなスート、パヨーは大きな数字)
function cardEl(card, opts = {}) {
  const d = document.createElement('div');
  const isPapayoo = state && state.papayooSuit === card.suit && card.value === 7;
  d.className = `card ${card.suit}` + (opts.selected ? ' selected' : '') + (opts.disabled ? ' disabled' : '')
    + (opts.playable ? ' playable' : '')
    + (opts.onclick ? ' clickable' : '') + (isPapayoo ? ' papayoo' : '')
    + (opts.playIn ? ' play-in' : '') + (opts.enter ? ' card-enter' : '');
  if (opts.delay) d.style.animationDelay = `${opts.delay}ms`;
  const mark = SUIT_MARK[card.suit];
  const corner = pos => {
    const c = document.createElement('span'); c.className = `corner ${pos}`;
    const n = document.createElement('span'); n.className = 'num'; n.textContent = card.value;
    const p = document.createElement('span'); p.className = 'pip'; p.textContent = mark;
    c.append(n, p); return c;
  };
  const center = document.createElement('div'); center.className = 'center';
  const big = document.createElement('span'); big.className = 'big';
  big.textContent = card.suit === 'P' ? card.value : mark;
  const suitName = document.createElement('span'); suitName.className = 'suitName';
  suitName.textContent = card.suit === 'P' ? 'パヨー' : SUIT[card.suit].split(' ')[1];
  center.append(big, suitName);
  d.append(corner('tl'), center, corner('br'));
  d.title = `${card.value} ${SUIT[card.suit]}` + (isPapayoo ? ' (パパヨー 40点)' : '');
  if (opts.onclick) d.onclick = opts.onclick;
  return d;
}

function renderLog() {
  const box = $('gameLog');
  const log = (state && state.log) || [];
  if (!log.length) { box.innerHTML = '<div class="logEmpty">まだログはありません</div>'; renderedLogSeq = 0; return; }
  // ログがリセットされた (新しい対戦) 場合は描き直す
  if (renderedLogSeq > log.length) renderedLogSeq = 0;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.innerHTML = '';
  for (const e of log) {
    const div = document.createElement('div');
    div.className = 'logLine' + (e.seq > renderedLogSeq ? ' new' : '')
      + (/開始|終了|勝者|ダイス|ラウンド/.test(e.text) ? ' important' : '');
    div.textContent = e.text;
    box.appendChild(div);
  }
  renderedLogSeq = log.length;
  if (nearBottom || renderedLogSeq <= 3) box.scrollTop = box.scrollHeight;
}

// 試合の中断投票UI (全員同意): 提案ボタン / 投票パネル / 投票状況
function renderAbort() {
  const box = $('abortArea'); box.innerHTML = '';
  if (!state || (state.phase !== 'passing' && state.phase !== 'playing')) return;
  const nameOf = id => state.players.find(p => p.id === id)?.name || '';
  const v = state.abortVote;
  if (v) {
    const panel = document.createElement('div'); panel.className = 'abortPanel';
    const title = document.createElement('div'); title.className = 'abortTitle';
    title.textContent = `🗳 ${v.proposerName} さんが試合の中断を提案しています (接続中の人間全員の同意で中断・スコアは破棄されます)`;
    const stat = document.createElement('div'); stat.className = 'abortStatus';
    stat.textContent = `同意済み: ${v.agreedIds.map(nameOf).join('、') || 'なし'} / まだ: ${v.pendingIds.map(nameOf).join('、') || 'なし'} (CPU席は自動で同意扱い)`;
    panel.append(title, stat);
    if (v.pendingIds.includes(state.youId)) {
      const row = document.createElement('div');
      const ok = document.createElement('button'); ok.className = 'primary'; ok.textContent = '中断に同意する';
      ok.onclick = () => send({ type: 'voteAbort', agree: true });
      const ng = document.createElement('button'); ng.textContent = '拒否する (試合続行)';
      ng.onclick = () => send({ type: 'voteAbort', agree: false });
      row.append(ok, ng); panel.appendChild(row);
    } else if (v.voterIds.includes(state.youId)) {
      const w = document.createElement('div'); w.textContent = 'あなたは同意済みです。他の人の投票を待っています…'; panel.appendChild(w);
    }
    box.appendChild(panel);
    return;
  }
  const b = document.createElement('button'); b.id = 'abortBtn'; b.textContent = '試合の中断を提案する';
  if (state.abortCooldownSec > 0) { b.disabled = true; b.textContent = `試合の中断を提案する (否決直後のためあと ${state.abortCooldownSec} 秒は提案できません)`; }
  b.onclick = () => send({ type: 'proposeAbort' });
  box.appendChild(b);
}

function render() {
  const inRoom = !!state;
  $('home').classList.toggle('hidden', inRoom);
  $('lobby').classList.toggle('hidden', !(inRoom && state.phase === 'lobby'));
  $('game').classList.toggle('hidden', !(inRoom && state.phase !== 'lobby'));
  if (!inRoom) { $('roomInfo').textContent = ''; return; }
  $('roomInfo').textContent = `ルーム: ${state.code}`;
  if (state.phase === 'lobby') {
    prevHandIds = new Set(); prevTrickKey = ''; renderedLogSeq = 0;
    const ln = $('lobbyNotice');
    if (state.notice) { ln.textContent = state.notice; ln.classList.remove('hidden'); if (state.notice !== lastNoticeText) toast(state.notice); }
    else ln.classList.add('hidden');
    lastNoticeText = state.notice || '';
    $('lobbyCode').textContent = state.code;
    $('playerList').innerHTML = '';
    for (const p of state.players) {
      const li = document.createElement('li');
      const chip = document.createElement('span'); chip.className = 'colorChip'; chip.style.background = playerColor(p);
      li.appendChild(chip);
      li.appendChild(document.createTextNode(`${p.isHost ? '👑 ' : ''}${p.name}${p.isCpu ? ' (CPU)' : p.connected ? '' : ' (切断中)'}`));
      if (state.isHost && p.isCpu) { const b = document.createElement('button'); b.textContent = '削除'; b.onclick = () => send({ type: 'removeCpu', playerId: p.id }); li.appendChild(b); }
      $('playerList').appendChild(li);
    }
    $('hostControls').style.display = state.isHost ? '' : 'none';
    // 解散ボタンはホストにだけ出す (サーバー側でもホスト以外は解散できない)
    $('dissolveControls').classList.toggle('hidden', !state.isHost);
    if (!state.isHost) resetDissolveUi();
    $('roundsSel').value = state.settings.rounds; $('cpuSel').value = String(state.settings.cpuLevel);
    return;
  }
  const me = state.players.find(p => p.id === state.youId);
  const turn = state.players.find(p => p.id === state.currentTurnId);
  let status = `ラウンド ${state.round}/${state.totalRounds} — `;
  if (state.phase === 'passing') status += me && !hasPassed() ? `左隣へ ${state.passCount} 枚渡してね` : '他の人のパス待ち…';
  else if (state.phase === 'playing') {
    status += `パパヨーは ${SUIT[state.papayooSuit]}の7 (40点) / トリック ${Math.min(state.trickNumber || 1, state.tricksTotal || 0)}/${state.tricksTotal || 0} / `;
    if (state.trickResolving) {
      const w = state.players.find(p => p.id === state.trickWinnerId);
      status += w ? `${w.name} がこのトリックを取ったよ!` : 'トリック集計中…';
    } else status += turn ? (turn.id === state.youId ? 'あなたの番！' : `${turn.name} の番`) : '';
  }
  else if (state.phase === 'roundEnd') status += 'ラウンド終了！';
  else if (state.phase === 'gameEnd') status += 'ゲーム終了！';
  $('statusBar').textContent = status;
  // リードスート表示 (BGA風)
  const li = $('leadInfo');
  if (state.phase === 'playing' && state.leadSuit) li.textContent = `リード: ${SUIT[state.leadSuit]}`;
  else if (state.phase === 'playing') li.textContent = turn ? `リードは ${turn.name}` : '';
  else li.textContent = '';
  renderAbort();

  // スコア (右サイドに固定表示)
  const sb = $('scoreBar'); sb.innerHTML = '';
  for (const p of state.players) {
    const row = document.createElement('div');
    row.className = 'scoreRow' + (p.id === state.youId ? ' me' : '') + (turn && p.id === turn.id ? ' turn' : '');
    row.style.borderLeft = `5px solid ${playerColor(p)}`;
    const nm = document.createElement('span'); nm.className = 'pname';
    nm.textContent = `${p.isHost ? '👑' : ''}${p.name}${p.isCpu ? ' (CPU)' : p.connected ? '' : ' (切断中)'} ・ 手札${p.handCount}枚`;
    const sc = document.createElement('span'); sc.className = 'pscore';
    sc.textContent = `累計${p.totalScore} / R${p.roundScore}`;
    row.append(nm, sc); sb.appendChild(row);
  }
  renderLog();

  // 場札: 人数に応じた正多角形の「頂点」位置に各プレイヤー専用スロットを配置する。
  // ※頂点を結ぶ図形 (枠線・面) は一切描かない。スロットとネームプレートだけを置く。
  // 自分が常に手前 (下) に来るよう座席順を回転させ、時計回りの順番は実際の着席順と一致させる。
  const trickKey = state.trick.map(t => t.playerId + ':' + t.card.id).join('|');
  const trickChanged = trickKey !== prevTrickKey;
  const arena = $('trickArea'); arena.innerHTML = '';
  // 卓中央に山札 (配布アニメーションの発生元)。頂点配置の図形とは無関係に中央へ置く
  const deckEl = document.createElement('div'); deckEl.className = 'deckPile card back'; deckEl.textContent = '山札';
  arena.appendChild(deckEl);
  if (state.papayooSuit && state.phase === 'playing') {
    const chip = document.createElement('div'); chip.className = 'diceChip';
    chip.textContent = `🎲 パパヨー: ${SUIT[state.papayooSuit]}`;
    arena.appendChild(chip);
  }
  const n = state.players.length;
  const myIdx = Math.max(0, state.players.findIndex(p => p.id === state.youId));
  const playedBy = new Map(state.trick.map(t => [t.playerId, t.card]));
  // 正多角形の頂点: 中心から等距離 (px基準の等半径) に等角度で置くので、楕円に潰れない
  const aW = arena.clientWidth || 900, aH = arena.clientHeight || 560;
  const radius = Math.min(aW * 0.42, aH * 0.34);
  for (let k = 0; k < n; k++) {
    const p = state.players[(myIdx + k) % n];
    // 頂点位置: 自分 (k=0) が下 (90°)、以降は時計回りに等間隔 (3人=正三角形/4人=ひし形/5人=正五角形…)
    const ang = (90 + k * (360 / n)) * Math.PI / 180;
    const x = (aW / 2 + radius * Math.cos(ang)) / aW * 100;
    const y = (aH / 2 + radius * Math.sin(ang)) / aH * 100;
    const slot = document.createElement('div');
    slot.dataset.playerId = p.id;
    slot.className = 'slot' + (state.currentTurnId === p.id ? ' turn' : '') + (state.trickWinnerId === p.id ? ' winner' : '') + (p.id === state.youId ? ' me' : '');
    slot.style.left = `${x}%`; slot.style.top = `${y}%`;
    const plate = document.createElement('div'); plate.className = 'plate';
    plate.style.background = playerColor(p);
    plate.textContent = `${p.name}${p.id === state.youId ? ' (あなた)' : ''}`;
    const meta = document.createElement('div'); meta.className = 'slotMeta';
    meta.textContent = `手札${p.handCount}枚 ・ 累計${p.totalScore}点${p.connected || p.isCpu ? '' : ' ・ 切断中'}`;
    const card = playedBy.get(p.id);
    slot.appendChild(plate);
    if (card) {
      const idx = state.trick.findIndex(t => t.playerId === p.id);
      const ce = cardEl(card, { playIn: trickChanged && idx === state.trick.length - 1 });
      ce.dataset.playerId = p.id;
      slot.appendChild(ce);
      if (state.trickWinnerId === p.id) { const badge = document.createElement('div'); badge.className = 'winBadge'; badge.textContent = '👑 トリック獲得'; slot.appendChild(badge); }
    } else {
      const ph = document.createElement('div'); ph.className = 'slotEmpty';
      ph.textContent = state.currentTurnId === p.id ? '考え中…' : '―';
      slot.appendChild(ph);
    }
    slot.appendChild(meta);
    arena.appendChild(slot);
  }
  prevTrickKey = trickKey;
  // 直前のトリックを振り返る表示
  const ltp = $('lastTrickPanel');
  if (state.lastTrick && (state.phase === 'playing' || state.phase === 'roundEnd')) {
    const wname = state.players.find(p => p.id === state.lastTrick.winnerId)?.name || '';
    const cards = state.lastTrick.cards.map(t => `${state.players.find(p => p.id === t.playerId)?.name || ''}: ${t.card.value}${SUIT[t.card.suit].split(' ')[0]}`).join(' / ');
    ltp.textContent = `直前のトリック — ${wname} が獲得 (${cards})`;
    ltp.classList.remove('hidden');
  } else ltp.classList.add('hidden');

  // 手札: 新しく入ったカードだけ入場アニメーション
  const hand = $('hand'); hand.innerHTML = '';
  const legalIds = legalIdsSet();
  const newHandIds = new Set();
  state.yourHand.forEach((c, idx) => {
    let onclick = null, disabled = false;
    if (state.phase === 'passing') onclick = () => { selected.has(c.id) ? selected.delete(c.id) : selected.add(c.id); render(); };
    else if (state.phase === 'playing' && !state.trickResolving && state.currentTurnId === state.youId) { disabled = !legalIds.has(c.id); if (!disabled) onclick = () => { send({ type: 'play', cardId: c.id }); }; }
    else disabled = true;
    const isNew = !prevHandIds.has(c.id);
    if (isNew) newHandIds.add(c.id);
    const playable = state.phase === 'playing' && !state.trickResolving && state.currentTurnId === state.youId && !disabled;
    const he = cardEl(c, { selected: selected.has(c.id), disabled, playable, onclick, enter: isNew, delay: isNew ? Math.min(idx, 12) * 35 : 0 });
    he.dataset.cardId = c.id;
    hand.appendChild(he);
  });
  prevHandIds = new Set(state.yourHand.map(c => c.id));

  const act = $('actionArea'); act.innerHTML = '';
  if (state.phase === 'passing') {
    const b = document.createElement('button'); b.className = 'primary'; b.textContent = `この ${state.passCount} 枚を渡す (${selected.size}/${state.passCount})`;
    b.disabled = selected.size !== state.passCount || hasPassed();
    b.onclick = () => { send({ type: 'pass', cardIds: [...selected] }); selected.clear(); };
    act.appendChild(b);
  }
  const res = $('resultArea'); res.innerHTML = '';
  if (state.phase === 'roundEnd' || state.phase === 'gameEnd') {
    const sorted = state.players.slice().sort((a, b) => a.totalScore - b.totalScore);
    res.innerHTML = `<h3>${state.phase === 'gameEnd' ? '最終結果' : 'ラウンド結果'}</h3>` + sorted.map((p, i) => `${i + 1}位: ${p.name} — 累計 ${p.totalScore}点 (このラウンド ${p.roundScore}点)`).join('<br>');
    if (state.isHost && state.phase === 'roundEnd') { const b = document.createElement('button'); b.className = 'primary'; b.textContent = '次のラウンドへ'; b.onclick = () => send({ type: 'nextRound' }); res.appendChild(document.createElement('br')); res.appendChild(b); }
    if (state.isHost && state.phase === 'gameEnd') { const b = document.createElement('button'); b.className = 'primary'; b.textContent = 'ロビーに戻る'; b.onclick = () => send({ type: 'backToLobby' }); res.appendChild(document.createElement('br')); res.appendChild(b); }
  }
}
function hasPassed() { const me = state.players.find(p => p.id === state.youId); return me ? me.hasPassed : false; }
function legalIdsSet() {
  if (!state || state.phase !== 'playing' || !state.leadSuit) return new Set(state ? state.yourHand.map(c => c.id) : []);
  const f = state.yourHand.filter(c => c.suit === state.leadSuit);
  return new Set((f.length ? f : state.yourHand).map(c => c.id));
}
