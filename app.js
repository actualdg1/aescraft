'use strict';

const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];
const enc = encodeURIComponent;

// ============================================================ where the panel is
// On GitHub Pages the panel runs on the server PC behind a Cloudflare address that can change,
// so its current address is read from backend.json in the site's GitHub repository.
const SITE = (() => {
  const host = location.hostname;
  if (!host.endsWith('.github.io')) return { remote: false };
  const owner = host.split('.')[0];
  const seg = location.pathname.split('/').filter(Boolean)[0];
  return { remote: true, repo: `${owner}/${seg && !seg.includes('.') ? seg : `${owner}.github.io`}` };
})();
let API = '';
let online = false;

async function fetchJson(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

async function discover(useGithubApi) {
  if (!SITE.remote) return true;
  const sources = [];
  if (useGithubApi)
    sources.push(() =>
      fetchJson(`https://api.github.com/repos/${SITE.repo}/contents/backend.json`, {
        headers: { Accept: 'application/vnd.github.raw+json' },
        cache: 'no-store',
      })
    );
  sources.push(() => fetchJson(`backend.json?t=${Date.now()}`, { cache: 'no-store' }));
  for (const source of sources) {
    try {
      const j = await source();
      if (j && typeof j.url === 'string' && /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(j.url)) {
        API = j.url;
        return true;
      }
    } catch {}
  }
  return false;
}

let connectTries = 0;
async function connect() {
  connectTries++;
  if (SITE.remote) await discover(connectTries === 1 || connectTries % 4 === 0);
  try {
    await fetchJson(`${API}/api/hello`, { cache: 'no-store' });
    online = true;
  } catch {
    online = false;
  }
  return online;
}

// ============================================================ state

const store = {
  get token() {
    return localStorage.getItem('aescraft.token') || '';
  },
  set token(v) {
    if (v) localStorage.setItem('aescraft.token', v);
    else localStorage.removeItem('aescraft.token');
  },
};

let me = null; // { name, mcName, role }
let pub = null; // what everyone sees
let adm = null; // admin-only status
let consoleSeq = 0;
let chatSeq = 0;
let chatDelRev = 0; // how many deletions this page has applied (the panel's counter)
// private messages
let dmSeq = 0;
let dmDelRev = 0;
let dmMsgs = []; // every private message this account sent or got, oldest first
let dmRead = {}; // other account (lower case) -> id of the last message read
let people = []; // [{ name, mcName, role }] every account
let peopleRev = '';
let webOnline = []; // account names with the website open
let convo = ''; // '' = general chat, otherwise the other account's name in lower case
const startedConvos = new Map(); // conversations opened that have no messages yet: lower -> name
let pollTimer = null;
let pollFailures = 0;
let currentTab = 'chat';
let lists = null;
const cmdHistory = [];
let historyIndex = -1;

const ADMIN_TABS = ['console', 'chat', 'players', 'files', 'backups', 'accounts', 'settings'];
const STATE_LABEL = {
  stopped: 'Offline',
  starting: 'Starting...',
  running: 'Online',
  stopping: 'Stopping...',
  restarting: 'Restarting soon',
  orphan: 'Not controllable',
  pcoff: 'PC offline',
};
const ADMIN_STATE_LABEL = { ...STATE_LABEL, stopped: 'Stopped', running: 'Running' };

// ============================================================ helpers

async function api(method, path, body) {
  const headers = {};
  if (store.token) headers.Authorization = `Bearer ${store.token}`;
  const opts = { method, headers, cache: 'no-store' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(API + path, opts);
  } catch {
    const err = new Error('Could not reach the AESCraft server PC. It may be turned off.');
    err.network = true;
    throw err;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!data && res.status >= 500) {
    const err = new Error('Could not reach the AESCraft server PC. It may be turned off.');
    err.network = true;
    throw err;
  }
  if (res.status === 401 && path !== '/api/login') {
    store.token = '';
    showLogin('You were logged out. Please log in again.');
    throw new Error('Please log in again.');
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status}).`);
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), isError ? 6000 : 3500);
}

async function act(fn, okMsg) {
  try {
    await fn();
    if (okMsg) toast(okMsg);
    poll();
  } catch (e) {
    toast(e.message, true);
  }
}

function fmtBytes(n) {
  if (!n) return '0 B';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${s}s`;
}
function fmtDate(ms) {
  if (!ms) return '-';
  return new Date(ms).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function setBar(el, pct) {
  const p = Math.max(0, Math.min(100, pct || 0));
  el.style.width = p + '%';
  el.classList.toggle('warn', p >= 75 && p < 90);
  el.classList.toggle('hot', p >= 90);
}
function hue(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
function headEl(name) {
  const head = document.createElement('span');
  head.className = 'head';
  head.style.background = `hsl(${hue(name || '?')} 55% 60%)`;
  head.textContent = (name || '?')[0].toUpperCase();
  return head;
}
function nearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 60;
}
function triggerDownload(url) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ============================================================ login

let createMode = false;

function setLoginStatus(text, offline = false) {
  const el = $('#login-status');
  el.textContent = text;
  el.classList.toggle('offline', offline);
}

function showLogin(message) {
  clearTimeout(pollTimer);
  me = null;
  document.body.dataset.role = 'none';
  $('#app').hidden = true;
  $('#login-view').hidden = false;
  $('#login-error').textContent = message || '';
  setTimeout(() => ($('#login-user').value ? $('#login-password') : $('#login-user')).focus(), 50);
  if (!online) waitForPcOnLogin();
}

let loginRetryTimer = null;
async function waitForPcOnLogin() {
  clearTimeout(loginRetryTimer);
  if (!$('#app').hidden) return;
  if (await connect()) {
    setLoginStatus('');
    return;
  }
  setLoginStatus('The AESCraft server PC is offline right now. This page connects by itself when it is back.', true);
  loginRetryTimer = setTimeout(waitForPcOnLogin, 15000);
}

function exitCreateMode() {
  createMode = false;
  $('#create-extra').hidden = true;
  $('#login-btn').textContent = 'Log in';
  $('#login-password').autocomplete = 'current-password';
}

function enterCreateMode(username, firstAccount) {
  createMode = true;
  $('#create-extra').hidden = false;
  $('#setup-field').hidden = !firstAccount;
  $('#create-note').textContent =
    `There is no account called "${username}" yet. Type the password again and your Minecraft username to create it.` +
    (firstAccount ? ' This is the very first account, so it becomes the admin and needs the setup code.' : '');
  $('#login-btn').textContent = 'Create account';
  $('#login-password').autocomplete = 'new-password';
  $('#login-confirm').value = '';
  $('#login-confirm').focus();
}

const MC_NAME_RE = /^[A-Za-z0-9_]{1,16}$/;

$('#login-user').addEventListener('input', () => {
  if (createMode) exitCreateMode();
});

$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const username = $('#login-user').value.trim();
  const password = $('#login-password').value;
  const errEl = $('#login-error');
  errEl.textContent = '';
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) {
    errEl.textContent = 'Names are 3-16 letters, numbers or _ (no spaces).';
    return;
  }
  if (!password) {
    errEl.textContent = 'Type a password.';
    return;
  }
  if (createMode) {
    if (password.length < 8) {
      errEl.textContent = 'Passwords must be at least 8 characters.';
      return;
    }
    if ($('#login-confirm').value !== password) {
      errEl.textContent = "The two passwords don't match.";
      return;
    }
    if (!MC_NAME_RE.test($('#login-mc').value.trim())) {
      errEl.textContent = 'Type your Minecraft username (letters, numbers or _, no spaces).';
      $('#login-mc').focus();
      return;
    }
  }
  const btn = $('#login-btn');
  btn.disabled = true;
  try {
    if (!online) await connect();
    const body = { username, password };
    if (createMode) {
      body.create = true;
      body.mcName = $('#login-mc').value.trim();
      body.setupCode = $('#login-setup').value.trim();
    }
    const d = await api('POST', '/api/login', body);
    if (d.needsCreate) {
      enterCreateMode(username, d.firstAccount);
      return;
    }
    store.token = d.token;
    me = { name: d.name, mcName: d.mcName || '', role: d.role };
    if (d.created) toast(d.role === 'admin' ? `Welcome, ${d.name}! You are the admin.` : `Account made. Welcome, ${d.name}!`);
    $('#login-password').value = '';
    $('#login-confirm').value = '';
    $('#login-mc').value = '';
    $('#login-setup').value = '';
    exitCreateMode();
    startApp();
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ============================================================ app shell

function startApp() {
  clearTimeout(loginRetryTimer);
  $('#login-view').hidden = true;
  $('#app').hidden = false;
  consoleSeq = 0;
  chatSeq = 0;
  chatDelRev = 0;
  dmSeq = 0;
  dmDelRev = 0;
  dmMsgs = [];
  dmRead = {};
  people = [];
  peopleRev = '';
  startedConvos.clear();
  openConvo('');
  consoleEl.textContent = '';
  chatEl.textContent = '';
  chatMsgs = [];
  lastMsg = null;
  if (me) setRole(me.role);
  openTab(wantedTab);
  poll();
}

function setRole(role) {
  if (document.body.dataset.role === role) return;
  document.body.dataset.role = role;
  if (chatMsgs.length) rebuildChat(); // who may delete what changed
  openTab(role === 'admin' ? wantedTab : 'chat');
}

async function poll() {
  clearTimeout(pollTimer);
  if (!store.token) return;
  try {
    const d = await api(
      'GET',
      `/api/poll?since=${consoleSeq}&chat=${chatSeq}&cdel=${chatDelRev}&dm=${dmSeq}&ddel=${dmDelRev}&urev=${peopleRev}`
    );
    online = true;
    pollFailures = 0;
    $('#conn-warn').hidden = true;
    me = d.me;
    setRole(me.role);
    pub = d.status;
    adm = d.admin || null;
    pub.now = d.now;
    if (d.chat.reset) {
      chatEl.textContent = '';
      chatMsgs = [];
      lastMsg = null;
    }
    appendChat(d.chat.messages);
    if (d.chat.deleted && d.chat.deleted.length) removeChat(d.chat.deleted);
    chatSeq = d.chat.seq;
    chatDelRev = d.chat.delRev || 0;
    if (d.users) {
      people = d.users.list;
      peopleRev = d.users.rev;
    }
    webOnline = d.web || [];
    handleDms(d.dm);
    if (d.console) {
      if (d.console.reset) consoleEl.textContent = '';
      appendLines(d.console.lines);
      consoleSeq = d.console.seq;
    }
    render();
  } catch (e) {
    if (!store.token) return;
    if (e.network) {
      pollFailures++;
      online = false;
      if (pollFailures >= 2) {
        $('#conn-warn').hidden = false;
        render();
      }
      if (SITE.remote && pollFailures % 3 === 0) await discover(pollFailures % 12 === 0);
    }
  }
  pollTimer = setTimeout(poll, !online ? 5000 : document.hidden ? 5000 : 1000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && store.token && !$('#app').hidden) {
    poll();
    markConvoRead();
  }
});

