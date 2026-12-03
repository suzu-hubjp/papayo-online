'use strict';
// サーバーを子プロセスで起動し、WebSocketで4人を模擬して1ラウンド通しプレイする。
// 検証: (1) 集計の合計が250点 (2) パスフェーズで他人の手札が自分の受信データに含まれない
//       (3) 切断→同じトークンで再接続して手札が復元される
const { spawn } = require('child_process');
const WebSocket = require('ws');
const PORT = 34567;
const URL = `ws://127.0.0.1:${PORT}`;

function client(name) {
  const c = { name, ws: null, state: null, joined: null, rawStates: [], waiters: [], dissolved: null };
  c.connect = () => new Promise((res, rej) => {
    c.ws = new WebSocket(URL);
    c.ws.on('open', res); c.ws.on('error', rej);
    c.ws.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.type === 'joined') c.joined = m;
      if (m.type === 'roomDissolved') c.dissolved = m;
      if (m.type === 'state') { c.state = m; c.rawStates.push(raw.toString()); }
      if (m.type === 'error') c.lastError = m.message;
      c.waiters = c.waiters.filter(w => !w());
    });
  });
  c.send = o => c.ws.send(JSON.stringify(o));
  c.waitFor = (pred, ms = 30000) => new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error(`${name}: timeout waiting`)), ms);
    const check = () => { if (c.state && pred(c.state)) { clearTimeout(to); res(c.state); return true; } return false; };
    if (!check()) c.waiters.push(check);
  });
  return c;
}
const legalIds = st => {
  if (!st.leadSuit) return st.yourHand.map(c => c.id);
  const f = st.yourHand.filter(c => c.suit === st.leadSuit);
  return (f.length ? f : st.yourHand).map(c => c.id);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname + '/..', env: { ...process.env, PORT: String(PORT) }, stdio: 'pipe' });
  let failed = false;
  const assert = (cond, msg) => { if (!cond) { failed = true; console.error('FAIL:', msg); } else console.log('ok:', msg); };
  try {
    for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) break; } catch { await sleep(200); } }
    const players = [client('ホスト'), client('B'), client('C'), client('D')];
    for (const p of players) await p.connect();
    players[0].send({ type: 'create', name: 'ホスト', fast: true });
    await players[0].waitFor(s => s.phase === 'lobby');
    const code = players[0].joined.code;
    console.log('room code:', code);
    for (let i = 1; i < 4; i++) { players[i].send({ type: 'join', name: players[i].name, code }); await players[i].waitFor(s => s.phase === 'lobby' && s.players.length === i + 1); }
    players[0].send({ type: 'settings', rounds: '1', cpuLevel: 3 });
    await sleep(200);
    players[0].send({ type: 'start' });
    for (const p of players) await p.waitFor(s => s.phase === 'passing');
    // --- 手札秘匿チェック (パスフェーズの受信データに他人の手札IDが無い) ---
    const hands = players.map(p => new Set(p.state.yourHand.map(c => c.id)));
    assert(players.every(p => p.state.yourHand.length === 15), '全員15枚配布');
    players.forEach((p, i) => {
      const blob = p.rawStates.join('\n');
      players.forEach((q, j) => { if (i !== j) for (const id of hands[j]) assert(!blob.includes(`"id":"${id}"`) || hands[i].has(id), `P${i}の受信に P${j} の手札 ${id} が漏れていない`); });
      assert(p.state.players.every(x => x.hand === undefined), `P${i} の players に hand フィールド無し`);
    });
    console.log('ok: 手札秘匿チェック完了');
    // --- 再接続チェック ---
    const beforeIds = players[1].state.yourHand.map(c => c.id).sort().join(',');
    const tok = players[1].joined.token, cd = players[1].joined.code;
    players[1].ws.close(); await sleep(300);
    await players[1].connect(); players[1].send({ type: 'reconnect', code: cd, token: tok });
    await players[1].waitFor(s => s.phase === 'passing');
    assert(players[1].state.yourHand.map(c => c.id).sort().join(',') === beforeIds, '再接続で手札が復元される');
    // --- パス ---
    for (const p of players) p.send({ type: 'pass', cardIds: p.state.yourHand.slice(0, p.state.passCount).map(c => c.id) });
    for (const p of players) await p.waitFor(s => s.phase === 'playing');
    assert(!!players[0].state.papayooSuit, 'ダイスでパパヨー決定');
    // --- トリックを最後まで ---
    let guard = 0;
    while (guard++ < 500) {
      const st = players[0].state;
      if (st.phase === 'gameEnd' || st.phase === 'roundEnd') break;
      let acted = false;
      for (const p of players) {
        if (p.state && p.state.phase === 'playing' && p.state.currentTurnId === p.state.youId) {
          const id = legalIds(p.state)[0];
          if (id) { p.send({ type: 'play', cardId: id }); acted = true; }
        }
      }
      if (!acted) await sleep(30); else await sleep(15);
    }
    const final = players[0].state;
    assert(final.phase === 'gameEnd', `1ラウンドでゲーム終了 (phase=${final.phase})`);
    const sum = final.players.reduce((s, p) => s + p.roundScore, 0);
    assert(sum === 250, `ラウンド失点の合計が250点 (実際: ${sum})`);
    const total = final.players.reduce((s, p) => s + p.totalScore, 0);
    assert(total === 250, `累計の合計も250点 (実際: ${total})`);
    assert(!!final.winnerIds && final.winnerIds.length >= 1, '勝者が決まっている');
    console.log('scores:', final.players.map(p => `${p.name}=${p.roundScore}`).join(' '));
    // --- ログ確認 (公開情報だけが記録される) ---
    assert(Array.isArray(final.log) && final.log.length > 20, `対戦ログが残っている (${final.log && final.log.length}件)`);
    assert(final.log.some(e => e.text.includes('パパヨーは')), 'ログにダイス結果 (パパヨー) がある');
    assert(final.log.some(e => e.text.includes('トリックを取った')), 'ログにトリック勝者がある');
    assert(final.log.some(e => e.text.includes('を出した')), 'ログにカードを出した記録がある');
    assert(final.log.some(e => e.text.includes('ラウンド 1 終了')), 'ログにラウンド終了時の得点がある');
    assert(final.log.every(e => !/"id":"[SHCDP]\d+"/.test(e.text)), 'ログに手札ID形式の非公開情報が混ざっていない');
    // --- 中断投票テスト: 全員同意でロビーへ / 拒否で続行+クールダウン / 切断者は除外 ---
    const trio = [client('中断ホスト'), client('中断B'), client('中断C')];
    for (const p of trio) await p.connect();
    trio[0].send({ type: 'create', name: '中断ホスト', fast: true });
    await trio[0].waitFor(s => s.phase === 'lobby');
    const tcode = trio[0].joined.code;
    for (let i = 1; i < 3; i++) { trio[i].send({ type: 'join', name: trio[i].name, code: tcode }); await trio[i].waitFor(s => s.phase === 'lobby' && s.players.length === i + 1); }
    const trioStart = async () => {
      trio[0].send({ type: 'settings', rounds: '1', cpuLevel: 3 }); await sleep(120);
      trio[0].send({ type: 'start' });
      for (const p of trio) await p.waitFor(s => s.phase === 'passing');
      for (const p of trio) p.send({ type: 'pass', cardIds: p.state.yourHand.slice(0, p.state.passCount).map(c => c.id) });
      for (const p of trio) await p.waitFor(s => s.phase === 'playing');
    };
    await trioStart();
    assert(trio[0].state.trickNumber >= 1 && trio[0].state.tricksTotal === 20, '進行表示用に trickNumber/tricksTotal が配信される');
    assert(trio[0].state.players.every(p => p.colorIdx !== undefined), 'プレイヤーに座席カラー (colorIdx) が配信される');
    // 全員同意 → ロビーに戻りスコア破棄
    trio[1].send({ type: 'proposeAbort' });
    await trio[0].waitFor(s => !!s.abortVote);
    const vote1 = trio[0].state.abortVote;
    assert(vote1.agreedIds.includes(trio[1].state.youId), '提案者は自動で同意扱い');
    assert(vote1.pendingIds.includes(trio[0].state.youId) && vote1.pendingIds.includes(trio[2].state.youId), '残りの人間が投票待ちとして見える');
    trio[0].send({ type: 'voteAbort', agree: true });
    trio[2].send({ type: 'voteAbort', agree: true });
    for (const p of trio) await p.waitFor(s => s.phase === 'lobby');
    assert(trio[0].state.players.every(p => p.totalScore === 0), '中断でスコアが破棄される');
    assert(!!trio[0].state.notice && trio[0].state.notice.includes('中断'), '中断したことが通知される');
    // 拒否 → 続行 + クールダウン中は再提案できない
    await trioStart();
    trio[1].send({ type: 'proposeAbort' });
    await trio[0].waitFor(s => !!s.abortVote);
    trio[2].send({ type: 'voteAbort', agree: false });
    await trio[0].waitFor(s => !s.abortVote && s.phase === 'playing');
    assert(trio[0].state.phase === 'playing', '1人の拒否で試合は続行する');
    trio[1].lastError = null;
    trio[1].send({ type: 'proposeAbort' });
    await sleep(350);
    assert(!!trio[1].lastError && trio[1].lastError.includes('再提案'), `否決後のクールダウン中は再提案できない (error=${trio[1].lastError})`);
    // 切断者は投票から除外され、残り全員の同意で中断できる
    await sleep(700); // fast時のクールダウン (500ms) 明けを待つ
    trio[0].send({ type: 'proposeAbort' });
    await trio[1].waitFor(s => !!s.abortVote);
    trio[2].ws.close(); await sleep(400);
    await trio[1].waitFor(s => !!s.abortVote && !s.abortVote.pendingIds.includes(trio[2].state.youId));
    assert(true, '切断したプレイヤーが投票待ちから外れる');
    trio[1].send({ type: 'voteAbort', agree: true });
    await trio[0].waitFor(s => s.phase === 'lobby');
    assert(trio[0].state.phase === 'lobby', '切断者を除く全員同意で中断できる');

    // --- 部屋の解散テスト: ホストだけがロビーで解散でき、全員に通知され、ルームが完全に消える ---
    const waitUntil = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50); } return fn(); };
    const roomsCount = async () => (await (await fetch(`http://127.0.0.1:${PORT}/health`)).json()).rooms;
    const dHost = client('解散ホスト'), dGuest = client('解散ゲスト');
    await dHost.connect(); await dGuest.connect();
    dHost.send({ type: 'create', name: '解散ホスト', fast: true });
    await dHost.waitFor(s => s.phase === 'lobby');
    const dcode = dHost.joined.code;
    dGuest.send({ type: 'join', name: '解散ゲスト', code: dcode });
    await dGuest.waitFor(s => s.phase === 'lobby' && s.players.length === 2);
    const gToken = dGuest.joined.token;
    const roomsBefore = await roomsCount();
    // ホスト以外は解散できない
    dGuest.lastError = null;
    dGuest.send({ type: 'dissolve' });
    await sleep(350);
    assert(!!dGuest.lastError && dGuest.lastError.includes('ホストだけ'), `ホスト以外は解散できない (error=${dGuest.lastError})`);
    assert((await roomsCount()) === roomsBefore, '権限のない解散ではルームは消えない');
    // ホストが解散 → 全員に通知され、ルームが完全に削除される
    dHost.send({ type: 'dissolve' });
    assert(await waitUntil(() => dHost.dissolved && dGuest.dissolved), '解散がホストと参加者全員に通知される');
    assert(dGuest.dissolved.message.includes('解散'), '参加者に「ホストが部屋を解散しました」通知が届く');
    assert((await roomsCount()) === roomsBefore - 1, '解散でルームがサーバーから削除される');
    // 旧コードではもう入れない
    const dNew = client('解散後参加'); await dNew.connect();
    dNew.lastError = null;
    dNew.send({ type: 'join', name: '解散後参加', code: dcode });
    await sleep(350);
    assert(!!dNew.lastError && dNew.lastError.includes('部屋が見つかりません'), `解散後は旧コードで入室できない (error=${dNew.lastError})`);
    // 旧トークンでも再接続できない
    dGuest.lastError = null;
    dGuest.send({ type: 'reconnect', code: dcode, token: gToken });
    await sleep(350);
    assert(!!dGuest.lastError && dGuest.lastError.includes('部屋が見つかりません'), `解散後は旧トークンで再接続できない (error=${dGuest.lastError})`);
    // ゲーム進行中は解散できない (ロビーのみ)
    const dHost2 = client('解散不可ホスト'); await dHost2.connect();
    dHost2.send({ type: 'create', name: '解散不可ホスト', fast: true });
    await dHost2.waitFor(s => s.phase === 'lobby');
    dHost2.send({ type: 'addCpu' }); dHost2.send({ type: 'addCpu' });
    await dHost2.waitFor(s => s.players.length === 3);
    dHost2.send({ type: 'settings', rounds: '1', cpuLevel: 3 }); await sleep(120);
    dHost2.send({ type: 'start' });
    await dHost2.waitFor(s => s.phase === 'passing');
    dHost2.lastError = null;
    dHost2.send({ type: 'dissolve' });
    await sleep(350);
    assert(!!dHost2.lastError && dHost2.lastError.includes('ロビーだけ'), `ゲーム進行中は解散できない (error=${dHost2.lastError})`);
    assert(dHost2.state.phase === 'passing', '進行中のゲームは解散エラーで壊れない');

    // --- CPU席テスト: 別ルームでホスト+CPU3でも回る ---
    const solo = client('ソロ'); await solo.connect();
    solo.send({ type: 'create', name: 'ソロ', fast: true }); await solo.waitFor(s => s.phase === 'lobby');
    solo.send({ type: 'addCpu' }); solo.send({ type: 'addCpu' }); solo.send({ type: 'addCpu' });
    await solo.waitFor(s => s.players.length === 4);
    solo.send({ type: 'settings', rounds: '1', cpuLevel: 5 }); await sleep(150);
    solo.send({ type: 'start' }); await solo.waitFor(s => s.phase === 'passing');
    solo.send({ type: 'pass', cardIds: solo.state.yourHand.slice(0, 5).map(c => c.id) });
    await solo.waitFor(s => s.phase === 'playing');
    guard = 0;
    while (guard++ < 500) {
      const st = solo.state; if (st.phase === 'gameEnd') break;
      if (st.phase === 'playing' && st.currentTurnId === st.youId) solo.send({ type: 'play', cardId: legalIds(st)[0] });
      await sleep(15);
    }
    const cpuSum = solo.state.players.reduce((s, p) => s + p.roundScore, 0);
    assert(solo.state.phase === 'gameEnd' && cpuSum === 250, `CPU混在でも1ラウンド完走・合計250点 (実際: ${cpuSum})`);
  } catch (e) { failed = true; console.error('ERROR:', e); }
  finally { srv.kill(); }
  console.log(failed ? '\n=== TEST FAILED ===' : '\n=== ALL TESTS PASSED ===');
  process.exit(failed ? 1 : 0);
})();
