'use strict';
// DOM回帰テスト: UIモード (PC表示/スマホ表示) を短時間で複数回切り替えてもゲームが続行できること。
// 背景: 切り替えのたびに全体を再レンダーすると、手札・場札のDOM要素が作り直されて
//       進行中のアニメーションやクリック操作と競合し、連打時に操作不能になる不具合があった。
//       修正後は「切り替えはレイアウト変更のみで、ゲームDOMを作り直さない」ことを、
//       要素の同一性 (同じノードのままか) と実際の操作 (パス/プレイ) の両面で検証する。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { JSDOM, VirtualConsole } = require('jsdom');

const PORT = 34575;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = false;
const assert = (cond, msg) => { if (!cond) { failed = true; console.error('FAIL:', msg); } else console.log('ok:', msg); };

function client(name) {
  const c = { name, ws: null, state: null, joined: null, waiters: [] };
  c.connect = () => new Promise((res, rej) => {
    c.ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    c.ws.on('open', res); c.ws.on('error', rej);
    c.ws.on('message', raw => { const m = JSON.parse(raw); if (m.type === 'joined') c.joined = m; if (m.type === 'state') c.state = m; if (m.type === 'error') c.lastError = m.message; c.waiters = c.waiters.filter(w => !w()); });
  });
  c.send = o => c.ws.send(JSON.stringify(o));
  c.waitFor = (pred, ms = 20000) => new Promise((res, rej) => { const to = setTimeout(() => rej(new Error(`${name}: timeout`)), ms); const check = () => { if (c.state && pred(c.state)) { clearTimeout(to); res(c.state); return true; } return false; }; if (!check()) c.waiters.push(check); });
  return c;
}
const legalIds = st => { if (!st.leadSuit) return st.yourHand.map(c => c.id); const f = st.yourHand.filter(c => c.suit === st.leadSuit); return (f.length ? f : st.yourHand).map(c => c.id); };