// ============================================================ tabs

let wantedTab = 'console'; // the admin's last tab, kept while the role is still unknown
function openTab(name) {
  if (!ADMIN_TABS.includes(name)) name = 'console';
  if (document.body.dataset.role === 'admin') wantedTab = name;
  else name = 'chat';
  currentTab = name;
  $$('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
  $$('.tab-panel').forEach(p => (p.hidden = p.id !== `tab-${name}`));
  if (name === 'console') consoleEl.scrollTop = consoleEl.scrollHeight;
  if (name === 'chat') {
    chatEl.scrollTop = chatEl.scrollHeight;
    if (convo) markConvoRead();
  }
  const admin = document.body.dataset.role === 'admin';
  if (admin && name === 'players') loadLists();
  if (admin && name === 'files') loadFiles();
  if (admin && name === 'backups') loadBackups();
  if (admin && name === 'accounts') loadAccounts();
  if (admin && name === 'settings') loadSettings();
  if (admin && location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
  render();
}
$$('.tab').forEach(t => t.addEventListener('click', () => openTab(t.dataset.tab)));
window.addEventListener('hashchange', () => {
  const name = location.hash.slice(1);
  if (name !== currentTab && ADMIN_TABS.includes(name)) openTab(name);
});

// ============================================================ rendering

function render() {
  if (!me) return;
  $('#me-name').textContent = me.name;
  const admin = me.role === 'admin' && adm;
  const state = !online ? 'pcoff' : admin ? adm.server.state : pub ? pub.state : 'stopped';

  const pill = $('#state-pill');
  pill.dataset.state = state;
  $('#state-text').textContent = (admin ? ADMIN_STATE_LABEL : STATE_LABEL)[state] || state;
  const count = pub && pub.state === 'running' ? pub.players.length : 0;
  const unread = totalUnread();
  document.title = unread ? `(${unread} new) AESCraft` : `${count ? `(${count}) ` : ''}AESCraft`;
  $('#dm-unread').textContent = unread || '';
  $('#tab-chat-count').textContent = unread || '';

  renderOnlinePanel();
  renderIpBar();
  if (admin) renderAdmin(state);
  renderBanners();
}

function renderOnlinePanel() {
  const pubState = !online ? 'pcoff' : pub ? pub.state : 'stopped';
  const ps = $('#pub-state');
  ps.dataset.state = pubState;
  ps.textContent =
    pubState === 'running' ? `Online${pub.version ? ` - Minecraft ${pub.version}` : ''}` : pubState === 'pcoff' ? 'Server PC is offline' : STATE_LABEL[pubState] || pubState;

  const players = pub && pubState === 'running' ? pub.players : [];
  $('#pub-count').textContent = pubState === 'running' ? `${players.length}${pub.maxPlayers ? ` / ${pub.maxPlayers}` : ''}` : '';
  $('#online-count').textContent = players.length || '';
  const web = online ? webOnline : [];
  $('#web-count').textContent = web.length || '';
  setChatPlaceholder();

  const key = `${pubState}|${players.join(',')}|${web.join(',')}|${peopleRev}|${me ? me.name : ''}`;
  const panel = $('#online-panel');
  if (panel.dataset.key === key) return;
  panel.dataset.key = key;

  const ul = $('#pub-players');
  ul.textContent = '';
  if (pubState !== 'running') ul.appendChild(emptyRow('The server is offline.'));
  else if (!players.length) ul.appendChild(emptyRow('Nobody is playing right now.'));
  for (const name of players) {
    const acct = people.find(p => p.mcName && lc(p.mcName) === lc(name));
    ul.appendChild(personRow(name, acct && acct.name !== name ? acct.name : '', acct ? acct.name : ''));
  }

  const wl = $('#web-users');
  wl.textContent = '';
  if (!web.length) wl.appendChild(emptyRow(online ? 'Nobody else is here.' : 'The server PC is offline.'));
  for (const name of web) {
    const p = people.find(x => lc(x.name) === lc(name));
    wl.appendChild(personRow(name, p && p.mcName ? p.mcName : '', name));
  }
}

// A name in the Online panel; clicking it opens a private conversation with that account.
function personRow(name, sub, account) {
  const li = document.createElement('li');
  const isMe = me && account && lc(account) === lc(me.name);
  const inner = document.createElement(account && !isMe ? 'button' : 'div');
  inner.className = 'person';
  if (account && !isMe) {
    inner.type = 'button';
    inner.title = `Send ${account} a private message`;
    inner.addEventListener('click', () => openConvo(lc(account)));
  }
  const text = document.createElement('span');
  text.className = 'person-text';
  const n = document.createElement('span');
  n.className = 'name';
  n.textContent = name;
  text.appendChild(n);
  if (sub || isMe) {
    const s = document.createElement('span');
    s.className = 'person-sub';
    s.textContent = [sub, isMe ? 'you' : ''].filter(Boolean).join(' - ');
    text.appendChild(s);
  }
  inner.append(headEl(name), text);
  li.appendChild(inner);
  return li;
}

function renderAdmin(state) {
  const s = adm.server;
  const sys = adm.system;
  const canStart = online && s.state === 'stopped' && adm.eulaAccepted && !!adm.jar;
  $('#btn-start').disabled = !canStart;
  $('#btn-stop').disabled = !online || !(s.state === 'running' || s.state === 'starting' || s.state === 'restarting');
  $('#btn-stop').textContent = s.state === 'restarting' ? 'Cancel restart' : 'Stop';
  $('#btn-restart').disabled = !online || !(s.state === 'running' || (s.state === 'stopped' && canStart));
  $('#btn-kill').hidden = !online || !(s.state === 'stopping' || s.state === 'starting' || s.state === 'orphan');

  const running = online && s.state === 'running';
  $$('.chip[data-cmd]').forEach(c => (c.disabled = !running));
  $('#cmd').disabled = !(running || (online && s.state === 'starting'));
  $('#cmd-form button').disabled = $('#cmd').disabled;
  $('#cmd').placeholder = $('#cmd').disabled ? 'Start the server to send commands' : 'Type a server command, e.g. say hello';

  $('#st-state').textContent = ADMIN_STATE_LABEL[state] || state;
  if (s.state === 'running' && s.readyAt) $('#st-uptime').textContent = `Up ${fmtDuration(pub.now - s.readyAt)}`;
  else if (s.state === 'starting') $('#st-uptime').textContent = `Loading for ${fmtDuration(pub.now - s.startedAt)}`;
  else $('#st-uptime').textContent = ' ';
  $('#st-players').textContent = s.state === 'running' ? `${s.players.length} / ${s.maxPlayers || '?'}` : '-';
  $('#st-player-names').textContent = s.state === 'running' && s.players.length ? s.players.join(', ') : ' ';
  $('#tab-player-count').textContent = s.state === 'running' && s.players.length ? s.players.length : '';
  if (s.ramMB) {
    $('#st-ram').textContent = `${(s.ramMB / 1024).toFixed(1)} / ${(s.maxRamMB / 1024).toFixed(1)} GB`;
    setBar($('#st-ram-bar'), (100 * s.ramMB) / s.maxRamMB);
  } else {
    $('#st-ram').textContent = '-';
    setBar($('#st-ram-bar'), 0);
  }
  $('#st-cpu').textContent = `${sys.cpuPercent}%`;
  setBar($('#st-cpu-bar'), sys.cpuPercent);
  $('#st-mem').textContent = `${(sys.memUsedMB / 1024).toFixed(1)} / ${(sys.memTotalMB / 1024).toFixed(0)} GB`;
  setBar($('#st-mem-bar'), (100 * sys.memUsedMB) / sys.memTotalMB);
  $('#st-disk').textContent = fmtBytes(sys.diskFreeBytes);
  $('#st-version').textContent = s.version ? `Minecraft ${s.version}` : adm.jar || ' ';

  if (currentTab === 'players') renderOnline();
  if (currentTab === 'backups') {
    $('#btn-backup').disabled = adm.backupBusy;
    $('#btn-backup').textContent = adm.backupBusy ? 'Making backup...' : 'Make a backup now';
    if (renderedBackupBusy && !adm.backupBusy) loadBackups();
    renderedBackupBusy = adm.backupBusy;
  }
  if (currentTab === 'settings') renderRemote();
}

let bannerKey = '';
function renderBanners() {
  const admin = me && me.role === 'admin' && adm;
  const key = admin ? `${adm.eulaAccepted}|${!!adm.jar}|${adm.server.state === 'orphan'}` : 'none';
  if (key === bannerKey) return;
  bannerKey = key;
  const box = $('#banners');
  box.textContent = '';
  if (!admin) return;
  if (!adm.jar) box.appendChild(banner('No Spigot server jar was found in the server folder.', 'danger'));
  if (!adm.eulaAccepted) {
    const b = banner('', '');
    const p = b.querySelector('p');
    p.append('Before the server can start, you have to agree to the ');
    const a = document.createElement('a');
    a.href = 'https://aka.ms/MinecraftEULA';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Minecraft End User License Agreement';
    p.append(a, '.');
    const btn = document.createElement('button');
    btn.className = 'btn primary';
    btn.type = 'button';
    btn.textContent = 'I agree to the EULA';
    btn.addEventListener('click', () => act(() => api('POST', '/api/eula', {}), 'EULA accepted. You can start the server now.'));
    b.appendChild(btn);
    box.appendChild(b);
  }
  if (adm.server.state === 'orphan')
    box.appendChild(
      banner('A server started by an earlier panel session is still running, and the panel cannot send it commands. Use "Force stop", then Start.', 'danger')
    );
}
function banner(text, kind) {
  const div = document.createElement('div');
  div.className = 'banner' + (kind ? ' ' + kind : '');
  const p = document.createElement('p');
  p.textContent = text;
  div.appendChild(p);
  return div;
}

// ============================================================ server controls (admin)

$('#btn-start').addEventListener('click', () => act(() => api('POST', '/api/server/start', {}), 'Starting the server...'));
$('#btn-stop').addEventListener('click', () => {
  const s = adm && adm.server;
  if (s && s.state === 'restarting') return act(() => api('POST', '/api/server/stop', {}), 'Automatic restart cancelled.');
  const n = s ? s.players.length : 0;
  if (!confirm(n ? `Stop the server? ${n} player${n > 1 ? 's are' : ' is'} online.` : 'Stop the server?')) return;
  act(() => api('POST', '/api/server/stop', {}), 'Stopping the server...');
});
$('#btn-restart').addEventListener('click', () => {
  const n = adm ? adm.server.players.length : 0;
  if (n && !confirm(`Restart the server? ${n} player${n > 1 ? 's are' : ' is'} online.`)) return;
  act(() => api('POST', '/api/server/restart', {}), 'Restarting the server...');
});
$('#btn-kill').addEventListener('click', () => {
  if (!confirm('Force stop closes the server right away. Anything not saved yet is lost. Continue?')) return;
  act(() => api('POST', '/api/server/kill', {}), 'Server force-stopped.');
});

// ============================================================ console (admin)

const consoleEl = $('#console-log');
const MAX_DOM_LINES = 2000;

function lineClass(l) {
  if (l.kind === 'panel') return 'l-panel';
  if (l.kind === 'input') return 'l-input';
  if (/ERROR|SEVERE|FATAL/.test(l.level)) return 'l-error';
  if (/WARN/.test(l.level)) return 'l-warn';
  if (/: (System chat: )?\w{1,16} (joined|left) the game/.test(l.text)) return 'l-join';
  return '';
}

function appendLines(lines) {
  if (!lines || !lines.length) return;
  const stick = nearBottom(consoleEl);
  const frag = document.createDocumentFragment();
  for (const l of lines) {
    const div = document.createElement('div');
    div.textContent = l.text;
    const cls = lineClass(l);
    if (cls) div.className = cls;
    frag.appendChild(div);
  }
  consoleEl.appendChild(frag);
  while (consoleEl.childElementCount > MAX_DOM_LINES) consoleEl.firstElementChild.remove();
  if (stick) consoleEl.scrollTop = consoleEl.scrollHeight;
  else $('#jump-bottom').hidden = false;
}

consoleEl.addEventListener('scroll', () => {
  if (nearBottom(consoleEl)) $('#jump-bottom').hidden = true;
});
$('#jump-bottom').addEventListener('click', () => {
  consoleEl.scrollTop = consoleEl.scrollHeight;
  $('#jump-bottom').hidden = true;
});

async function sendCommand(cmd) {
  await api('POST', '/api/command', { command: cmd });
  consoleEl.scrollTop = consoleEl.scrollHeight;
  poll();
}

$('#cmd-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#cmd');
  const cmd = input.value.trim();
  if (!cmd) return;
  try {
    await sendCommand(cmd);
    if (cmdHistory[cmdHistory.length - 1] !== cmd) cmdHistory.push(cmd);
    if (cmdHistory.length > 100) cmdHistory.shift();
    historyIndex = -1;
    input.value = '';
  } catch (err) {
    toast(err.message, true);
  }
});

