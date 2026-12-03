'use strict';
const $ = id => document.getElementById(id);
const SUIT = { S: '♠ スペード', H: '♥ ハート', C: '♣ クラブ', D: '♦ ダイヤ', P: 'パヨー' };
let ws, state = null, selected = new Set();
let session = JSON.parse(localStorage.getItem('papayo-online-room') || 'null');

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

function cardEl(card, opts = {}) {
  const d = document.createElement('div');
  d.className = `card ${card.suit}` + (opts.selected ? ' selected' : '') + (opts.disabled ? ' disabled' : '') + (state && state.papayooSuit === card.suit && card.value === 7 ? ' papayoo' : '');
  d.innerHTML = `${card.value}<small>${SUIT[card.suit]}</small>`;
  if (opts.onclick) d.onclick = opts.onclick;
  return d;
}
function render() {
  const inRoom = !!state;
  $('home').classList.toggle('hidden', inRoom);
  $('lobby').classList.toggle('hidden', !(inRoom && state.phase === 'lobby'));
  $('game').classList.toggle('hidden', !(inRoom && state.phase !== 'lobby'));
  if (!inRoom) return;
  $('roomInfo').textContent = `ルーム: ${state.code}`;
  if (state.phase === 'lobby') {
    $('lobbyCode').textContent = state.code;
    $('playerList').innerHTML = '';
    for (const p of state.players) {
      const li = document.createElement('li');
      li.textContent = `${p.isHost ? '👑 ' : ''}${p.name}${p.isCpu ? ' (CPU)' : p.connected ? '' : ' (切断中)'}`;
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
  if (state.phase === 'passing') status += me && state.players.find(p => p.id === state.youId) && !hasPassed() ? `左隣へ ${state.passCount} 枚渡してね` : '他の人のパス待ち…';
  else if (state.phase === 'playing') status += `パパヨーは ${SUIT[state.papayooSuit]}の7 (40点) / ${turn ? (turn.id === state.youId ? 'あなたの番！' : `${turn.name} の番`) : ''}`;
  else if (state.phase === 'roundEnd') status += 'ラウンド終了！';
  else if (state.phase === 'gameEnd') status += 'ゲーム終了！';
  $('statusBar').textContent = status;
  $('scoreBar').innerHTML = state.players.map(p => `${p.name}: 累計 ${p.totalScore}点 / このラウンド ${p.roundScore}点 / 手札 ${p.handCount}枚`).join('<br>');
  $('trickArea').innerHTML = '';
  for (const t of state.trick) {
    const w = document.createElement('div'); w.className = 'trickCard';
    const who = state.players.find(p => p.id === t.playerId);
    w.appendChild(cardEl(t.card)); const s = document.createElement('div'); s.textContent = who ? who.name : ''; w.appendChild(s);
    $('trickArea').appendChild(w);
  }
  if (state.lastTrick && state.phase === 'playing' && !state.trick.length) {
    const w = document.createElement('div'); w.textContent = `前のトリックは ${state.players.find(p => p.id === state.lastTrick.winnerId)?.name || ''} が取ったよ`;
    $('trickArea').appendChild(w);
  }
  const hand = $('hand'); hand.innerHTML = '';
  const legalIds = legalIdsSet();
  for (const c of state.yourHand) {
    let onclick = null, disabled = false;
    if (state.phase === 'passing') onclick = () => { selected.has(c.id) ? selected.delete(c.id) : selected.add(c.id); render(); };
    else if (state.phase === 'playing' && state.currentTurnId === state.youId) { disabled = !legalIds.has(c.id); if (!disabled) onclick = () => { send({ type: 'play', cardId: c.id }); }; }
    else disabled = true;
    hand.appendChild(cardEl(c, { selected: selected.has(c.id), disabled, onclick }));
  }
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
