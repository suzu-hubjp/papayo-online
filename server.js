'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const G = require('./lib/game');

const PORT = process.env.PORT || 3000;
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.json({ ok: true, rooms: rooms.size }));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  let code;
  do { code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join(''); } while (rooms.has(code));
  return code;
}
const uid = () => crypto.randomBytes(8).toString('hex');
const token = () => crypto.randomBytes(16).toString('hex');

function makePlayer(name, isCpu) {
  return { id: uid(), name, isCpu: !!isCpu, token: isCpu ? null : token(), ws: null, connected: !!isCpu,
    hand: [], taken: [], totalScore: 0, roundScore: 0, passIds: null, isHost: false };
}

const ABORT_COOLDOWN_MS = 30 * 1000; // 否決後の再提案クールダウン
const SUIT_LABEL = { S: '♠', H: '♥', C: '♣', D: '♦', P: 'パヨー' };
const SUIT_NAME = { S: 'スペード', H: 'ハート', C: 'クラブ', D: 'ダイヤ', P: 'パヨー' };
const cardLabel = c => c.suit === 'P' ? `パヨー${c.value}` : `${SUIT_LABEL[c.suit]}${c.value}`;
function addLog(room, text) {
  if (!room.log) room.log = [];
  room.log.push({ seq: room.log.length + 1, text });
  if (room.log.length > 300) room.log = room.log.slice(-300);
}

function publicState(room, viewer) {
  return {
    type: 'state', code: room.code, phase: room.phase,
    isHost: viewer ? !!viewer.isHost : false,
    youId: viewer ? viewer.id : null,
    settings: room.settings,
    round: room.round, totalRounds: room.totalRounds,
    papayooSuit: room.papayooSuit,
    passCount: room.passCount,
    currentTurnId: room.phase === 'playing' && room.turnIdx != null && !room.trickResolving ? room.players[room.turnIdx].id : null,
    trickResolving: !!room.trickResolving,
    trickWinnerId: room.trickWinnerId || null,
    leadSuit: room.trick.length ? room.trick[0].card.suit : null,
    trick: room.trick.map(t => ({ playerId: t.playerId, card: t.card })),
    lastTrick: room.lastTrick,
    log: room.log || [],
    playedCount: room.playedCards ? room.playedCards.length : 0,
    trickNumber: room.trickNumber || 1,
    tricksTotal: room.tricksTotal || 0,
    notice: room.notice || null,
    abortVote: room.abortVote ? {
      proposerId: room.abortVote.proposerId,
      proposerName: (room.players.find(p => p.id === room.abortVote.proposerId) || {}).name || '',
      voterIds: room.abortVote.voterIds.slice(),
      agreedIds: room.abortVote.voterIds.filter(id => room.abortVote.votes[id] === true),
      pendingIds: room.abortVote.voterIds.filter(id => room.abortVote.votes[id] === undefined),
    } : null,
    abortCooldownSec: room.abortCooldownUntil ? Math.max(0, Math.ceil((room.abortCooldownUntil - Date.now()) / 1000)) : 0,
    players: room.players.map((p, idx) => ({
      id: p.id, name: p.name, isCpu: p.isCpu, isHost: p.isHost, connected: p.connected, colorIdx: idx,
      handCount: p.hand.length, totalScore: p.totalScore, roundScore: p.roundScore,
      hasPassed: p.passIds != null, takenCount: p.taken.length,
    })),
    // 手札は本人の分だけ
    yourHand: viewer ? G.sortHand(viewer.hand) : [],
    winnerIds: room.winnerIds || null,
  };
}
function send(p, obj) { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(obj)); }
function broadcast(room) { if (room.dissolved) return; for (const p of room.players) if (!p.isCpu) send(p, publicState(room, p)); }

// ---------- 部屋の解散 (ホスト専用・ロビーのみ) ----------
// 解散したらルームを完全に削除する。同じコード/再接続トークンでは二度と入れない。
// 在室者全員に roomDissolved を通知し、クライアント側はセッションを消してトップへ戻る。
function dissolveRoom(room) {
  room.dissolved = true; // 以後の broadcast / 状態送信を止める
  for (const p of room.players) {
    if (!p.isCpu) send(p, { type: 'roomDissolved', message: 'ホストが部屋を解散しました。トップページに戻ります。' });
  }
  rooms.delete(room.code);
}