$('#cmd').addEventListener('keydown', e => {
  if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !cmdHistory.length) return;
  e.preventDefault();
  if (e.key === 'ArrowUp') historyIndex = historyIndex < 0 ? cmdHistory.length - 1 : Math.max(0, historyIndex - 1);
  else historyIndex = historyIndex < 0 ? -1 : historyIndex + 1;
  if (historyIndex >= cmdHistory.length) historyIndex = -1;
  e.target.value = historyIndex < 0 ? '' : cmdHistory[historyIndex];
});

$$('.chip[data-cmd]').forEach(chip => chip.addEventListener('click', () => sendCommand(chip.dataset.cmd).catch(err => toast(err.message, true))));

// ============================================================ chat (everyone)

const chatEl = $('#chat-log');
let lastMsg = null;
let chatMsgs = []; // what the chat log shows, oldest first

function showChatEmpty() {
  if (chatEl.childElementCount) return;
  const p = document.createElement('p');
  p.className = 'chat-empty';
  p.textContent = 'No messages yet. Say hi!';
  chatEl.appendChild(p);
}

function appendChat(messages) {
  if (!messages || !messages.length) {
    showChatEmpty();
    return;
  }
  const empty = chatEl.querySelector('.chat-empty');
  if (empty) empty.remove();
  const stick = nearBottom(chatEl);
  const frag = document.createDocumentFragment();
  for (const m of messages) frag.appendChild(renderMsg(m));
  chatEl.appendChild(frag);
  chatMsgs.push(...messages);
  if (chatMsgs.length > 400) {
    chatMsgs.splice(0, chatMsgs.length - 400);
    while (chatEl.childElementCount > 400) chatEl.firstElementChild.remove();
  }
  if (stick) chatEl.scrollTop = chatEl.scrollHeight;
  else $('#chat-jump').hidden = false;
}

// Draw the whole log again, keeping the reader's place.
function rebuildChat() {
  const stick = nearBottom(chatEl);
  const fromBottom = chatEl.scrollHeight - chatEl.scrollTop;
  chatEl.textContent = '';
  lastMsg = null;
  const frag = document.createDocumentFragment();
  for (const m of chatMsgs) frag.appendChild(renderMsg(m));
  chatEl.appendChild(frag);
  showChatEmpty();
  chatEl.scrollTop = stick ? chatEl.scrollHeight : chatEl.scrollHeight - fromBottom;
}

