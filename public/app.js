// Krikbuzz Live client - vanilla ES modules, no build step.
// All dynamic text is inserted with textContent (never innerHTML) so chat/commentary cannot inject markup.
const $ = (s, r = document) => r.querySelector(s);
const BUCKETS = ['0-5', '6-10', '11+'];
const QUESTIONS = ['Who is the top scorer?', 'What is the current score?', 'Who has taken the most wickets?', 'How many sixes so far?', 'What is the run rate?'];

const S = {
  token: safe(() => localStorage.getItem('kb_token')),
  user: null,
  matchId: safe(() => localStorage.getItem('kb_match')) || 'demo',
  matches: [],
  match: null,
  score: null,
  balls: [], // newest last
  seen: new Set(),
  lastSeq: 0,
  summaries: [],
  tab: 'feed',
  ws: null,
  wsTry: 0,
  chat: [],
  preds: [],
  board: null,
  loadError: null,
  answer: null,
};

function safe(fn) { try { return fn(); } catch { return null; } }
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const announce = (t) => { $('#sr-live').textContent = ''; setTimeout(() => ($('#sr-live').textContent = t), 30); };
let toastT;
function toast(t) {
  const el = $('#toast'); el.textContent = t; el.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), 3500);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(S.token ? { authorization: `Bearer ${S.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) throw Object.assign(new Error(data?.message || `Request failed (${res.status})`), { status: res.status, data });
  return data;
}

// ---------------------------------------------------------------- rendering helpers
function ballClass(b) { return b.wicket ? 'bw' : b.extraType ? 'bx' : b.runs === 6 ? 'b6' : b.runs === 4 ? 'b4' : ''; }
function ballText(b) {
  if (b.wicket) return 'W';
  if (b.extraType === 'wide') return b.total > 1 ? `${b.total}wd` : 'Wd';
  if (b.extraType === 'noball') return b.total > 1 ? `${b.total}nb` : 'Nb';
  return b.runs === 0 ? '•' : String(b.runs);
}
function ballAria(b) {
  if (b.wicket) return `Wicket, ${b.wicketKind}`;
  if (b.extraType) return `${b.extraType === 'wide' ? 'Wide' : 'No ball'}, ${b.total} runs`;
  return b.runs === 0 ? 'Dot ball' : `${b.runs} run${b.runs > 1 ? 's' : ''}`;
}
const chip = (b) => h('span', { class: `ballchip ${ballClass(b)}`, 'aria-label': ballAria(b), title: b.label }, ballText(b));

function renderBoard() {
  const el = $('#board');
  el.replaceChildren();
  if (S.loadError) {
    el.append(h('div', { class: 'errbox', role: 'alert' }, `Could not load the match. ${S.loadError}`, h('div', { class: 'row', style: 'justify-content:center' }, h('button', { class: 'btn', type: 'button', onclick: boot }, 'Retry'))));
    return;
  }
  const sc = S.score;
  if (!sc) { el.append(h('div', { class: 'skeleton' }, 'Loading match…')); return; }
  const inn = sc.complete ? sc.innings[1] : sc.innings[(sc.currentInnings || 1) - 1];
  const started = sc.innings.some((i) => i.deliveries > 0);
  el.setAttribute('aria-label', `Scoreboard: ${inn.battingTeam} ${inn.runs} for ${inn.wickets}, ${inn.overs} overs`);
  el.append(
    h('div', { class: 'teams' }, h('span', {}, S.match?.title || ''), h('span', {}, `${sc.overs}-over match`)),
    h('div', { class: 'big' },
      h('span', { class: 'team' }, inn.battingTeam),
      h('span', { class: 'runs' }, `${inn.runs}/${inn.wickets}`),
      h('span', { class: 'meta' }, `${inn.overs} ov`),
      h('span', { class: 'meta' }, `RR ${inn.runRate.toFixed(2)}`)),
  );
  if (!started) el.append(h('div', { class: 'need' }, 'Match has not started yet.'));
  if (sc.chase && !sc.complete) el.append(h('div', { class: 'need' }, `Target ${sc.target} · need ${sc.chase.runsNeeded} from ${sc.chase.ballsRemaining} balls${sc.chase.requiredRate != null ? ` (RRR ${sc.chase.requiredRate.toFixed(2)})` : ''}`));
  if (sc.complete && sc.result) el.append(h('div', { class: 'result' }, sc.result));
  if (sc.currentInnings === 2 || sc.complete) {
    const f = sc.innings[0];
    el.append(h('div', { class: 'prev' }, `1st innings: ${f.battingTeam} ${f.runs}/${f.wickets} (${f.overs} ov)`));
  }
  // balls of the over in progress
  const cur = S.balls.filter((b) => b.innings === (sc.currentInnings || (sc.complete ? 2 : 1)));
  if (cur.length) {
    const lastOver = cur[cur.length - 1].over;
    const inOver = cur.filter((b) => b.over === lastOver);
    el.append(h('div', { class: 'over-balls', role: 'group', 'aria-label': `Over ${lastOver + 1}` }, h('span', { class: 'lbl' }, `Over ${lastOver + 1}`), inOver.map(chip)));
  }
  if (!S.match?.lastResult || sc.complete) return;
  el.append(h('div', { class: 'prev' }, `Previous match: ${S.match.lastResult}`));
}

function renderFeed() {
  const p = $('#panel-feed');
  p.replaceChildren();
  for (const s of S.summaries.slice(0, 2)) {
    p.append(h('div', { class: 'card summary', style: 'margin-bottom:8px' }, h('h3', {}, `Innings ${s.innings} summary`, h('span', { class: `tag ${s.source === 'llm' ? 'ai' : ''}` }, s.source === 'llm' ? 'AI' : 'auto')), h('ul', {}, s.highlights.map((t) => h('li', {}, t)))));
  }
  if (!S.balls.length) { p.append(h('div', { class: 'empty' }, S.score ? 'No balls bowled yet. The feed will light up as soon as play starts.' : 'Loading feed…')); return; }
  const list = h('ol', { class: 'feed', 'aria-label': 'Ball-by-ball feed, newest first' });
  for (const b of S.balls.slice(-60).reverse()) list.append(feedItem(b));
  p.append(list);
}
function feedItem(b) {
  return h('li', { 'data-seq': b.seq },
    h('div', {}, chip(b), h('div', { class: 'ov' }, b.label)),
    h('div', {},
      h('div', { class: 'who' }, `${b.bowler} to ${b.batter}`),
      b.commentary
        ? h('div', { class: 'line' }, b.commentary, h('span', { class: `tag ${b.commentarySource === 'llm' ? 'ai' : ''}` }, b.commentarySource === 'llm' ? 'AI' : 'auto'))
        : h('div', { class: 'line pending' }, 'Commentary on its way…')));
}

let predKey = '';
function renderPredictIfChanged() {
  const pr = S.score?.predict;
  const key = `${S.user?.id}|${S.match?.cycle}|${pr ? pr.innings + ':' + pr.over : 'none'}|${S.score?.complete}`;
  if (key !== predKey) renderPredict();
}
function renderPredict() {
  const pr0 = S.score?.predict;
  predKey = `${S.user?.id}|${S.match?.cycle}|${pr0 ? pr0.innings + ':' + pr0.over : 'none'}|${S.score?.complete}`;
  const p = $('#panel-predict');
  p.replaceChildren();
  if (!S.user) {
    p.append(h('div', { class: 'empty' }, 'Log in to predict the runs in the next over and climb the leaderboard.', h('div', { class: 'row', style: 'justify-content:center' }, h('button', { class: 'btn', type: 'button', onclick: () => openAuth('login') }, 'Log in or sign up'))));
    return;
  }
  const pr = S.score?.predict;
  const mine = pr && S.preds.find((x) => x.cycle === S.match?.cycle && x.innings === pr.innings && x.over === pr.over);
  const box = h('div', { class: 'card' });
  if (!pr) {
    box.append(h('p', { class: 'hint' }, S.score?.complete ? 'This match has finished. Predictions reopen when the next match starts.' : 'Predictions are not open right now.'));
  } else {
    box.append(
      h('h2', { style: 'margin:0 0 4px;font-size:1.1rem' }, `Over ${pr.over + 1} · innings ${pr.innings}`),
      h('p', { class: 'hint', style: 'margin:0' }, 'How many runs will this over produce? Locks when the first ball is bowled. 10 points for the right bucket, 3 for the one next to it.'));
    const row = h('div', { class: 'buckets', role: 'group', 'aria-label': 'Runs bucket' });
    for (const b of BUCKETS) {
      row.append(h('button', {
        class: 'btn btn-ghost', type: 'button', 'aria-pressed': String(mine?.bucket === b), disabled: !!mine,
        onclick: () => predict(pr, b),
      }, `${b} runs`));
    }
    box.append(row);
    if (mine) box.append(h('p', { class: 'hint', role: 'status' }, `Locked in: ${mine.bucket} for over ${pr.over + 1}. Good luck!`));
  }
  p.append(box);
  p.append(h('h2', { style: 'font-size:1rem;margin:14px 0 6px' }, 'Your predictions'));
  if (!S.preds.length) p.append(h('div', { class: 'empty' }, 'No predictions yet.'));
  else {
    p.append(h('ul', { class: 'plist' }, S.preds.slice(0, 12).map((x) => h('li', {},
      h('span', {}, `Over ${x.over + 1} (inn. ${x.innings}) · ${x.bucket}`),
      h('span', { class: x.points === 10 ? 'pts-good' : x.points === 3 ? 'pts-mid' : '' },
        x.status === 'pending' ? 'pending' : x.status === 'void' ? 'void' : `${x.actualRuns} runs → +${x.points}`)))));
  }
}
async function predict(pr, bucket) {
  try {
    await api(`/api/matches/${S.matchId}/predictions`, { method: 'POST', body: { innings: pr.innings, over: pr.over, bucket } });
    toast(`Prediction saved: ${bucket}`);
    await loadPreds();
  } catch (e) {
    toast(e.status === 409 ? (e.data?.error === 'duplicate' ? 'You already predicted this over' : 'Too late - that over has started') : e.message);
    await loadPreds();
  }
}

function renderBoardTab() {
  const p = $('#panel-board');
  p.replaceChildren();
  if (!S.board) { p.append(h('div', { class: 'skeleton' }, 'Loading leaderboard…')); return; }
  if (!S.board.length) { p.append(h('div', { class: 'empty' }, 'No scores yet. Make a prediction and the board fills up after the over.')); return; }
  const t = h('table', {}, h('caption', { class: 'sr-only' }, 'Prediction leaderboard'),
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, '#'), h('th', { scope: 'col' }, 'Fan'), h('th', { scope: 'col', class: 'num' }, 'Exact'), h('th', { scope: 'col', class: 'num' }, 'Points'))),
    h('tbody', {}, S.board.map((r) => h('tr', { class: S.user?.id === r.userId ? 'me' : '' }, h('td', {}, r.rank), h('td', {}, r.name + (S.user?.id === r.userId ? ' (you)' : '')), h('td', { class: 'num' }, r.correct), h('td', { class: 'num' }, r.points)))));
  p.append(t);
}

function renderChat() {
  const p = $('#panel-chat');
  const prevLog = $('#chat-log');
  const atBottom = !prevLog || prevLog.scrollHeight - prevLog.scrollTop - prevLog.clientHeight < 40;
  const draft = $('#chat-input')?.value || '';
  const err = $('#chat-error')?.textContent || '';
  p.replaceChildren();
  const log = h('div', { class: 'chat-log', id: 'chat-log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Fan chat', tabindex: '0' });
  if (!S.chat.length) log.append(h('div', { class: 'empty' }, 'No messages yet. Say something about the match!'));
  for (const m of S.chat) log.append(h('div', { class: `msg ${m.userId === S.user?.id ? 'mine' : ''}` }, h('b', {}, m.name), m.text));
  p.append(log);
  if (!S.user) {
    p.append(h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: () => openAuth('login') }, 'Log in to chat')));
  } else {
    const input = h('input', { id: 'chat-input', maxlength: '280', placeholder: 'Message the fans…', 'aria-label': 'Chat message', autocomplete: 'off' });
    input.value = draft;
    p.append(h('form', { class: 'chat-form', onsubmit: sendChat }, input, h('button', { class: 'btn', type: 'submit' }, 'Send')),
      h('p', { class: 'error', id: 'chat-error', role: 'alert' }, err));
  }
  if (atBottom) log.scrollTop = log.scrollHeight;
}
async function sendChat(ev) {
  ev.preventDefault();
  const input = $('#chat-input'); const err = $('#chat-error');
  const text = input.value.trim();
  if (!text) return;
  err.textContent = '';
  try {
    await api(`/api/matches/${S.matchId}/chat`, { method: 'POST', body: { text } });
    input.value = '';
  } catch (e) {
    err.textContent = e.status === 422 ? `Blocked by moderation: ${e.data?.reason || 'abusive content'}. Keep it friendly.` : e.status === 429 ? 'Slow down - max 5 messages every 10 seconds.' : e.message;
  }
}

function renderAsk() {
  const p = $('#panel-ask');
  const draft = $('#ask-input')?.value || '';
  p.replaceChildren();
  const input = h('input', { id: 'ask-input', maxlength: '300', placeholder: 'Ask about this match…', 'aria-label': 'Question about the match', autocomplete: 'off' });
  input.value = draft;
  p.append(h('form', { class: 'chat-form', onsubmit: (e) => { e.preventDefault(); ask(input.value); } }, input, h('button', { class: 'btn', type: 'submit' }, 'Ask')));
  p.append(h('div', { class: 'chips', role: 'group', 'aria-label': 'Suggested questions' }, QUESTIONS.map((q) => h('button', { type: 'button', onclick: () => ask(q) }, q))));
  const a = S.answer;
  if (a?.loading) p.append(h('div', { class: 'skeleton' }, 'Checking the scorecard…'));
  else if (a?.error) p.append(h('div', { class: 'errbox', role: 'alert' }, a.error));
  else if (a) p.append(h('div', { class: 'card answer', role: 'status' }, h('p', {}, a.answer), h('span', { class: `tag ${a.source === 'llm' ? 'ai' : ''}` }, a.source === 'llm' ? 'AI, checked against match data' : a.source === 'data' ? 'from match data' : 'no data')));
  else p.append(h('div', { class: 'empty' }, 'Answers come only from this match\'s recorded balls, so nothing is made up.'));
}
async function ask(q) {
  if (!q.trim()) return;
  S.answer = { loading: true }; renderAsk();
  try { S.answer = await api(`/api/matches/${S.matchId}/ask`, { method: 'POST', body: { question: q } }); }
  catch (e) { S.answer = { error: e.status === 429 ? 'Too many questions - try again in a moment.' : e.message }; }
  renderAsk();
  $('#ask-input')?.focus();
}

async function simulate(n) {
  try { await api(`/api/matches/${S.matchId}/simulate`, { method: 'POST', body: { balls: n } }); toast(`Bowled ${n}`); }
  catch (e) { toast(e.message); }
}

// ---------------------------------------------------------------- data loading
async function loadPreds() {
  if (!S.user) { S.preds = []; return renderPredict(); }
  try { S.preds = (await api(`/api/matches/${S.matchId}/predictions`)).predictions; } catch { /* keep old */ }
  renderPredict();
}
let boardT;
function loadBoard(soon) {
  clearTimeout(boardT);
  boardT = setTimeout(async () => {
    try { S.board = (await api(`/api/matches/${S.matchId}/leaderboard`)).leaderboard; } catch { S.board = S.board || []; }
    renderBoardTab();
  }, soon ? 300 : 0);
}
async function loadChat() {
  try { S.chat = (await api(`/api/matches/${S.matchId}/chat`)).messages; } catch { /* ignore */ }
  renderChat();
}

async function boot() {
  S.loadError = null; renderBoard();
  closeWs();
  Object.assign(S, { balls: [], seen: new Set(), lastSeq: 0, summaries: [], chat: [], board: null, answer: null });
  try {
    const [m, balls, sums, ms] = await Promise.all([
      api(`/api/matches/${S.matchId}`), api(`/api/matches/${S.matchId}/balls?since=0`),
      api(`/api/matches/${S.matchId}/summaries`).catch(() => ({ summaries: [] })), api('/api/matches'),
    ]);
    S.match = m.match; S.score = m.score; S.matches = ms.matches; S.summaries = sums.summaries.filter((s) => s.cycle === m.match.cycle);
    for (const b of balls.balls) if (b.cycle === m.match.cycle) addBall(b, true);
    S.lastSeq = balls.latestSeq;
    renderMatchSelect();
  } catch (e) { S.loadError = e.message; renderBoard(); renderFeed(); return; }
  renderAll();
  connect();
  loadBoard(); loadChat(); loadPreds();
}

function addBall(b, quiet) {
  if (S.seen.has(b.seq)) return false;
  S.seen.add(b.seq); S.balls.push(b);
  S.balls.sort((x, y) => x.seq - y.seq);
  if (S.balls.length > 400) S.balls.splice(0, S.balls.length - 400);
  S.lastSeq = Math.max(S.lastSeq, b.seq);
  if (!quiet) {
    if (b.wicket) announce(`Wicket! ${b.batter} is out, ${b.wicketKind}.`);
    else if (b.runs >= 4 && !b.extraType) announce(`${b.runs === 6 ? 'Six' : 'Four'} by ${b.batter}.`);
    else if (b.ball === 6 && b.legal) announce(`End of over ${b.over + 1}. Score ${b.score?.innings?.[b.innings - 1]?.runs ?? ''} for ${b.score?.innings?.[b.innings - 1]?.wickets ?? ''}.`);
  }
  return true;
}

// ---------------------------------------------------------------- realtime with gap-free reconnect
function setConn(kind, text) { const c = $('#conn'); c.className = `chip ${kind === 'live' ? 'chip-live' : 'chip-off'}`; c.textContent = text; }
function closeWs() { if (S.ws) { S.ws.onclose = null; S.ws.close(); S.ws = null; } clearTimeout(S.retryT); }
function connect() {
  closeWs();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  // `since` = last seq we hold. The server replays everything after it, in order, before sending live balls.
  const ws = new WebSocket(`${proto}://${location.host}/ws?matchId=${encodeURIComponent(S.matchId)}&since=${S.lastSeq}`);
  S.ws = ws;
  setConn('off', S.wsTry ? 'Reconnecting…' : 'Connecting…');
  ws.onopen = () => { S.wsTry = 0; setConn('live', 'Live'); };
  ws.onmessage = (ev) => { try { onMessage(JSON.parse(ev.data)); } catch (e) { console.error(e); } };
  ws.onclose = () => {
    setConn('off', navigator.onLine ? 'Reconnecting…' : 'Offline');
    S.wsTry++;
    S.retryT = setTimeout(connect, Math.min(500 * 2 ** Math.min(S.wsTry, 4), 8000));
  };
  ws.onerror = () => ws.close();
}
window.addEventListener('online', () => { if (!S.ws || S.ws.readyState > 1) connect(); });

function onMessage(m) {
  switch (m.type) {
    case 'ball': {
      if (!addBall(m)) return;
      if (m.score) S.score = m.score;
      if (S.match) S.match.latestSeq = m.seq;
      renderBoard(); renderFeed(); renderPredictIfChanged();
      break;
    }
    case 'state':
      S.match = m.match; S.score = m.score; renderBoard(); renderPredict(); break;
    case 'commentary': {
      const b = S.balls.find((x) => x.seq === m.seq);
      if (b) { b.commentary = m.text; b.commentarySource = m.source; renderFeed(); }
      break;
    }
    case 'chat':
      if (!S.chat.some((x) => x.id === m.id)) { S.chat.push(m); S.chat = S.chat.slice(-100); renderChat(); }
      break;
    case 'leaderboard': loadBoard(true); loadPreds(); break;
    case 'over_result': {
      const mine = S.preds.find((x) => x.innings === m.innings && x.over === m.over && x.status === 'pending');
      if (mine) toast(`Over ${m.over + 1} produced ${m.runs} runs (${m.bucket})`);
      loadPreds();
      break;
    }
    case 'summary':
      S.summaries = [{ innings: m.innings, highlights: m.highlights, source: m.source, cycle: m.cycle }, ...S.summaries.filter((s) => s.innings !== m.innings)];
      renderFeed(); break;
    case 'match_start':
      S.balls = []; S.seen = new Set(); S.summaries = []; S.score = m.score;
      if (S.match) { S.match.cycle = m.cycle; }
      toast('A new match is starting!'); renderAll(); loadPreds(); break;
    case 'match_end':
      S.score = m.score; if (S.match) S.match.lastResult = m.result; announce(`Match over. ${m.result}`); renderBoard(); renderPredict(); break;
    default: break;
  }
}

// ---------------------------------------------------------------- shell: tabs, auth, match select
function renderAll() { renderBoard(); renderFeed(); renderPredict(); renderBoardTab(); renderChat(); renderAsk(); renderAuthBtn(); }
function renderMatchSelect() {
  const sel = $('#match-select'); sel.replaceChildren();
  for (const m of S.matches) sel.append(h('option', { value: m.id, selected: m.id === S.matchId }, `${m.status === 'live' ? '● ' : ''}${m.title}`));
}
$('#match-select').addEventListener('change', (e) => { S.matchId = e.target.value; safe(() => localStorage.setItem('kb_match', S.matchId)); boot(); });

function selectTab(tab, focus) {
  S.tab = tab;
  for (const b of document.querySelectorAll('[role=tab]')) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  }
  for (const p of document.querySelectorAll('[role=tabpanel]')) p.hidden = p.id !== `panel-${tab === 'leaderboard' ? 'board' : tab}`;
  if (tab === 'leaderboard') loadBoard();
  if (tab === 'chat') { loadChat(); }
  if (tab === 'predict') loadPreds();
}
document.querySelector('.tabs').addEventListener('click', (e) => { const b = e.target.closest('[role=tab]'); if (b) selectTab(b.dataset.tab); });
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  const tabs = [...document.querySelectorAll('[role=tab]')]; const i = tabs.findIndex((t) => t.dataset.tab === S.tab);
  if (e.key === 'ArrowRight') selectTab(tabs[(i + 1) % tabs.length].dataset.tab, true);
  else if (e.key === 'ArrowLeft') selectTab(tabs[(i - 1 + tabs.length) % tabs.length].dataset.tab, true);
  else if (e.key === 'Home') selectTab(tabs[0].dataset.tab, true);
  else if (e.key === 'End') selectTab(tabs[tabs.length - 1].dataset.tab, true);
});