function resolveTotalRounds(room) {
  const s = room.settings.rounds;
  return s === 'players' ? room.players.length : parseInt(s, 10) || 1;
}

function startRound(room) {
  const n = room.players.length;
  room.passCount = G.PASS_COUNT[n];
  const deck = G.shuffle(G.buildDeck(n));
  room.players.forEach((p, i) => {
    p.hand = deck.slice(i * (deck.length / n), (i + 1) * (deck.length / n));
    p.taken = []; p.roundScore = 0; p.passIds = null;
  });
  room.trick = []; room.lastTrick = null; room.papayooSuit = null; room.playedCards = [];
  room.trickResolving = false; room.trickWinnerId = null;
  room.trickNumber = 1; room.tricksTotal = deck.length / n;
  room.abortVote = null;
  room.phase = 'passing';
  addLog(room, `―― ラウンド ${room.round}/${room.totalRounds} 開始 ―― 全員に ${deck.length / n} 枚配布`);
  // CPUは即パス選択
  for (const p of room.players) if (p.isCpu) { p.passIds = G.cpuChoosePass(p.hand, room.passCount, room.settings.cpuLevel); addLog(room, `${p.name} がパスを選んだ (${room.passCount}枚)`); }
  broadcast(room);
  maybeExchangePass(room);
}
function maybeExchangePass(room) {
  if (room.phase !== 'passing') return;
  if (!room.players.every(p => p.passIds != null)) return;
  const n = room.players.length;
  const giving = room.players.map(p => p.hand.filter(c => p.passIds.includes(c.id)));
  room.players.forEach((p, i) => {
    const kept = p.hand.filter(c => !p.passIds.includes(c.id));
    const received = giving[(i - 1 + n) % n]; // 右隣から受け取る (= 左隣へ渡すの裏)
    p.hand = kept.concat(received); p.passIds = null;
  });
  addLog(room, `全員のパスが揃ったので交換したよ (左隣へ ${room.passCount} 枚)`);
  // ダイスでパパヨー決定
  room.papayooSuit = G.SUITS[Math.floor(Math.random() * 4)];
  addLog(room, `🎲 ダイス結果: パパヨーは ${SUIT_NAME[room.papayooSuit]} (${SUIT_LABEL[room.papayooSuit]}) の7 (40点)`);
  room.phase = 'playing';
  room.turnIdx = (room.round - 1) % room.players.length; // ラウンドごとにスタートが左へ回る
  room.leaderIdx = room.turnIdx;
  broadcast(room);
  scheduleCpu(room);
}
function legalFor(p, room) {
  const lead = room.trick.length ? room.trick[0].card.suit : null;
  return G.legalCards(p.hand, lead);
}
function trickWinnerOf(room) {
  const leadSuit = room.trick[0].card.suit;
  let win = room.trick[0];
  for (const t of room.trick) if (t.card.suit === leadSuit && t.card.value > win.card.value) win = t;
  return win;
}
function playCard(room, player, cardId) {
  if (room.phase !== 'playing') throw new Error('今はカードを出せません');
  if (room.trickResolving) throw new Error('トリックの結果を表示中です');
  if (room.players[room.turnIdx] !== player) throw new Error('あなたの番ではありません');
  const card = player.hand.find(c => c.id === cardId);
  if (!card) throw new Error('そのカードは手札にありません');
  if (!legalFor(player, room).some(c => c.id === cardId)) throw new Error('リードと同じスートを出してください');
  player.hand = player.hand.filter(c => c.id !== cardId);
  room.trick.push({ playerId: player.id, card });
  room.playedCards.push(card);
  addLog(room, `${player.name} が ${cardLabel(card)} を出した`);
  if (room.trick.length === room.players.length) {
    // 勝者を先に確定して表示し、場札を約1.25秒残してから回収する
    room.trickResolving = true;
    room.trickWinnerId = trickWinnerOf(room).playerId;
    broadcast(room);
    setTimeout(() => resolveTrick(room), room.fast ? 10 : 1250);
    return;
  }
  room.turnIdx = (room.turnIdx + 1) % room.players.length;
  broadcast(room);
  scheduleCpu(room);
}
function resolveTrick(room) {
  if (room.phase !== 'playing' || !room.trick.length) return;
  const win = trickWinnerOf(room);
  const winner = room.players.find(p => p.id === win.playerId);
  const trickPoints = room.trick.reduce((s, t) => s + G.cardPoints(t.card, room.papayooSuit), 0);
  winner.taken.push(...room.trick.map(t => t.card));
  winner.roundScore = winner.taken.reduce((s, c) => s + G.cardPoints(c, room.papayooSuit), 0);
  addLog(room, `${winner.name} がトリックを取った (${trickPoints ? `失点 ${trickPoints} 点を引き取り` : '失点なし'})`);
  room.lastTrick = { winnerId: winner.id, cards: room.trick.map(t => ({ playerId: t.playerId, card: t.card })) };
  room.trick = [];
  room.trickResolving = false; room.trickWinnerId = null;
  room.trickNumber = (room.trickNumber || 1) + 1;
  if (room.players.every(p => p.hand.length === 0)) return endRound(room);
  room.turnIdx = room.players.indexOf(winner); room.leaderIdx = room.turnIdx;
  broadcast(room);
  scheduleCpu(room);
}
function endRound(room) {
  room.phase = room.round >= room.totalRounds ? 'gameEnd' : 'roundEnd';
  for (const p of room.players) p.totalScore += p.roundScore;
  addLog(room, `ラウンド ${room.round} 終了: ` + room.players.map(p => `${p.name} ${p.roundScore}点 (累計 ${p.totalScore}点)`).join(' / '));
  if (room.phase === 'gameEnd') {
    const min = Math.min(...room.players.map(p => p.totalScore));
    room.winnerIds = room.players.filter(p => p.totalScore === min).map(p => p.id);
    addLog(room, `🏆 ゲーム終了! 勝者は ${room.players.filter(p => room.winnerIds.includes(p.id)).map(p => p.name).join('・')} (失点 ${min} 点)`);
  }
  broadcast(room);
}
let cpuTimer = null;
function scheduleCpu(room) {
  if (room.phase !== 'playing') return;
  const cur = room.players[room.turnIdx];
  if (!cur || !cur.isCpu) return;
  clearTimeout(cpuTimer);
  cpuTimer = setTimeout(() => {
    try {
      const card = G.cpuChooseCard(cur, room, room.settings.cpuLevel);
      playCard(room, cur, card.id);
    } catch (e) { /* 状態が変わっていたら無視 */ }
  }, room.fast ? 5 : 550);
}

