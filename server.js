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

function publicState(room, viewer) {
  return {
    type: 'state', code: room.code, phase: room.phase,
    isHost: viewer ? !!viewer.isHost : false,
    youId: viewer ? viewer.id : null,
    settings: room.settings,
    round: room.round, totalRounds: room.totalRounds,
    papayooSuit: room.papayooSuit,
    passCount: room.passCount,
    currentTurnId: room.phase === 'playing' && room.turnIdx != null ? room.players[room.turnIdx].id : null,
    leadSuit: room.trick.length ? room.trick[0].card.suit : null,
    trick: room.trick.map(t => ({ playerId: t.playerId, card: t.card })),
    lastTrick: room.lastTrick,
    playedCount: room.playedCards ? room.playedCards.length : 0,
    players: room.players.map(p => ({
      id: p.id, name: p.name, isCpu: p.isCpu, isHost: p.isHost, connected: p.connected,
      handCount: p.hand.length, totalScore: p.totalScore, roundScore: p.roundScore,
      hasPassed: p.passIds != null, takenCount: p.taken.length,
    })),
    // 手札は本人の分だけ
    yourHand: viewer ? G.sortHand(viewer.hand) : [],
    winnerIds: room.winnerIds || null,
  };
}
function send(p, obj) { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(obj)); }
function broadcast(room) { for (const p of room.players) if (!p.isCpu) send(p, publicState(room, p)); }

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
  room.phase = 'passing';
  // CPUは即パス選択
  for (const p of room.players) if (p.isCpu) p.passIds = G.cpuChoosePass(p.hand, room.passCount, room.settings.cpuLevel);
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
  // ダイスでパパヨー決定
  room.papayooSuit = G.SUITS[Math.floor(Math.random() * 4)];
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
function playCard(room, player, cardId) {
  if (room.phase !== 'playing') throw new Error('今はカードを出せません');
  if (room.players[room.turnIdx] !== player) throw new Error('あなたの番ではありません');
  const card = player.hand.find(c => c.id === cardId);
  if (!card) throw new Error('そのカードは手札にありません');
  if (!legalFor(player, room).some(c => c.id === cardId)) throw new Error('リードと同じスートを出してください');
  player.hand = player.hand.filter(c => c.id !== cardId);
  room.trick.push({ playerId: player.id, card });
  room.playedCards.push(card);
  if (room.trick.length === room.players.length) {
    broadcast(room);
    setTimeout(() => resolveTrick(room), room.fast ? 10 : 900);
    return;
  }
  room.turnIdx = (room.turnIdx + 1) % room.players.length;
  broadcast(room);
  scheduleCpu(room);
}
function resolveTrick(room) {
  if (room.phase !== 'playing') return;
  const leadSuit = room.trick[0].card.suit;
  let win = room.trick[0];
  for (const t of room.trick) if (t.card.suit === leadSuit && t.card.value > win.card.value) win = t;
  const winner = room.players.find(p => p.id === win.playerId);
  winner.taken.push(...room.trick.map(t => t.card));
  winner.roundScore = winner.taken.reduce((s, c) => s + G.cardPoints(c, room.papayooSuit), 0);
  room.lastTrick = { winnerId: winner.id, cards: room.trick.map(t => ({ playerId: t.playerId, card: t.card })) };
  room.trick = [];
  if (room.players.every(p => p.hand.length === 0)) return endRound(room);
  room.turnIdx = room.players.indexOf(winner); room.leaderIdx = room.turnIdx;
  broadcast(room);
  scheduleCpu(room);
}
function endRound(room) {
  room.phase = room.round >= room.totalRounds ? 'gameEnd' : 'roundEnd';
  for (const p of room.players) p.totalScore += p.roundScore;
  if (room.phase === 'gameEnd') {
    const min = Math.min(...room.players.map(p => p.totalScore));
    room.winnerIds = room.players.filter(p => p.totalScore === min).map(p => p.id);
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

function getRoom(code) { const r = rooms.get((code || '').toUpperCase()); if (!r) throw new Error('部屋が見つかりません'); return r; }

wss.on('connection', (ws) => {
  let me = null, myRoom = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    try {
      switch (m.type) {
        case 'create': {
          const room = { code: newCode(), players: [], phase: 'lobby', settings: { rounds: 'players', cpuLevel: 3 },
            round: 1, totalRounds: 1, trick: [], lastTrick: null, papayooSuit: null, passCount: 0, turnIdx: null, playedCards: [], winnerIds: null, fast: !!m.fast };
          me = makePlayer(String(m.name || 'プレイヤー').slice(0, 16), false); me.isHost = true; me.ws = ws; me.connected = true;
          room.players.push(me); rooms.set(room.code, room); myRoom = room;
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
          startRound(myRoom); break;
        }
        case 'pass': {
          if (!me || !myRoom || myRoom.phase !== 'passing') throw new Error('今はパスできません');
          const ids = Array.isArray(m.cardIds) ? m.cardIds : [];
          if (ids.length !== myRoom.passCount) throw new Error(`${myRoom.passCount}枚選んでください`);
          if (!ids.every(id => me.hand.some(c => c.id === id))) throw new Error('手札にないカードが含まれています');
          me.passIds = ids; broadcast(myRoom); maybeExchangePass(myRoom); break;
        }
        case 'play': {
          if (!me || !myRoom) throw new Error('部屋に入っていません');
          playCard(myRoom, me, m.cardId); break;
        }
        case 'nextRound': {
          if (!me || !myRoom || !me.isHost || myRoom.phase !== 'roundEnd') throw new Error('次のラウンドへ進めません');
          myRoom.round++; startRound(myRoom); break;
        }
        case 'backToLobby': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが戻せます');
          myRoom.phase = 'lobby'; myRoom.trick = []; myRoom.winnerIds = null;
          myRoom.players.forEach(p => { p.totalScore = 0; p.roundScore = 0; p.hand = []; p.taken = []; });
          broadcast(myRoom); break;
        }
      }
    } catch (e) { ws.send(JSON.stringify({ type: 'error', message: e.message })); }
  });
  ws.on('close', () => { if (me) { me.connected = false; me.ws = null; if (myRoom) broadcast(myRoom); } });
});

server.listen(PORT, () => console.log(`Papayo online server listening on ${PORT}`));