function removeChat(ids) {
  const gone = new Set(ids);
  const before = chatMsgs.length;
  chatMsgs = chatMsgs.filter(m => !gone.has(m.id));
  if (chatMsgs.length !== before) rebuildChat();
}

function canDelete(m) {
  if (!me) return false;
  if (me.role === 'admin') return true;
  return m.src === 'web' && String(m.from).toLowerCase() === me.name.toLowerCase();
}

const TRASH_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M6 1.5h4a1 1 0 0 1 1 1V3h3a.75.75 0 0 1 0 1.5h-.6l-.7 9.1A1.5 1.5 0 0 1 11.2 15H4.8a1.5 1.5 0 0 1-1.5-1.4l-.7-9.1H2A.75.75 0 0 1 2 3h3v-.5a1 1 0 0 1 1-1Zm-1.9 3 .7 9h6.4l.7-9H4.1Zm2.15 1.5c.4 0 .75.3.75.7v5.1a.75.75 0 0 1-1.5 0V6.7c0-.4.35-.7.75-.7Zm3.5 0c.4 0 .75.3.75.7v5.1a.75.75 0 0 1-1.5 0V6.7c0-.4.35-.7.75-.7Z"/></svg>';

function deleteButton(m) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'msg-del';
  b.title = 'Delete for everyone';
  b.setAttribute('aria-label', 'Delete message');
  b.innerHTML = TRASH_SVG;
  b.addEventListener('click', async () => {
    const what = m.src === 'event' ? 'this line' : m.text.length > 60 ? `"${m.text.slice(0, 60)}..."` : `"${m.text}"`;
    if (!confirm(`Delete ${what} for everyone?`)) return;
    try {
      await api('POST', '/api/chat/delete', { id: m.id });
      removeChat([m.id]);
    } catch (e) {
      toast(e.message, true);
    }
  });
  return b;
}

function renderMsg(m) {
  if (m.src === 'event') {
    lastMsg = null;
    const div = document.createElement('div');
    div.className = 'msg-event';
    div.textContent = `${m.from ? `${m.from} ` : ''}${m.text}`;
    div.title = new Date(m.t).toLocaleString();
    if (canDelete(m)) div.appendChild(deleteButton(m));
    return div;
  }
  const cont = lastMsg && lastMsg.from === m.from && lastMsg.mc === m.mc && lastMsg.src === m.src && m.t - lastMsg.t < 120000;
  lastMsg = m;
  const div = document.createElement('div');
  div.className = 'msg' + (cont ? ' cont' : '');
  const body = document.createElement('div');
  const top = document.createElement('div');
  top.className = 'msg-top';
  const name = document.createElement('span');
  name.className = 'msg-name';
  name.style.color = `hsl(${hue(m.from)} 70% 72%)`;
  name.textContent = m.from;
  top.appendChild(name);
  if (m.src === 'web' && m.mc) {
    const mc = document.createElement('span');
    mc.className = 'msg-mc';
    mc.textContent = `(${m.mc})`;
    mc.title = 'Minecraft username';
    top.appendChild(mc);
  }
  if (m.src === 'game') top.appendChild(badge('In game', 'game'));
  else if (m.role === 'admin') top.appendChild(badge('Admin', 'admin'));
  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = new Date(m.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  top.appendChild(time);
  const text = document.createElement('div');
  text.className = 'msg-text';
  text.textContent = m.text;
  body.append(top, text);
  div.append(headEl(m.from), body);
  if (canDelete(m)) div.appendChild(deleteButton(m));
  return div;
}

function badge(text, kind) {
  const b = document.createElement('span');
  b.className = `badge ${kind}`;
  b.textContent = text;
  return b;
}

chatEl.addEventListener('scroll', () => {
  if (nearBottom(chatEl)) $('#chat-jump').hidden = true;
});
$('#chat-jump').addEventListener('click', () => {
  chatEl.scrollTop = chatEl.scrollHeight;
  $('#chat-jump').hidden = true;
});

$('#chat-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  try {
    if (convo) {
      await api('POST', '/api/dm/send', { to: nameOf(convo), text });
      input.value = '';
      dmEl.scrollTop = dmEl.scrollHeight;
      startedConvos.delete(convo);
    } else {
      await api('POST', '/api/chat', { text });
      input.value = '';
      chatEl.scrollTop = chatEl.scrollHeight;
    }
    poll();
  } catch (err) {
    toast(err.message, true);
  }
});

// ============================================================ private messages (everyone)

const dmEl = $('#dm-log');
const lc = v => String(v || '').toLowerCase();
const peerOf = m => (me && lc(m.from) === lc(me.name) ? lc(m.to) : lc(m.from));

function nameOf(lower) {
  const p = people.find(x => lc(x.name) === lower);
  if (p) return p.name;
  const m = dmMsgs.find(x => lc(x.from) === lower || lc(x.to) === lower);
  if (m) return lc(m.from) === lower ? m.from : m.to;
  return startedConvos.get(lower) || lower;
}
function mcOf(lower) {
  const p = people.find(x => lc(x.name) === lower);
  return p ? p.mcName : '';
}
function unreadWith(lower) {
  const last = dmRead[lower] || 0;
  return dmMsgs.filter(m => lc(m.from) === lower && m.id > last).length;
}
function totalUnread() {
  if (!me) return 0;
  const mine = lc(me.name);
  return dmMsgs.filter(m => lc(m.from) !== mine && m.id > (dmRead[lc(m.from)] || 0)).length;
}

function handleDms(x) {
  if (!x) return;
  if (x.reset) dmMsgs = [];
  const fresh = x.messages || [];
  const touched = new Set(fresh.map(peerOf));
  dmMsgs.push(...fresh);
  if (x.deleted && x.deleted.length) {
    const gone = new Set(x.deleted);
    for (const m of dmMsgs) if (gone.has(m.id)) touched.add(peerOf(m));
    dmMsgs = dmMsgs.filter(m => !gone.has(m.id));
  }
  dmRead = x.read || {};
  const firstSeen = dmSeq === 0;
  dmSeq = x.seq;
  dmDelRev = x.delRev || 0;
  for (const p of touched) startedConvos.delete(p);
  if (!firstSeen && !x.reset) notifyDms(fresh);
  if (convo && (x.reset || touched.has(convo))) renderDmLog();
  renderConvos();
  markConvoRead();
}

function notifyDms(fresh) {
  const incoming = fresh.filter(m => peerOf(m) === lc(m.from));
  const last = incoming[incoming.length - 1];
  if (!last) return;
  const looking = convo === lc(last.from) && currentTab === 'chat' && !document.hidden;
  if (!looking) toast(`Message from ${last.from}: ${last.text.length > 80 ? last.text.slice(0, 80) + '...' : last.text}`);
}

// Tell the panel the open conversation has been read.
function markConvoRead() {
  if (!convo || document.hidden || currentTab !== 'chat' || $('#app').hidden) return;
  const fromThem = dmMsgs.filter(m => lc(m.from) === convo);
  const last = fromThem[fromThem.length - 1];
  if (!last || last.id <= (dmRead[convo] || 0)) return;
  dmRead[convo] = last.id;
  renderConvos();
  render();
  api('POST', '/api/dm/read', { with: nameOf(convo), id: last.id }).catch(() => {});
}

function openConvo(lower) {
  convo = lower || '';
  if (convo && !dmMsgs.some(m => peerOf(m) === convo)) startedConvos.set(convo, nameOf(convo));
  chatEl.hidden = !!convo;
  dmEl.hidden = !convo;
  $('#chat-jump').hidden = true;
  $('#chat-clear').hidden = !!convo;
  const input = $('#chat-input');
  input.maxLength = convo ? 500 : 256;
  if (convo) {
    const mc = mcOf(convo);
    $('#chat-title').textContent = nameOf(convo) + (mc ? ` (${mc})` : '');
    $('#chat-sub').textContent = 'Private - only the two of you can see these messages';
    dmEl.dataset.peer = '';
    renderDmLog();
  } else {
    $('#chat-title').textContent = 'General chat';
    $('#chat-sub').textContent = 'Everyone on the website and in the game';
    chatEl.scrollTop = chatEl.scrollHeight;
  }
  setChatPlaceholder();
  renderConvos();
  closePanels();
  markConvoRead();
  if (convo && currentTab !== 'chat' && document.body.dataset.role === 'admin') openTab('chat');
  // after a dialog that opened this has closed
  if (matchMedia('(hover: hover)').matches && !$('#app').hidden) setTimeout(() => input.focus(), 0);
}

function setChatPlaceholder() {
  $('#chat-input').placeholder = !online ? 'The server PC is offline' : convo ? `Message ${nameOf(convo)}...` : 'Say something...';
}

