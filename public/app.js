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
function connect(cb) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  ws.onopen = cb;
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.type === 'joined') { session = { code: m.code, token: m.token }; localStorage.setItem('papayo-online-room', JSON.stringify(session)); }
    if (m.type === 'error') toast(m.message);
    if (m.type === 'state') { state = m; render(); }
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
  if (!inRoom) return;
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
      slot.appendChild(cardEl(card, { playIn: trickChanged && idx === state.trick.length - 1 }));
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
    hand.appendChild(cardEl(c, { selected: selected.has(c.id), disabled, playable, onclick, enter: isNew, delay: isNew ? Math.min(idx, 12) * 35 : 0 }));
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