// ---- auth dialog
let authMode = 'login';
const dlg = $('#auth-dialog');
function openAuth(mode) {
  authMode = mode; $('#auth-error').textContent = '';
  $('#auth-title').textContent = mode === 'login' ? 'Log in' : 'Create account';
  $('#auth-submit').textContent = mode === 'login' ? 'Log in' : 'Sign up';
  $('#auth-switch').textContent = mode === 'login' ? 'Create account' : 'I have an account';
  $('#name-row').hidden = mode === 'login';
  $('#auth-password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  if (!dlg.open) dlg.showModal();
  $('#auth-email').focus();
}
function renderAdminBar() {
  const el = $('#admin-bar'); el.replaceChildren();
  el.hidden = S.user?.role !== 'admin';
  if (el.hidden) return;
  el.append(h('strong', {}, 'Admin: bowl now'), [1, 6, 30].map((n) => h('button', { class: 'btn btn-sm', type: 'button', onclick: () => simulate(n) }, `+${n} ball${n > 1 ? 's' : ''}`)));
}
function renderAuthBtn() {
  renderAdminBar();
  const b = $('#auth-btn');
  b.textContent = S.user ? 'Log out' : 'Log in';
  b.setAttribute('aria-label', S.user ? `Log out ${S.user.name}` : 'Log in');
  b.title = S.user ? `Signed in as ${S.user.name} (${S.user.role})` : '';
}
$('#auth-btn').addEventListener('click', () => {
  if (S.user) {
    S.user = null; S.token = null; safe(() => localStorage.removeItem('kb_token'));
    S.preds = []; renderAll(); toast('Logged out');
  } else openAuth('login');
});
$('#auth-switch').addEventListener('click', () => openAuth(authMode === 'login' ? 'signup' : 'login'));
$('#auth-cancel').addEventListener('click', () => dlg.close());
$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#auth-error'); err.textContent = '';
  const email = $('#auth-email').value.trim(); const password = $('#auth-password').value; const name = $('#auth-name').value.trim();
  if (!email || !password) { err.textContent = 'Email and password are required.'; return; }
  const btn = $('#auth-submit'); btn.disabled = true;
  try {
    const r = await api(`/api/auth/${authMode}`, { method: 'POST', body: authMode === 'login' ? { email, password } : { email, password, name } });
    S.token = r.token; S.user = r.user; safe(() => localStorage.setItem('kb_token', r.token));
    dlg.close(); $('#auth-password').value = '';
    toast(`Welcome, ${r.user.name}!`); renderAll(); loadPreds();
  } catch (er) { err.textContent = er.message; } finally { btn.disabled = false; }
});

(async function init() {
  if (S.token) {
    try { S.user = (await api('/api/me')).user; } catch { S.token = null; safe(() => localStorage.removeItem('kb_token')); }
  }
  renderAuthBtn();
  boot();
})();
