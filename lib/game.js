'use strict';
// パパヨー ゲームロジック (サーバー権威)
// スート: S,H,C,D は 1-10 / P (パヨー) は 1-20
const SUITS = ['S', 'H', 'C', 'D'];
const PASS_COUNT = { 3: 5, 4: 5, 5: 4, 6: 3, 7: 3, 8: 3 };

function buildDeck(playerCount) {
  const deck = [];
  for (const s of SUITS) for (let v = 1; v <= 10; v++) {
    if (playerCount >= 7 && v === 1) continue; // 7-8人: 通常スートの1を除外 (56枚)
    deck.push({ id: `${s}${v}`, suit: s, value: v });
  }
  for (let v = 1; v <= 20; v++) deck.push({ id: `P${v}`, suit: 'P', value: v });
  return deck;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function cardPoints(card, papayooSuit) {
  if (card.suit === 'P') return card.value;
  if (card.suit === papayooSuit && card.value === 7) return 40;
  return 0;
}
function sortHand(hand) {
  const order = { S: 0, H: 1, C: 2, D: 3, P: 4 };
  return hand.slice().sort((a, b) => order[a.suit] - order[b.suit] || a.value - b.value);
}

// ---------- CPU: パス選択 ----------
function passScore(card, hand, level) {
  // 大きいほど渡したい
  let s = 0;
  if (card.suit === 'P') s = card.value * (level >= 4 ? 3 : 2);          // 高いパヨーは危険
  else if (card.value === 7) s = level >= 4 ? 55 : 35;                    // どれがパパヨーになるか分からない7は危険
  else s = card.value * 1.5;
  if (level >= 4 && card.suit !== 'P') {
    const suitCount = hand.filter(c => c.suit === card.suit).length;
    if (suitCount <= 2) s += 20; // 短いスートは枯らしたい
    if (suitCount <= 1) s += 20;
  }
  return s;
}
function cpuChoosePass(hand, n, level) {
  if (level === 1) return shuffle(hand.slice()).slice(0, n).map(c => c.id);
  if (level === 2) return hand.slice().sort((a, b) => b.value - a.value).slice(0, n).map(c => c.id);
  // Lv3-5: passScore順 (Lv3はスート枯らしなし)
  const eff = level === 3 ? hand.map(c => ({ c, s: passScore(c, hand, 3) })) :
    hand.map(c => ({ c, s: passScore(c, hand, level) }));
  if (level === 5) {
    // 一番短い通常スートを丸ごと渡すことを優先
    const counts = SUITS.map(s => ({ s, n: hand.filter(c => c.suit === s).length })).filter(x => x.n > 0).sort((a, b) => a.n - b.n);
    if (counts.length && counts[0].n <= n) for (const e of eff) if (e.c.suit === counts[0].s) e.s += 100;
  }
  return eff.sort((a, b) => b.s - a.s).slice(0, n).map(e => e.c.id);
}

// ---------- CPU: カードプレイ ----------
function legalCards(hand, leadSuit) {
  if (!leadSuit) return hand.slice();
  const f = hand.filter(c => c.suit === leadSuit);
  return f.length ? f : hand.slice();
}
function cpuChooseCard(player, room, level) {
  const hand = player.hand;
  const trick = room.trick; // [{playerId, card}]
  const leadSuit = trick.length ? trick[0].card.suit : null;
  const legal = legalCards(hand, leadSuit);
  const byVal = (a, b) => a.value - b.value;
  if (level === 1) return legal[Math.floor(Math.random() * legal.length)];
  if (level === 2) return legal.slice().sort(byVal)[0];
  const pap = room.papayooSuit;
  const trickPoints = trick.reduce((s, t) => s + cardPoints(t.card, pap), 0);
  const isLast = trick.length === room.players.length - 1;

  const discardWorst = (pool) => pool.slice().sort((a, b) => cardPoints(b, pap) - cardPoints(a, pap) || b.value - a.value)[0];

  if (!leadSuit) {
    // リード: 低いカードから。Lv5は場に出たカードを見て、高いカードが落ちたスートを避ける
    const nonP = legal.filter(c => c.suit !== 'P');
    const pool = (nonP.length ? nonP : legal).slice().sort(byVal);
    if (level >= 5 && room.playedCards.length) {
      const safe = pool.filter(c => c.value <= 5);
      if (safe.length) return safe[0];
    }
    return pool[0];
  }
  const follow = legal.filter(c => c.suit === leadSuit);
  if (!follow.length) {
    // フォローできない: 一番損なカード (パパヨー/高いパヨー) を捨てる
    return discardWorst(legal);
  }
  const currentMax = Math.max(...trick.filter(t => t.card.suit === leadSuit).map(t => t.card.value));
  const under = follow.filter(c => c.value < currentMax).sort(byVal);
  const over = follow.filter(c => c.value > currentMax).sort(byVal);
  if (level === 3) {
    if (under.length) return under[under.length - 1]; // 勝たずに一番高いのを切る
    return follow.slice().sort(byVal)[0];             // 勝ってしまうなら一番低く
  }
  // Lv4-5
  if (trickPoints === 0 && !isLast) {
    // 点が無いトリックなら低いのを温存気味に小さい方から
    if (under.length) return level >= 5 ? under[under.length - 1] : under[0];
    return over[0];
  }
  if (under.length) return under[under.length - 1];   // 潜り込み
  // 強制的に取る: 一番低いので取る (次のリード権は得る)
  return over[0] || follow.slice().sort(byVal)[0];
}

module.exports = { SUITS, PASS_COUNT, buildDeck, shuffle, cardPoints, sortHand, legalCards, cpuChoosePass, cpuChooseCard };