(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname + '/..', env: { ...process.env, PORT: String(PORT) }, stdio: 'pipe' });
  const errors = [];
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); up = r.ok; } catch { await sleep(200); } }
    assert(up, 'サーバーが起動する');

    const host = client('ホスト'); await host.connect();
    host.send({ type: 'create', name: 'ホスト', fast: true });
    await host.waitFor(s => s.phase === 'lobby');
    const code = host.joined.code;
    const others = [client('B'), client('C')];
    for (const p of others) await p.connect();
    for (let i = 0; i < 2; i++) { others[i].send({ type: 'join', name: others[i].name, code }); await others[i].waitFor(s => s.phase === 'lobby' && s.players.length === i + 2); }

    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => errors.push('jsdomError: ' + (e.detail && e.detail.message || e.message)));
    const dom = new JSDOM(html, { url: `http://127.0.0.1:${PORT}/`, runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc });
    const win = dom.window;
    win.Element.prototype.animate = function () { return { onfinish: null, oncancel: null }; };
    const sentByMe = [];
    let myState = null; let myWaiters = [];
    class FakeWS {
      constructor() {
        this.real = new WebSocket(`ws://127.0.0.1:${PORT}`);
        this.real.on('open', () => this.onopen && this.onopen());
        this.real.on('message', raw => { const m = JSON.parse(raw.toString()); if (m.type === 'state') { myState = m; myWaiters = myWaiters.filter(f => !f()); } if (m.type === 'error') errors.push('server error to me: ' + m.message); this.onmessage && this.onmessage({ data: raw.toString() }); });
        this.real.on('close', () => this.onclose && this.onclose());
      }
      send(data) { sentByMe.push(JSON.parse(data)); this.real.send(data); }
      close() { this.real.close(); }
    }
    win.WebSocket = FakeWS;
    const myWaitFor = (pred, ms = 20000) => new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('me: timeout')), ms); const check = () => { if (myState && pred(myState)) { clearTimeout(to); res(myState); return true; } return false; }; if (!check()) myWaiters.push(() => check()); });
    win.eval(appJs);
    const doc = win.document; const $ = id => doc.getElementById(id);
    $('nameInput').value = 'ジム';
    $('codeInput').value = code;
    $('joinBtn').click();
    await myWaitFor(s => s.phase === 'lobby' && s.players.length === 4);
    assert(!!win.localStorage.getItem('papayo-online-room'), 'ルームセッションが保存されている');

    host.send({ type: 'settings', rounds: '1', cpuLevel: 3 });
    await sleep(150);
    host.send({ type: 'start' });
    await myWaitFor(s => s.phase === 'passing');
    assert(myState.yourHand.length === 15, 'パスフェーズで手札15枚');

    const burst = n => { for (let i = 0; i < n; i++) { $('uiSpBtn').click(); $('uiPcBtn').click(); } };
    const handNodes = () => [...doc.querySelectorAll('#hand .card')];
    const sameNodes = (a, b) => a.length === b.length && a.every((el, i) => el === b[i]);

    // ===== パスフェーズ: 2枚選択 → 連打 → 選択保持とDOM同一性 → パス完了 =====
    let nodes = handNodes();
    nodes[0].click(); nodes[1].click();
    assert(doc.querySelectorAll('#hand .card.selected').length === 2, 'パス用に2枚選択できる');
    nodes = handNodes();
    burst(20);
    assert(doc.body.classList.contains('ui-pc'), '連打の終わりはPC表示になっている');
    assert(win.localStorage.getItem('papayo-ui-mode') === 'pc', 'UIモードが端末に保存される');
    assert(!!win.localStorage.getItem('papayo-online-room'), '連打してもルームセッションは消えない');
    assert(sameNodes(nodes, handNodes()), 'REGRESSION: トグル連打で手札DOMが作り直されない (パスフェーズ)');
    assert(doc.querySelectorAll('#hand .card.selected').length === 2, '連打してもパス選択が保持される');
    for (const el of handNodes()) { if (doc.querySelectorAll('#hand .card.selected').length >= myState.passCount) break; if (!el.classList.contains('selected')) el.click(); }
    const passBtn = doc.querySelector('#actionArea button');
    assert(passBtn && !passBtn.disabled, 'パスボタンが押せる');
    passBtn.click();
    assert(sentByMe.some(m => m.type === 'pass'), 'パスが送信される');
    for (const p of [host, ...others]) if (p.state.phase === 'passing') p.send({ type: 'pass', cardIds: p.state.yourHand.slice(0, p.state.passCount).map(c => c.id) });
    await myWaitFor(s => s.phase === 'playing', 20000);
    assert(myState.phase === 'playing', 'パス後にプレイフェーズへ進む');

    let stopAuto = false;
    (async () => { while (!stopAuto) { for (const p of [host, ...others]) { if (p.state && p.state.phase === 'playing' && p.state.currentTurnId === p.state.youId && !p.state.trickResolving) { const id = legalIds(p.state)[0]; if (id) p.send({ type: 'play', cardId: id }); } } await sleep(25); } })();

    // ===== プレイフェーズ: 自分の番で連打 → DOM同一性 → カードを出せる =====
    await myWaitFor(s => s.phase === 'playing' && s.currentTurnId === s.youId && !s.trickResolving, 60000);
    nodes = handNodes();
    burst(20);
    assert(sameNodes(nodes, handNodes()), 'REGRESSION: トグル連打で手札DOMが作り直されない (プレイフェーズ)');
    const legal = legalIds(myState);
    const target = handNodes().find(e => legal.includes(e.dataset.cardId));
    assert(!!target && typeof target.onclick === 'function', '連打後も出せるカードにクリックハンドラがある');
    const before = sentByMe.length;
    const handBefore = myState.yourHand.length;
    target.click();
    await sleep(150);
    assert(sentByMe.slice(before).some(m => m.type === 'play'), '連打後も手札クリックでカードが出せる');
    // サーバー受理の確認はポーリングで行う (fastモードでは状態が一気に進み、単発の状態待ちでは取りこぼすため)
    let accepted = false;
    for (let i = 0; i < 100 && !accepted; i++) { accepted = myState.yourHand.length === handBefore - 1; if (!accepted) await sleep(100); }
    assert(accepted, '出したカードがサーバーに受理され手札が減る');
    assert(myState.phase === 'playing', 'プレイ後もゲームが進行している');
    await sleep(800);
    const slotCard = doc.querySelector('#trickArea .slot[data-player-id="' + myState.youId + '"] .card');
    if (slotCard && myState.trick.some(t => t.playerId === myState.youId)) {
      assert(slotCard.style.visibility !== 'hidden', '場札が hidden のまま残らない');
    } else assert(true, '場札が hidden のまま残らない (既に回収済み)');
    assert(errors.length === 0, 'JS/サーバーエラーが発生していない: ' + errors.slice(0, 3).join(' | '));
    stopAuto = true;
  } catch (e) { failed = true; console.error('ERROR:', e); }
  finally { srv.kill(); }
  console.log(failed ? '\n=== DOM TOGGLE TEST FAILED ===' : '\n=== DOM TOGGLE TEST PASSED ===');
  process.exit(failed ? 1 : 0);
})();