function renderDmLog() {
  if (!convo) return;
  const switched = dmEl.dataset.peer !== convo;
  const stick = switched || nearBottom(dmEl);
  const fromBottom = dmEl.scrollHeight - dmEl.scrollTop;
  dmEl.dataset.peer = convo;
  dmEl.textContent = '';
  const list = dmMsgs.filter(m => peerOf(m) === convo);
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'chat-empty';
    p.textContent = `This is the start of your private messages with ${nameOf(convo)}.`;
    dmEl.appendChild(p);
  }
  let prev = null;
  const frag = document.createDocumentFragment();
  for (const m of list) {
    frag.appendChild(renderDm(m, prev));
    prev = m;
  }
  dmEl.appendChild(frag);
  dmEl.scrollTop = stick ? dmEl.scrollHeight : dmEl.scrollHeight - fromBottom;
}

function renderDm(m, prev) {
  const cont = prev && prev.from === m.from && m.t - prev.t < 120000;
  const div = document.createElement('div');
  div.className = 'msg' + (cont ? ' cont' : '');
  const body = document.createElement('div');
  const top = document.createElement('div');
  top.className = 'msg-top';
  const name = document.createElement('span');
  name.className = 'msg-name';
  name.style.color = `hsl(${hue(m.from)} 70% 72%)`;
  name.textContent = m.from;
  top.appendChild(name);
  const mc = mcOf(lc(m.from));
  if (mc) {
    const s = document.createElement('span');
    s.className = 'msg-mc';
    s.textContent = `(${mc})`;
    s.title = 'Minecraft username';
    top.appendChild(s);
  }
  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = new Date(m.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  time.title = new Date(m.t).toLocaleString();
  top.appendChild(time);
  const text = document.createElement('div');
  text.className = 'msg-text';
  text.textContent = m.text;
  body.append(top, text);
  div.append(headEl(m.from), body);
  if (me && lc(m.from) === lc(me.name)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'msg-del';
    b.title = 'Delete for both of you';
    b.setAttribute('aria-label', 'Delete message');
    b.innerHTML = TRASH_SVG;
    b.addEventListener('click', async () => {
      const what = m.text.length > 60 ? `"${m.text.slice(0, 60)}..."` : `"${m.text}"`;
      if (!confirm(`Delete ${what} for both of you?`)) return;
      try {
        await api('POST', '/api/dm/delete', { id: m.id });
        dmMsgs = dmMsgs.filter(x => x.id !== m.id);
        renderDmLog();
        renderConvos();
      } catch (e) {
        toast(e.message, true);
      }
    });
    div.appendChild(b);
  }
  return div;
}

// Left panel: general chat, then each conversation, newest first.
function renderConvos() {
  const latest = new Map();
  for (const m of dmMsgs) latest.set(peerOf(m), m);
  const items = [...latest.entries()].map(([lower, m]) => ({ lower, m, t: m.t }));
  for (const [lower] of startedConvos) if (!latest.has(lower)) items.push({ lower, m: null, t: Infinity });
  items.sort((a, b) => b.t - a.t);
  const key = JSON.stringify([convo, peopleRev, me && me.name, items.map(i => [i.lower, i.m && i.m.id, unreadWith(i.lower)])]);
  const ul = $('#convo-list');
  if (ul.dataset.key === key) return;
  ul.dataset.key = key;
  ul.textContent = '';

  const general = document.createElement('li');
  general.appendChild(convoButton('', 'General chat', 'Everyone', 0));
  ul.appendChild(general);
  const sep = document.createElement('li');
  sep.className = 'convo-sep';
  sep.textContent = 'Private messages';
  ul.appendChild(sep);
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'convo-empty';
    li.textContent = 'No private messages yet. Press New message or click a name in the Online list.';
    ul.appendChild(li);
  }
  for (const i of items) {
    const li = document.createElement('li');
    const preview = !i.m ? 'New conversation' : `${lc(i.m.from) === lc(me.name) ? 'You: ' : ''}${i.m.text}`;
    li.appendChild(convoButton(i.lower, nameOf(i.lower), preview, unreadWith(i.lower)));
    ul.appendChild(li);
  }
}

function convoButton(lower, name, preview, unread) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'convo' + (unread ? ' unread' : '');
  b.setAttribute('aria-current', String(convo === lower));
  if (lower) b.appendChild(headEl(name));
  else {
    const ico = document.createElement('span');
    ico.className = 'general-ico';
    ico.textContent = '#';
    b.appendChild(ico);
  }
  const text = document.createElement('span');
  text.className = 'convo-text';
  const n = document.createElement('span');
  n.className = 'convo-name';
  n.textContent = name;
  const p = document.createElement('span');
  p.className = 'convo-preview';
  p.textContent = preview;
  text.append(n, p);
  b.appendChild(text);
  if (unread) {
    const c = document.createElement('span');
    c.className = 'count unread';
    c.textContent = unread;
    b.appendChild(c);
  }
  b.addEventListener('click', () => openConvo(lower));
  return b;
}

// New message: pick anyone with an account.
const dmDialog = $('#dm-dialog');
function renderPeople() {
  const q = lc($('#dm-search').value.trim());
  const ul = $('#dm-people');
  ul.textContent = '';
  const others = people.filter(p => !me || lc(p.name) !== lc(me.name));
  const list = others.filter(p => !q || lc(p.name).includes(q) || lc(p.mcName).includes(q));
  if (!list.length) ul.appendChild(emptyRow(others.length ? 'Nobody matches that.' : 'Nobody else has an account yet.'));
  for (const p of list) {
    const li = personRow(p.name, p.mcName, p.name);
    li.firstElementChild.addEventListener('click', () => dmDialog.close());
    ul.appendChild(li);
  }
}
$('#dm-new').addEventListener('click', () => {
  $('#dm-search').value = '';
  renderPeople();
  dmDialog.showModal();
  $('#dm-search').focus();
});
$('#dm-search').addEventListener('input', renderPeople);
$('#dm-search').addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const first = $('#dm-people button.person');
  if (first) first.click();
});

// Side panels slide in as drawers on narrow screens.
function openPanel(id) {
  closePanels();
  $('#' + id).classList.add('open');
  $('#panel-backdrop').hidden = false;
}
function closePanels() {
  $$('.side-panel.open').forEach(p => p.classList.remove('open'));
  $('#panel-backdrop').hidden = true;
}
$('#open-dm-panel').addEventListener('click', () => openPanel('dm-panel'));
$('#open-online-panel').addEventListener('click', () => openPanel('online-panel'));
$('#panel-backdrop').addEventListener('click', closePanels);
$$('[data-close-panel]').forEach(b => b.addEventListener('click', closePanels));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closePanels();
});

$('#chat-clear').addEventListener('click', () => {
  if (!confirm('Delete every chat message for everyone? This cannot be undone.')) return;
  act(() => api('POST', '/api/chat/clear', {}), 'Chat cleared.');
});

// ============================================================ server IP bar (everyone)

let ipKey = '';
function renderIpBar() {
  let ip = pub ? { main: pub.joinAddress || '', alt: pub.altJoinAddress || '' } : null;
  if (!ip) {
    try {
      ip = JSON.parse(localStorage.getItem('aescraft.ip') || 'null'); // last known, while the server PC is off
    } catch {}
  }
  const key = ip ? JSON.stringify(ip) : '';
  if (key === ipKey) return;
  ipKey = key;
  if (pub) {
    try {
      localStorage.setItem('aescraft.ip', key);
    } catch {}
  }
  const main = (ip && ip.main) || '';
  const alt = (ip && ip.alt) || '';
  $('#ip-bar').hidden = !main;
  document.body.classList.toggle('has-ip', !!main);
  $('#ip-main').textContent = main;
  $('#ip-alt').textContent = alt;
  $('#ip-alt-toggle').hidden = !alt;
  if (!alt) showAltIp(false);
}

function showAltIp(show) {
  $('#ip-alt-row').hidden = !show;
  const t = $('#ip-alt-toggle');
  t.setAttribute('aria-expanded', String(show));
  t.textContent = show ? 'Hide the backup IP' : "Doesn't work? Try this IP";
}
$('#ip-alt-toggle').addEventListener('click', () => showAltIp($('#ip-alt-row').hidden));

$$('[data-copy]').forEach(b =>
  b.addEventListener('click', () => {
    const t = $('#' + b.dataset.copy).textContent;
    navigator.clipboard.writeText(t).then(
      () => toast(`Copied ${t}`),
      () => toast('Could not copy; select the IP instead.', true)
    );
  })
);

// ============================================================ players (admin)