// ---------- 試合の中断投票 (全員同意) ----------
// 投票対象は「提案時点で接続中の人間プレイヤー」のみ。CPU席は自動で同意扱い (投票対象外)。
// 切断した人間プレイヤーは投票から除外される。提案者本人が切断したら提案自体を取り下げる。
function abortToLobby(room, message) {
  room.phase = 'lobby';
  room.trick = []; room.lastTrick = null; room.papayooSuit = null; room.playedCards = [];
  room.trickResolving = false; room.trickWinnerId = null; room.abortVote = null; room.turnIdx = null;
  room.winnerIds = null; room.round = 1;
  room.players.forEach(p => { p.totalScore = 0; p.roundScore = 0; p.hand = []; p.taken = []; p.passIds = null; });
  room.notice = message;
  room.log = [];
  addLog(room, message);
  broadcast(room);
}
function evaluateAbortVote(room) {
  const v = room.abortVote;
  if (!v) return;
  // 残っている投票対象全員が同意したら中断成立
  if (v.voterIds.length && v.voterIds.every(id => v.votes[id] === true)) {
    addLog(room, '全員の同意が揃ったので試合を中断します');
    abortToLobby(room, '🛑 試合は全員の同意で中断されました。スコアは破棄され、ロビーに戻りました。');
  }
}
function proposeAbort(room, player) {
  if (room.phase !== 'passing' && room.phase !== 'playing') throw new Error('今は中断を提案できません');
  if (player.isCpu) throw new Error('CPUは提案できません');
  if (room.abortVote) throw new Error('すでに中断の投票中です');
  const remain = room.abortCooldownUntil ? Math.ceil((room.abortCooldownUntil - Date.now()) / 1000) : 0;
  if (remain > 0) throw new Error(`否決直後のため、あと ${remain} 秒は再提案できません`);
  const voters = room.players.filter(p => !p.isCpu && p.connected);
  room.abortVote = { proposerId: player.id, voterIds: voters.map(p => p.id), votes: { [player.id]: true } };
  room.notice = null;
  addLog(room, `🗳 ${player.name} が試合の中断を提案した (接続中の人間全員の同意が必要)`);
  broadcast(room);
  evaluateAbortVote(room); // 接続中の人間が提案者だけなら即成立
}
function voteAbort(room, player, agree) {
  const v = room.abortVote;
  if (!v) throw new Error('今は投票していません');
  if (!v.voterIds.includes(player.id)) throw new Error('あなたは投票対象ではありません');
  if (v.votes[player.id] !== undefined) throw new Error('すでに投票済みです');
  if (!agree) {
    room.abortVote = null;
    const cdMs = room.fast ? 500 : ABORT_COOLDOWN_MS;
    room.abortCooldownUntil = Date.now() + cdMs;
    addLog(room, `🗳 ${player.name} が拒否したので中断提案は否決されました。試合を続行します (${Math.round(cdMs / 1000)}秒間は再提案できません)`);
    broadcast(room);
    return;
  }
  v.votes[player.id] = true;
  addLog(room, `🗳 ${player.name} が中断に同意した`);
  broadcast(room);
  evaluateAbortVote(room);
}
function onPlayerDisconnected(room, player) {
  const v = room.abortVote;
  if (!v) return;
  if (v.proposerId === player.id) {
    room.abortVote = null;
    addLog(room, '🗳 中断の提案者が切断したので、提案は取り下げられました');
    broadcast(room);
    return;
  }
  if (v.voterIds.includes(player.id)) {
    v.voterIds = v.voterIds.filter(id => id !== player.id); // 切断者は投票から除外
    delete v.votes[player.id];
    addLog(room, `🗳 ${player.name} が切断したので投票対象から外れました`);
    broadcast(room);
    evaluateAbortVote(room);
  }
}