function nameRow(name, buttons) {
  const li = document.createElement('li');
  const n = document.createElement('span');
  n.className = 'name';
  n.textContent = name;
  const actions = document.createElement('span');
  actions.className = 'actions';
  for (const [label, action, cls, confirmText] of buttons) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn tiny ${cls || ''}`;
    b.textContent = label;
    b.disabled = !(adm && adm.server.state === 'running');
    b.title = b.disabled ? 'The server has to be running' : '';
    b.addEventListener('click', () => {
      if (confirmText && !confirm(confirmText.replace('{name}', name))) return;
      playerAction(action, name);
    });
    actions.appendChild(b);
  }
  li.append(headEl(name), n, actions);
  return li;
}
function emptyRow(text) {
  const li = document.createElement('li');
  li.className = 'empty';
  li.textContent = text;
  return li;
}

async function playerAction(action, name) {
  try {
    await api('POST', '/api/player', { action, name });
    toast('Done.');
    setTimeout(loadLists, 800);
    setTimeout(loadLists, 2500);
  } catch (e) {
    toast(e.message, true);
  }
}

let onlineKey = '';
function renderOnline() {
  if (!adm) return;
  const s = adm.server;
  const key = `${s.state}|${s.players.join(',')}|${lists ? lists.ops.join(',') : ''}`;
  if (key === onlineKey) return;
  onlineKey = key;
  const ul = $('#online-list');
  ul.textContent = '';
  if (s.state !== 'running') {
    $('#players-hint').textContent = 'The server is not running.';
    return;
  }
  $('#players-hint').textContent = `${s.players.length} of ${s.maxPlayers || '?'} online.`;
  if (!s.players.length) ul.appendChild(emptyRow('Nobody is online.'));
  const ops = new Set(lists ? lists.ops.map(n => n.toLowerCase()) : []);
  for (const name of s.players) {
    const isOp = ops.has(name.toLowerCase());
    ul.appendChild(
      nameRow(name, [
        isOp ? ['Remove op', 'deop'] : ['Make op', 'op'],
        ['Kick', 'kick', '', 'Kick {name} from the server?'],
        ['Ban', 'ban', 'danger', 'Ban {name}? They will not be able to join again until you unban them.'],
      ])
    );
  }
}

async function loadLists() {
  try {
    lists = await api('GET', '/api/lists');
  } catch {
    return;
  }
  onlineKey = '';
  renderOnline();
  $('#whitelist-toggle').checked = lists.whitelistOn;
  const fill = (sel, names, emptyText, buttons) => {
    const ul = $(sel);
    ul.textContent = '';
    if (!names.length) ul.appendChild(emptyRow(emptyText));
    names.forEach(n => ul.appendChild(nameRow(n, buttons)));
  };
  fill('#whitelist-list', lists.whitelist, 'Nobody on the whitelist yet.', [['Remove', 'whitelist-remove']]);
  fill('#ops-list', lists.ops, 'No operators.', [['Remove op', 'deop']]);
  fill('#banned-list', lists.banned, 'Nobody is banned.', [['Unban', 'pardon']]);
}
setInterval(() => {
  if (me && me.role === 'admin' && currentTab === 'players' && !document.hidden) loadLists();
}, 15000);

$('#whitelist-toggle').addEventListener('change', e => {
  const on = e.target.checked;
  api('POST', '/api/player', { action: on ? 'whitelist-on' : 'whitelist-off' })
    .then(() => {
      toast(`Whitelist ${on ? 'on' : 'off'}.`);
      setTimeout(loadLists, 1000);
    })
    .catch(err => {
      e.target.checked = !on;
      toast(err.message, true);
    });
});

function nameForm(formSel, inputSel, action) {
  $(formSel).addEventListener('submit', async e => {
    e.preventDefault();
    const input = $(inputSel);
    const name = input.value.trim();
    if (!name) return;
    await playerAction(action, name);
    input.value = '';
  });
}
nameForm('#whitelist-form', '#whitelist-name', 'whitelist-add');
nameForm('#op-form', '#op-name', 'op');

// ============================================================ files (admin)

let filesPath = '';
const TEXT_EXT = /\.(ya?ml|json|txt|properties|log|cfg|conf|toml|ini|md|sk|js|mcfunction|mcmeta|csv|xml|html?|css|sh|bat|cmd|lang|lst)$/i;
const joinPath = (dir, name) => (dir ? `${dir}/${name}` : name);

async function loadFiles(p = filesPath) {
  try {
    const d = await api('GET', `/api/files/list?path=${enc(p)}`);
    filesPath = d.path;
    renderCrumbs();
    renderFiles(d.entries);
  } catch (e) {
    toast(e.message, true);
    if (p) loadFiles('');
  }
}

function renderCrumbs() {
  const nav = $('#crumbs');
  nav.textContent = '';
  const parts = filesPath ? filesPath.split('/') : [];
  const add = (label, target, current) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (current) b.setAttribute('aria-current', 'page');
    else b.addEventListener('click', () => loadFiles(target));
    nav.appendChild(b);
  };
  add('server', '', parts.length === 0);
  parts.forEach((part, i) => {
    const sep = document.createElement('span');
    sep.className = 'sep';
    sep.textContent = '/';
    nav.appendChild(sep);
    add(part, parts.slice(0, i + 1).join('/'), i === parts.length - 1);
  });
}

function renderFiles(entries) {
  const rows = $('#file-rows');
  rows.textContent = '';
  if (filesPath) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    const cell = document.createElement('div');
    cell.className = 'name-cell';
    const ico = document.createElement('span');
    ico.className = 'ico folder';
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'file-link';
    up.textContent = '.. (up one folder)';
    up.addEventListener('click', () => loadFiles(filesPath.split('/').slice(0, -1).join('/')));
    cell.append(ico, up);
    td.appendChild(cell);
    tr.appendChild(td);
    rows.appendChild(tr);
  }
  if (!entries.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'muted';
    td.textContent = 'This folder is empty.';
    tr.appendChild(td);
    rows.appendChild(tr);
  }
  for (const e of entries) {
    const p = joinPath(filesPath, e.name);
    const tr = document.createElement('tr');
    const nameTd = document.createElement('td');
    const cell = document.createElement('div');
    cell.className = 'name-cell';
    const ico = document.createElement('span');
    ico.className = e.dir ? 'ico folder' : `ico file${TEXT_EXT.test(e.name) ? ' text' : /\.jar$/i.test(e.name) ? ' jar' : ''}`;
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'file-link';
    link.textContent = e.name;
    link.title = e.dir ? 'Open folder' : TEXT_EXT.test(e.name) ? 'Open in the editor' : 'Download';
    link.addEventListener('click', () => {
      if (e.dir) loadFiles(p);
      else if (TEXT_EXT.test(e.name)) openEditor(p);
      else downloadFile(p);
    });
    cell.append(ico, link);
    nameTd.appendChild(cell);
    const size = document.createElement('td');
    size.className = 'col-size';
    size.textContent = e.dir ? '' : fmtBytes(e.size);
    const date = document.createElement('td');
    date.className = 'col-date muted';
    date.textContent = fmtDate(e.mtime);
    const actions = document.createElement('td');
    actions.className = 'actions';
    if (!e.dir) actions.appendChild(smallBtn('Download', '', () => downloadFile(p)));
    actions.appendChild(smallBtn('Rename', '', () => renameEntry(p, e.name)));
    actions.appendChild(smallBtn('Delete', 'danger', () => deleteEntry(p, e)));
    tr.append(nameTd, size, date, actions);
    rows.appendChild(tr);
  }
}

function smallBtn(label, cls, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn tiny ${cls}`;
  b.textContent = label;
  b.addEventListener('click', fn);
  return b;
}

async function downloadFile(p) {
  try {
    const d = await api('POST', '/api/files/download', { path: p });
    triggerDownload(API + d.url);
  } catch (e) {
    toast(e.message, true);
  }
}

async function renameEntry(p, oldName) {
  const newName = prompt('New name:', oldName);
  if (!newName || newName === oldName) return;
  try {
    await api('POST', '/api/files/rename', { path: p, newName: newName.trim() });
    toast('Renamed.');
    loadFiles();
  } catch (e) {
    toast(e.message, true);
  }
}

async function deleteEntry(p, e) {
  const what = e.dir ? `the folder "${e.name}" and everything in it` : `"${e.name}"`;
  if (!confirm(`Delete ${what}? It is moved to the trash folder on the server PC.`)) return;
  try {
    await api('POST', '/api/files/delete', { path: p });
    toast('Deleted.');
    loadFiles();
  } catch (err) {
    toast(err.message, true);
  }
}

$('#btn-refresh').addEventListener('click', () => loadFiles());
$('#btn-new-folder').addEventListener('click', async () => {
  const name = prompt('Folder name:');
  if (!name) return;
  try {
    await api('POST', '/api/files/mkdir', { path: filesPath, name: name.trim() });
    loadFiles();
  } catch (e) {
    toast(e.message, true);
  }
});
$('#btn-new-file').addEventListener('click', async () => {
  const name = prompt('File name (for example notes.txt or config.yml):');
  if (!name) return;
  const p = joinPath(filesPath, name.trim());
  try {
    await api('POST', '/api/files/write', { path: p, content: '' });
    await loadFiles();
    openEditor(p);
  } catch (e) {
    toast(e.message, true);
  }
});

// uploads
const MAX_UPLOAD = 95 * 1024 * 1024;

function uploadOne(file, dir, overwrite, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${API}/api/files/upload?path=${enc(dir)}&name=${enc(file.name)}&overwrite=${overwrite ? 1 : 0}`);
    xhr.setRequestHeader('Authorization', `Bearer ${store.token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status === 200) resolve();
      else {
        const err = new Error((data && data.error) || `Upload failed (${xhr.status}).`);
        err.data = data;
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error('Upload failed: could not reach the server PC.'));
    xhr.send(file);
  });
}

async function uploadFiles(files) {
  const dir = filesPath;
  for (const file of files) {
    if (file.size > MAX_UPLOAD) {
      toast(`${file.name} is over 95 MB, which is too big to upload through the website.`, true);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'upload-row';
    const label = document.createElement('span');
    label.textContent = `Uploading ${file.name}...`;
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('div');
    fill.className = 'bar-fill';
    bar.appendChild(fill);
    row.append(label, bar);
    $('#uploads').appendChild(row);
    const progress = f => setBar(fill, f * 100);
    try {
      try {
        await uploadOne(file, dir, false, progress);
      } catch (e) {
        if (!(e.data && e.data.exists)) throw e;
        if (!confirm(`"${file.name}" is already there. Replace it? (The old one goes to the trash folder.)`)) {
          row.remove();
          continue;
        }
        await uploadOne(file, dir, true, progress);
      }
      toast(`Uploaded ${file.name}.`);
    } catch (e) {
      toast(`${file.name}: ${e.message}`, true);
    }
    row.remove();
  }
  if (filesPath === dir) loadFiles();
}

$('#file-input').addEventListener('change', e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) uploadFiles(files);
});
const drop = $('#files-drop');
drop.addEventListener('dragover', e => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault();
  drop.classList.add('dragging');
});
drop.addEventListener('dragleave', e => {
  if (!drop.contains(e.relatedTarget)) drop.classList.remove('dragging');
});
drop.addEventListener('drop', e => {
  e.preventDefault();
  drop.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  if (files.length) uploadFiles(files);
});

// text editor
let editing = null;
const editorDialog = $('#editor-dialog');
const editorText = $('#editor-text');

async function openEditor(p) {
  try {
    const d = await api('GET', `/api/files/read?path=${enc(p)}`);
    editing = { path: p, mtime: d.mtime, original: d.content };
    $('#editor-title').textContent = p;
    editorText.value = d.content;
    editorDialog.showModal();
    editorText.focus();
    editorText.setSelectionRange(0, 0);
    editorText.scrollTop = 0;
  } catch (e) {
    toast(e.message, true);
  }
}
async function saveEditor() {
  if (!editing) return;
  try {
    const r = await api('POST', '/api/files/write', { path: editing.path, content: editorText.value, mtime: editing.mtime });
    editing.mtime = r.mtime;
    editing.original = editorText.value;
    toast('Saved.');
    if (currentTab === 'files') loadFiles();
  } catch (e) {
    toast(e.message, true);
  }
}
function closeEditor() {
  if (editing && editorText.value !== editing.original && !confirm('Close without saving your changes?')) return;
  editing = null;
  editorDialog.close();
}
$('#editor-save').addEventListener('click', saveEditor);
$('#editor-close').addEventListener('click', closeEditor);
editorDialog.addEventListener('cancel', e => {
  e.preventDefault();
  closeEditor();
});
editorText.addEventListener('keydown', e => {
  if (e.key === 's' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    saveEditor();
  } else if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault();
    const { selectionStart: a, selectionEnd: b, value } = editorText;
    editorText.value = value.slice(0, a) + '  ' + value.slice(b);
    editorText.selectionStart = editorText.selectionEnd = a + 2;
  }
});

// ============================================================ backups (admin)

let renderedBackupBusy = false;

async function loadBackups() {
  let d;
  try {
    d = await api('GET', '/api/backups');
  } catch (e) {
    toast(e.message, true);
    return;
  }
  renderedBackupBusy = d.busy;
  $('#backup-disk').textContent = `${fmtBytes(d.diskFreeBytes)} free on this drive.`;
  const rows = $('#backup-rows');
  rows.textContent = '';
  $('#backup-empty').hidden = d.backups.length > 0;
  $('#backup-table').hidden = d.backups.length === 0;
  for (const b of d.backups) {
    const tr = document.createElement('tr');
    const when = document.createElement('td');
    when.textContent = fmtDate(b.mtime);
    const size = document.createElement('td');
    size.textContent = fmtBytes(b.size);
    const actions = document.createElement('td');
    actions.className = 'actions';
    actions.appendChild(
      smallBtn('Download', '', async () => {
        try {
          const r = await api('POST', '/api/backups/download', { name: b.name });
          triggerDownload(API + r.url);
        } catch (e) {
          toast(e.message, true);
        }
      })
    );
    actions.appendChild(
      smallBtn('Delete', 'danger', () => {
        if (!confirm(`Delete the backup from ${when.textContent}? This can't be undone.`)) return;
        api('POST', '/api/backups/delete', { name: b.name })
          .then(() => {
            toast('Backup deleted.');
            loadBackups();
          })
          .catch(err => toast(err.message, true));
      })
    );
    tr.append(when, size, actions);
    rows.appendChild(tr);
  }
}

$('#btn-backup').addEventListener('click', () =>
  act(async () => {
    await api('POST', '/api/backups/create', {});
    renderedBackupBusy = true;
  }, 'Backup started. Progress shows in the console.')
);

// ============================================================ accounts (admin)

async function loadAccounts() {
  let d;
  try {
    d = await api('GET', '/api/accounts');
  } catch (e) {
    toast(e.message, true);
    return;
  }
  const rows = $('#account-rows');
  rows.textContent = '';
  const users = d.users.sort((a, b) => (a.role !== b.role ? (a.role === 'admin' ? -1 : 1) : a.name.localeCompare(b.name)));
  for (const u of users) {
    const isMe = me && u.name.toLowerCase() === me.name.toLowerCase();
    const tr = document.createElement('tr');
    const nameTd = document.createElement('td');
    const cell = document.createElement('div');
    cell.className = 'name-cell';
    const n = document.createElement('b');
    n.textContent = u.name;
    cell.append(headEl(u.name), n);
    if (isMe) {
      const you = document.createElement('span');
      you.className = 'muted small';
      you.textContent = '(you)';
      cell.appendChild(you);
    }
    nameTd.appendChild(cell);
    const mcTd = document.createElement('td');
    if (u.mcName) mcTd.textContent = u.mcName;
    else {
      mcTd.className = 'muted';
      mcTd.textContent = 'not set';
    }
    const roleTd = document.createElement('td');
    roleTd.appendChild(badge(u.role === 'admin' ? 'Admin' : 'Base', u.role === 'admin' ? 'admin' : ''));
    const joined = document.createElement('td');
    joined.className = 'col-date muted';
    joined.textContent = fmtDate(u.createdAt);
    const last = document.createElement('td');
    last.className = 'col-date muted';
    last.textContent = fmtDate(u.lastLoginAt);
    const actions = document.createElement('td');
    actions.className = 'actions';
    actions.appendChild(
      smallBtn(u.role === 'admin' ? 'Remove admin' : 'Make admin', '', async () => {
        const role = u.role === 'admin' ? 'base' : 'admin';
        const q =
          role === 'admin'
            ? `Make ${u.name} an admin? Admins can control the server, files, backups and accounts.`
            : `Make ${u.name} a base account?${isMe ? ' You will lose access to the control panel.' : ''}`;
        if (!confirm(q)) return;
        try {
          await api('POST', '/api/accounts/role', { name: u.name, role });
          toast('Done.');
          loadAccounts();
          poll();
        } catch (e) {
          toast(e.message, true);
        }
      })
    );
    actions.appendChild(
      smallBtn('Set in-game name', '', async () => {
        const v = prompt(`Minecraft username for ${u.name}:`, u.mcName || '');
        if (v === null) return;
        try {
          await api('POST', '/api/accounts/mcname', { name: u.name, mcName: v.trim() });
          toast(`In-game name set for ${u.name}.`);
          loadAccounts();
        } catch (e) {
          toast(e.message, true);
        }
      })
    );
    actions.appendChild(
      smallBtn('Set password', '', async () => {
        const pw = prompt(`New password for ${u.name} (at least 8 characters):`);
        if (!pw) return;
        try {
          await api('POST', '/api/accounts/password', { name: u.name, password: pw });
          toast(`Password changed for ${u.name}.`);
        } catch (e) {
          toast(e.message, true);
        }
      })
    );
    if (!isMe)
      actions.appendChild(
        smallBtn('Delete', 'danger', async () => {
          if (!confirm(`Delete the account ${u.name}? They can make a new one by logging in again.`)) return;
          try {
            await api('POST', '/api/accounts/delete', { name: u.name });
            toast('Account deleted.');
            loadAccounts();
          } catch (e) {
            toast(e.message, true);
          }
        })
      );
    tr.append(nameTd, mcTd, roleTd, joined, last, actions);
    rows.appendChild(tr);
  }
}