function getRoom(code) { const r = rooms.get((code || '').toUpperCase()); if (!r) throw new Error('部屋が見つかりません'); return r; }

wss.on('connection', (ws) => {
  let me = null, myRoom = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    try {
      // 解散済みルームにぶら下がったままの接続は、在室扱いを解除してから処理する
      if (myRoom && myRoom.dissolved && !['create', 'join', 'reconnect'].includes(m.type)) {
        me = null; myRoom = null;
        throw new Error('部屋は解散されました');
      }
      switch (m.type) {
        case 'create': {
          const room = { code: newCode(), players: [], phase: 'lobby', settings: { rounds: 'players', cpuLevel: 3 },
            round: 1, totalRounds: 1, trick: [], lastTrick: null, papayooSuit: null, passCount: 0, turnIdx: null, playedCards: [], winnerIds: null, fast: !!m.fast,
            log: [], trickResolving: false, trickWinnerId: null };
          me = makePlayer(String(m.name || 'プレイヤー').slice(0, 16), false); me.isHost = true; me.ws = ws; me.connected = true;
          room.players.push(me); rooms.set(room.code, room); myRoom = room; room.fast = !!m.fast;
          send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id });
          broadcast(room); break;
        }
        case 'join': {
          const room = getRoom(m.code);
          if (room.phase !== 'lobby') throw new Error('ゲームが始まっています');
          if (room.players.length >= 8) throw new Error('満席です');
          me = makePlayer(String(m.name || 'プレイヤー').slice(0, 16), false); me.ws = ws; me.connected = true;
          room.players.push(me); myRoom = room;
          send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id });
          broadcast(room); break;
        }
        case 'reconnect': {
          const room = getRoom(m.code);
          const p = room.players.find(x => x.token && x.token === m.token);
          if (!p) throw new Error('再接続できませんでした');
          me = p; myRoom = room; p.ws = ws; p.connected = true;
          send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id });
          broadcast(room); break;
        }
        case 'addCpu': {
          if (!me || !myRoom || !me.isHost || myRoom.phase !== 'lobby') throw new Error('ホストだけがロビーで追加できます');
          if (myRoom.players.length >= 8) throw new Error('満席です');
          const cpu = makePlayer(`CPU${myRoom.players.filter(p => p.isCpu).length + 1}`, true);
          myRoom.players.push(cpu); broadcast(myRoom); break;
        }
        case 'removeCpu': {
          if (!me || !myRoom || !me.isHost || myRoom.phase !== 'lobby') throw new Error('ホストだけがロビーで削除できます');
          myRoom.players = myRoom.players.filter(p => p.id !== m.playerId || !p.isCpu);
          broadcast(myRoom); break;
        }
        case 'settings': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが設定できます');
          if (['1', '3', '5', '10', 'players'].includes(String(m.rounds))) myRoom.settings.rounds = String(m.rounds);
          const lv = parseInt(m.cpuLevel, 10); if (lv >= 1 && lv <= 5) myRoom.settings.cpuLevel = lv;
          broadcast(myRoom); break;
        }
        case 'start': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが開始できます');
          if (myRoom.players.length < 3) throw new Error('3人以上必要です (CPUを追加してください)');
          myRoom.totalRounds = resolveTotalRounds(myRoom); myRoom.round = 1;
          myRoom.players.forEach(p => { p.totalScore = 0; });
          myRoom.log = []; myRoom.abortVote = null; myRoom.abortCooldownUntil = 0; myRoom.notice = null;
          addLog(myRoom, `ゲーム開始! ${myRoom.players.length}人 / ${myRoom.totalRounds}ラウンド / CPU Lv${myRoom.settings.cpuLevel}`);
          startRound(myRoom); break;
        }
        case 'pass': {
          if (!me || !myRoom || myRoom.phase !== 'passing') throw new Error('今はパスできません');
          const ids = Array.isArray(m.cardIds) ? m.cardIds : [];
          if (ids.length !== myRoom.passCount) throw new Error(`${myRoom.passCount}枚選んでください`);
          if (!ids.every(id => me.hand.some(c => c.id === id))) throw new Error('手札にないカードが含まれています');
          me.passIds = ids; addLog(myRoom, `${me.name} がパスを選んだ (${ids.length}枚)`);
          broadcast(myRoom); maybeExchangePass(myRoom); break;
        }
        case 'play': {
          if (!me || !myRoom) throw new Error('部屋に入っていません');
          playCard(myRoom, me, m.cardId); break;
        }
        case 'proposeAbort': {
          if (!me || !myRoom) throw new Error('部屋に入っていません');
          proposeAbort(myRoom, me); break;
        }
        case 'voteAbort': {
          if (!me || !myRoom) throw new Error('部屋に入っていません');
          voteAbort(myRoom, me, !!m.agree); break;
        }
        case 'nextRound': {
          if (!me || !myRoom || !me.isHost || myRoom.phase !== 'roundEnd') throw new Error('次のラウンドへ進めません');
          myRoom.round++; startRound(myRoom); break;
        }
        case 'dissolve': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが部屋を解散できます');
          if (myRoom.phase !== 'lobby') throw new Error('解散できるのはロビーだけです (ゲーム中は中断投票を使ってください)');
          dissolveRoom(myRoom);
          me = null; myRoom = null; // ホスト自身の接続も在室扱いを解除 (通知は全員に送信済み)
          break;
        }
        case 'backToLobby': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが戻せます');
          myRoom.phase = 'lobby'; myRoom.trick = []; myRoom.winnerIds = null; myRoom.log = []; myRoom.trickResolving = false; myRoom.trickWinnerId = null; myRoom.abortVote = null;
          myRoom.players.forEach(p => { p.totalScore = 0; p.roundScore = 0; p.hand = []; p.taken = []; });
          broadcast(myRoom); break;
        }
      }
    } catch (e) { ws.send(JSON.stringify({ type: 'error', message: e.message })); }
  });
  ws.on('close', () => { if (me) { me.connected = false; me.ws = null; if (myRoom && !myRoom.dissolved) { onPlayerDisconnected(myRoom, me); broadcast(myRoom); } } });
});

server.listen(PORT, () => console.log(`Papayo online server listening on ${PORT}`));