// ============================================================ settings (admin)

const PROP_LABELS = {
  motd: ['Server message (MOTD)', 'Shown under the server name in the multiplayer list.'],
  'max-players': ['Max players', ''],
  difficulty: ['Difficulty', ''],
  gamemode: ['Default game mode', 'For players joining for the first time.'],
  hardcore: ['Hardcore', 'One life: players are put in spectator mode when they die.'],
  pvp: ['Players can hurt each other (PvP)', ''],
  'white-list': ['Whitelist on', 'Only players on the whitelist can join.'],
  'enforce-whitelist': ['Kick players not on the whitelist when it is turned on', ''],
  'allow-flight': ['Allow flight', 'Stops players being kicked for flying (needed by some plugins).'],
  'view-distance': ['View distance (chunks)', 'Lower is lighter on the PC.'],
  'simulation-distance': ['Simulation distance (chunks)', 'How far away things keep moving and growing.'],
  'spawn-protection': ['Spawn protection radius (blocks)', 'Non-ops cannot build this close to spawn. 0 turns it off.'],
  'level-seed': ['World seed', 'Only used when a brand-new world is created.'],
};
let propsOriginal = {};

async function loadSettings() {
  try {
    const [props, settings] = await Promise.all([api('GET', '/api/properties'), api('GET', '/api/settings')]);
    renderProps(props);
    $('#set-join').value = settings.joinAddress || '';
    $('#set-join-alt').value = settings.altJoinAddress || '';
    $('#set-max-ram').value = settings.maxRamMB;
    $('#set-max-ram').max = Math.max(1024, settings.totalRamMB - 2048);
    $('#set-min-ram').value = settings.minRamMB;
    $('#set-chat-game').checked = settings.chatToGame;
    $('#set-auto-restart').checked = settings.autoRestart;
    $('#set-start-with-panel').checked = settings.startServerWithPanel;
    $('#ram-hint').textContent = `This PC has ${(settings.totalRamMB / 1024).toFixed(0)} GB. 4096-6144 MB is plenty for a few friends.`;
    remoteKey = '';
    renderRemote();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderProps(props) {
  const box = $('#props-fields');
  box.textContent = '';
  propsOriginal = {};
  $('#props-save').hidden = !props.exists;
  if (!props.exists) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'Start the server once to create its settings file, then come back here.';
    box.appendChild(p);
    return;
  }
  for (const f of props.fields) {
    propsOriginal[f.key] = f.value;
    const [label, hint] = PROP_LABELS[f.key] || [f.key, ''];
    let wrap;
    if (f.type === 'bool') {
      wrap = document.createElement('label');
      wrap.className = 'switch-row';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.key = f.key;
      input.checked = f.value === 'true';
      const span = document.createElement('span');
      span.textContent = label;
      wrap.append(input, span);
    } else {
      wrap = document.createElement('label');
      wrap.className = 'field';
      const span = document.createElement('span');
      span.textContent = label;
      let input;
      if (f.type === 'enum') {
        input = document.createElement('select');
        const values = f.values.includes(f.value) ? f.values : [...f.values, f.value];
        for (const v of values) {
          const o = document.createElement('option');
          o.value = v;
          o.textContent = v[0].toUpperCase() + v.slice(1);
          input.appendChild(o);
        }
      } else {
        input = document.createElement('input');
        input.type = f.type === 'int' ? 'number' : 'text';
        if (f.type === 'int') {
          input.min = f.min;
          input.max = f.max;
          input.step = 1;
        } else input.maxLength = f.max;
      }
      input.value = f.value;
      input.dataset.key = f.key;
      wrap.append(span, input);
      if (hint) {
        const small = document.createElement('small');
        small.className = 'muted';
        small.textContent = hint;
        wrap.appendChild(small);
      }
    }
    box.appendChild(wrap);
  }
}

$('#props-form').addEventListener('submit', async e => {
  e.preventDefault();
  const values = {};
  for (const el of $$('#props-fields [data-key]')) {
    const v = el.type === 'checkbox' ? String(el.checked) : el.value.trim();
    if (v !== propsOriginal[el.dataset.key]) values[el.dataset.key] = v;
  }
  if (!Object.keys(values).length) return toast('Nothing changed.');
  try {
    await api('POST', '/api/properties', { values });
    Object.assign(propsOriginal, values);
    toast(adm && adm.server.state === 'running' ? 'Saved. Restart the server to apply.' : 'Saved.');
  } catch (err) {
    toast(err.message, true);
  }
});

$('#settings-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('POST', '/api/settings', {
      joinAddress: $('#set-join').value.trim(),
      altJoinAddress: $('#set-join-alt').value.trim(),
      maxRamMB: $('#set-max-ram').value,
      minRamMB: $('#set-min-ram').value,
      chatToGame: $('#set-chat-game').checked,
      autoRestart: $('#set-auto-restart').checked,
      startServerWithPanel: $('#set-start-with-panel').checked,
    });
    toast(adm && adm.server.state === 'running' ? 'Saved. RAM changes apply after a restart.' : 'Saved.');
    poll();
  } catch (err) {
    toast(err.message, true);
  }
});

let remoteKey = '';
function renderRemote() {
  if (!adm) return;
  const t = adm.tunnel;
  const key = `${t.mode}|${t.state}|${t.url}|${t.published}|${adm.site}`;
  if (key === remoteKey) return;
  remoteKey = key;
  const box = $('#remote-info');
  box.textContent = '';
  const addRow = (label, value) => {
    const p = document.createElement('p');
    p.className = 'muted small';
    p.textContent = label;
    const row = document.createElement('div');
    row.className = 'remote-url';
    const code = document.createElement('code');
    code.textContent = value;
    const copy = smallBtn('Copy', '', () =>
      navigator.clipboard.writeText(value).then(
        () => toast('Copied.'),
        () => toast('Could not copy; select the text instead.', true)
      )
    );
    row.append(code, copy);
    box.append(p, row);
  };
  if (adm.site) addRow('Website (share this one):', adm.site);
  if (t.mode === 'off') {
    const p = document.createElement('p');
    p.textContent = 'Remote access is off.';
    box.appendChild(p);
    return;
  }
  if (t.url) addRow('Panel address on this PC right now:', t.url);
  const note = document.createElement('p');
  note.className = 'muted small';
  if (!t.url) note.textContent = t.state === 'starting' ? 'Connecting to Cloudflare...' : `The tunnel is ${t.state}.`;
  else if (adm.site)
    note.textContent =
      t.published === t.url
        ? 'The website knows this address, so it connects by itself.'
        : 'Telling the website about this address...';
  else note.textContent = 'This address changes whenever the panel restarts.';
  box.appendChild(note);
}

// ============================================================ account dialog

const accountDialog = $('#account-dialog');
$('#btn-account').addEventListener('click', () => {
  if (!me) return;
  $('#acct-name').textContent = me.name;
  $('#acct-role').textContent = me.role === 'admin' ? 'admin' : 'base account';
  $('#pw-user').value = me.name;
  $('#mc-name').value = me.mcName || '';
  accountDialog.showModal();
});
$('#mc-form').addEventListener('submit', async e => {
  e.preventDefault();
  const v = $('#mc-name').value.trim();
  if (!MC_NAME_RE.test(v)) {
    toast('Minecraft usernames are 1-16 letters, numbers or _ (no spaces).', true);
    return;
  }
  try {
    const d = await api('POST', '/api/me/mcname', { mcName: v });
    me.mcName = d.mcName;
    toast('In-game name saved.');
    accountDialog.close();
  } catch (err) {
    toast(err.message, true);
  }
});
$('#pw-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('POST', '/api/me/password', { current: $('#pw-current').value, next: $('#pw-next').value });
    $('#pw-current').value = '';
    $('#pw-next').value = '';
    toast('Password changed. Your other devices were logged out.');
    accountDialog.close();
  } catch (err) {
    toast(err.message, true);
  }
});
$('#btn-logout').addEventListener('click', async () => {
  try {
    await api('POST', '/api/logout', {});
  } catch {}
  store.token = '';
  accountDialog.close();
  showLogin();
});

// ============================================================ start

(async function boot() {
  const startTab = (location.hash || '').slice(1);
  if (ADMIN_TABS.includes(startTab)) wantedTab = startTab;
  if (store.token) {
    if (SITE.remote) await discover(true);
    startApp();
  } else {
    setLoginStatus('Connecting...');
    showLogin();
  }
})();
