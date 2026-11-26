const BROKER_URL = 'wss://broker.emqx.io:8084/mqtt';
const NS = 'agychat_v2_9182';
const ME_KEY = `${NS}_me`;
const MSGS_KEY = `${NS}_msgs`;
const USERNAME_REGEX = /^[a-zA-Z0-9_.-]{3,24}$/;

const state = {
  me: loadJson(ME_KEY, null),
  client: null,
  connected: false,
  usersSynced: false,
  users: new Map(),      // usernameLower -> { username, displayName, createdAt }
  presence: new Map(),   // usernameLower -> { online, lastSeen }
  messagesByPeer: loadJson(MSGS_KEY, {}), // peerLower -> Array<msg>
  unreadByPeer: new Map(),
  activePeer: null,
  typingPeers: new Set(),
  typingTimer: null
};

const els = {
  authScreen: document.getElementById('auth-screen'),
  chatScreen: document.getElementById('chat-screen'),
  connPill: document.getElementById('conn-pill'),
  registerForm: document.getElementById('register-form'),
  usernameInput: document.getElementById('username-input'),
  displayNameInput: document.getElementById('displayname-input'),
  usernameStatus: document.getElementById('username-status'),
  authError: document.getElementById('auth-error'),
  registerBtn: document.getElementById('register-btn'),
  meAvatar: document.getElementById('me-avatar'),
  meDisplayName: document.getElementById('me-displayname'),
  meUsername: document.getElementById('me-username'),
  logoutBtn: document.getElementById('logout-btn'),
  searchInput: document.getElementById('search-input'),
  searchSection: document.getElementById('search-section'),
  searchResults: document.getElementById('search-results'),
  conversationsList: document.getElementById('conversations-list'),
  emptyConversations: document.getElementById('empty-conversations'),
  noChatSelected: document.getElementById('no-chat-selected'),
  activeChat: document.getElementById('active-chat'),
  backBtn: document.getElementById('back-btn'),
  peerAvatar: document.getElementById('peer-avatar'),
  peerDisplayName: document.getElementById('peer-displayname'),
  peerStatus: document.getElementById('peer-status'),
  messagesList: document.getElementById('messages-list'),
  messageForm: document.getElementById('message-form'),
  messageInput: document.getElementById('message-input')
};

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveMessages() {
  try {
    localStorage.setItem(MSGS_KEY, JSON.stringify(state.messagesByPeer));
  } catch {}
}

function initials(name) {
  return String(name || '?').trim().slice(0, 2).toUpperCase();
}

function formatTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
}

function isOnline(usernameLower) {
  return Boolean(state.presence.get(usernameLower)?.online);
}

function setConnPill(status) {
  if (status === 'online') {
    els.connPill.textContent = 'متصل به شبکه چت ✓';
    els.connPill.className = 'conn-pill online';
  } else if (status === 'offline') {
    els.connPill.textContent = 'در حال اتصال مجدد...';
    els.connPill.className = 'conn-pill offline';
  } else {
    els.connPill.textContent = 'در حال اتصال به شبکه چت...';
    els.connPill.className = 'conn-pill connecting';
  }
}

function connectMqtt() {
  if (state.client) {
    try { state.client.end(true); } catch {}
  }

  const clientId = state.me
    ? `${NS}_u_${state.me.usernameLower}`
    : `${NS}_guest_${Math.random().toString(16).slice(2, 10)}`;

  const opts = {
    clientId,
    clean: !state.me,
    reconnectPeriod: 2500,
    connectTimeout: 10000
  };

  if (state.me) {
    opts.will = {
      topic: `${NS}/presence/${state.me.usernameLower}`,
      payload: JSON.stringify({ online: false, lastSeen: Date.now() }),
      qos: 1,
      retain: true
    };
  }

  const client = mqtt.connect(BROKER_URL, opts);
  state.client = client;

  client.on('connect', () => {
    state.connected = true;
    setConnPill('online');

    client.subscribe(`${NS}/users/#`, { qos: 1 });
    client.subscribe(`${NS}/presence/#`, { qos: 1 });

    setTimeout(() => {
      state.usersSynced = true;
      updateUsernameHint();
    }, 900);

    if (state.me) {
      client.subscribe(`${NS}/inbox/${state.me.usernameLower}`, { qos: 1 });
      client.publish(
        `${NS}/presence/${state.me.usernameLower}`,
        JSON.stringify({ online: true, lastSeen: Date.now() }),
        { qos: 1, retain: true }
      );
      // اطمینان از ثبت کاربر در شبکه
      client.publish(
        `${NS}/users/${state.me.usernameLower}`,
        JSON.stringify(state.me),
        { qos: 1, retain: true }
      );
    }
  });

  client.on('reconnect', () => setConnPill('offline'));
  client.on('close', () => {
    state.connected = false;
    setConnPill('offline');
  });

  client.on('message', (topic, payloadBuf) => {
    let data;
    try {
      data = JSON.parse(payloadBuf.toString());
    } catch {
      return;
    }

    if (topic.startsWith(`${NS}/users/`)) {
      const unameLower = topic.slice(`${NS}/users/`.length);
      if (data?.username) {
        state.users.set(unameLower, {
          username: data.username,
          usernameLower: unameLower,
          displayName: data.displayName || data.username,
          createdAt: data.createdAt || Date.now()
        });
        if (!els.searchSection.hidden) {
          renderSearchResults(els.searchInput.value.trim());
        }
        renderConversations();
      }
    } else if (topic.startsWith(`${NS}/presence/`)) {
      const unameLower = topic.slice(`${NS}/presence/`.length);
      state.presence.set(unameLower, {
        online: Boolean(data?.online),
        lastSeen: data?.lastSeen || Date.now()
      });
      if (state.activePeer?.usernameLower === unameLower) {
        updatePeerHeader();
      }
      if (!els.searchSection.hidden) {
        renderSearchResults(els.searchInput.value.trim());
      }
      renderConversations();
    } else if (state.me && topic === `${NS}/inbox/${state.me.usernameLower}`) {
      handleIncomingInbox(data);
    }
  });
}

function handleIncomingInbox(data) {
  if (!data || !data.type) return;

  if (data.type === 'msg' && data.id && data.from) {
    const peerLower = data.from.toLowerCase();
    if (peerLower === state.me.usernameLower) return;

    const list = state.messagesByPeer[peerLower] || [];
    if (!list.some((m) => m.id === data.id)) {
      list.push({
        id: data.id,
        sender: peerLower,
        receiver: state.me.usernameLower,
        text: data.text,
        createdAt: data.createdAt || Date.now(),
        read: state.activePeer?.usernameLower === peerLower
      });
      state.messagesByPeer[peerLower] = list;
      saveMessages();

      if (state.activePeer?.usernameLower === peerLower) {
        renderMessages();
        sendReadReceipt(peerLower);
      } else {
        state.unreadByPeer.set(peerLower, (state.unreadByPeer.get(peerLower) || 0) + 1);
      }
      renderConversations();
    }
  } else if (data.type === 'typing' && data.from) {
    const peerLower = data.from.toLowerCase();
    if (data.isTyping) {
      state.typingPeers.add(peerLower);
    } else {
      state.typingPeers.delete(peerLower);
    }
    if (state.activePeer?.usernameLower === peerLower) {
      updatePeerHeader();
    }
  } else if (data.type === 'read' && data.from) {
    const peerLower = data.from.toLowerCase();
    const list = state.messagesByPeer[peerLower] || [];
    let changed = false;
    for (const m of list) {
      if (m.sender === state.me.usernameLower && !m.read) {
        m.read = true;
        changed = true;
      }
    }
    if (changed) {
      saveMessages();
      if (state.activePeer?.usernameLower === peerLower) {
        renderMessages();
      }
    }
  }
}

function sendReadReceipt(peerLower) {
  if (!state.client || !state.connected || !state.me) return;
  state.client.publish(
    `${NS}/inbox/${peerLower}`,
    JSON.stringify({ type: 'read', from: state.me.usernameLower, at: Date.now() }),
    { qos: 1 }
  );
}

function updateUsernameHint() {
  const raw = els.usernameInput.value.trim();
  if (!raw) {
    els.usernameStatus.textContent = '';
    els.usernameStatus.className = 'field-hint';
    return;
  }
  if (!USERNAME_REGEX.test(raw)) {
    els.usernameStatus.textContent = 'نام کاربری باید ۳ تا ۲۴ کاراکتر انگلیسی، عدد، نقطه، خط تیره یا _ باشد.';
    els.usernameStatus.className = 'field-hint err';
    return;
  }
  const lower = raw.toLowerCase();
  if (state.users.has(lower)) {
    els.usernameStatus.textContent = 'این نام کاربری قبلاً انتخاب شده است';
    els.usernameStatus.className = 'field-hint err';
  } else if (state.connected) {
    els.usernameStatus.textContent = 'این نام کاربری آزاد است ✓';
    els.usernameStatus.className = 'field-hint ok';
  } else {
    els.usernameStatus.textContent = 'در حال بررسی...';
    els.usernameStatus.className = 'field-hint';
  }
}

els.usernameInput.addEventListener('input', () => {
  els.authError.hidden = true;
  updateUsernameHint();
});

els.registerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  els.authError.hidden = true;

  const username = els.usernameInput.value.trim();
  const displayName = els.displayNameInput.value.trim() || username;

  if (!USERNAME_REGEX.test(username)) {
    els.authError.textContent = 'نام کاربری باید بین ۳ تا ۲۴ کاراکتر و فقط شامل حروف انگلیسی، اعداد، نقطه، خط تیره یا زیرخط (_) باشد.';
    els.authError.hidden = false;
    return;
  }

  if (!state.connected) {
    els.authError.textContent = 'لطفاً صبر کنید تا اتصال به شبکه چت برقرار شود (اینترنت گوشی را بررسی کنید).';
    els.authError.hidden = false;
    return;
  }

  const lower = username.toLowerCase();
  if (state.users.has(lower)) {
    els.authError.textContent = 'این نام کاربری قبلاً توسط کاربر دیگری انتخاب شده است. لطفاً نام کاربری دیگری وارد کنید.';
    els.authError.hidden = false;
    return;
  }

  const userObj = {
    username,
    usernameLower: lower,
    displayName,
    createdAt: Date.now()
  };

  state.me = userObj;
  state.users.set(lower, userObj);
  localStorage.setItem(ME_KEY, JSON.stringify(userObj));

  // اتصال مجدد با clientId اختصاصی کاربر برای دریافت پیام‌های آفلاین
  connectMqtt();
  enterChat();
});

els.logoutBtn.addEventListener('click', () => {
  if (state.client && state.connected && state.me) {
    state.client.publish(
      `${NS}/presence/${state.me.usernameLower}`,
      JSON.stringify({ online: false, lastSeen: Date.now() }),
      { qos: 1, retain: true }
    );
  }
  localStorage.removeItem(ME_KEY);
  state.me = null;
  state.activePeer = null;
  state.unreadByPeer.clear();
  els.registerForm.reset();
  els.usernameStatus.textContent = '';
  els.chatScreen.hidden = true;
  els.authScreen.hidden = false;
  connectMqtt();
});

els.searchInput.addEventListener('focus', () => {
  els.searchSection.hidden = false;
  renderSearchResults(els.searchInput.value.trim());
});

els.searchInput.addEventListener('input', () => {
  els.searchSection.hidden = false;
  renderSearchResults(els.searchInput.value.trim());
});

function renderSearchResults(query) {
  const q = String(query || '').trim().toLowerCase();
  const list = [];
  for (const u of state.users.values()) {
    if (u.usernameLower === state.me?.usernameLower) continue;
    if (!q || u.usernameLower.includes(q) || u.displayName.toLowerCase().includes(q)) {
      list.push(u);
    }
  }
  list.sort((a, b) => a.usernameLower.localeCompare(b.usernameLower));

  els.searchResults.innerHTML = '';
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'empty-hint';
    p.textContent = 'کاربری با این نام کاربری پیدا نشد.';
    els.searchResults.appendChild(p);
    return;
  }

  for (const user of list.slice(0, 30)) {
    const online = isOnline(user.usernameLower);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'user-item';
    btn.innerHTML = `
      <div class="avatar ${online ? 'online' : ''}">${initials(user.displayName)}</div>
      <div class="user-item-body">
        <div class="user-item-top">
          <span class="user-item-name"></span>
          <span class="user-item-time">${online ? 'آنلاین' : 'آفلاین'}</span>
        </div>
        <div class="user-item-sub">
          <span class="user-item-preview" dir="ltr">@${user.username}</span>
        </div>
      </div>
    `;
    btn.querySelector('.user-item-name').textContent = user.displayName;
    btn.addEventListener('click', () => {
      openChatWith(user);
      els.searchInput.value = '';
      els.searchSection.hidden = true;
    });
    els.searchResults.appendChild(btn);
  }
}

function renderConversations() {
  const peerLowers = Object.keys(state.messagesByPeer).filter(
    (p) => (state.messagesByPeer[p] || []).length > 0
  );

  peerLowers.sort((a, b) => {
    const la = state.messagesByPeer[a];
    const lb = state.messagesByPeer[b];
    return (lb[lb.length - 1]?.createdAt || 0) - (la[la.length - 1]?.createdAt || 0);
  });

  els.conversationsList.innerHTML = '';
  els.emptyConversations.hidden = peerLowers.length > 0;

  for (const peerLower of peerLowers) {
    const msgs = state.messagesByPeer[peerLower];
    const last = msgs[msgs.length - 1];
    const peer = state.users.get(peerLower) || {
      username: peerLower,
      usernameLower: peerLower,
      displayName: peerLower
    };
    const online = isOnline(peerLower);
    const unread = state.unreadByPeer.get(peerLower) || 0;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `user-item ${state.activePeer?.usernameLower === peerLower ? 'active' : ''}`;
    btn.innerHTML = `
      <div class="avatar ${online ? 'online' : ''}">${initials(peer.displayName)}</div>
      <div class="user-item-body">
        <div class="user-item-top">
          <span class="user-item-name"></span>
          <span class="user-item-time">${formatTime(last?.createdAt)}</span>
        </div>
        <div class="user-item-sub">
          <span class="user-item-preview"></span>
          ${unread > 0 ? `<span class="unread-badge">${unread}</span>` : ''}
        </div>
      </div>
    `;
    btn.querySelector('.user-item-name').textContent = `${peer.displayName} (@${peer.username})`;
    btn.querySelector('.user-item-preview').textContent = last?.text || '';
    btn.addEventListener('click', () => openChatWith(peer));
    els.conversationsList.appendChild(btn);
  }
}

function openChatWith(peer) {
  state.activePeer = peer;
  state.unreadByPeer.set(peer.usernameLower, 0);
  els.chatScreen.classList.add('chat-open');
  els.noChatSelected.hidden = true;
  els.activeChat.hidden = false;

  updatePeerHeader();
  renderConversations();
  renderMessages();
  sendReadReceipt(peer.usernameLower);
  els.messageInput.focus();
}

function updatePeerHeader() {
  if (!state.activePeer) return;
  const lower = state.activePeer.usernameLower;
  const online = isOnline(lower);

  els.peerAvatar.textContent = initials(state.activePeer.displayName);
  els.peerAvatar.className = `avatar ${online ? 'online' : ''}`;
  els.peerDisplayName.textContent = `${state.activePeer.displayName} (@${state.activePeer.username})`;

  if (state.typingPeers.has(lower)) {
    els.peerStatus.textContent = 'در حال نوشتن...';
    els.peerStatus.className = 'peer-status online';
  } else if (online) {
    els.peerStatus.textContent = 'آنلاین';
    els.peerStatus.className = 'peer-status online';
  } else {
    els.peerStatus.textContent = 'آفلاین';
    els.peerStatus.className = 'peer-status';
  }
}

function renderMessages() {
  if (!state.activePeer) return;
  const list = state.messagesByPeer[state.activePeer.usernameLower] || [];
  els.messagesList.innerHTML = '';

  for (const m of list) {
    const isMine = m.sender === state.me.usernameLower;
    const row = document.createElement('div');
    row.className = `msg-row ${isMine ? 'sent' : 'received'}`;

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.textContent = m.text;

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const ticks = isMine ? (m.read ? '✓✓' : '✓') : '';
    meta.textContent = `${formatTime(m.createdAt)} ${ticks}`.trim();

    row.appendChild(bubble);
    row.appendChild(meta);
    els.messagesList.appendChild(row);
  }
  els.messagesList.scrollTop = els.messagesList.scrollHeight;
}

els.backBtn.addEventListener('click', () => {
  els.chatScreen.classList.remove('chat-open');
});

els.messageInput.addEventListener('input', () => {
  if (!state.client || !state.connected || !state.activePeer) return;
  const peerLower = state.activePeer.usernameLower;
  state.client.publish(
    `${NS}/inbox/${peerLower}`,
    JSON.stringify({ type: 'typing', from: state.me.usernameLower, isTyping: true }),
    { qos: 0 }
  );
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(() => {
    if (state.client && state.connected && state.activePeer) {
      state.client.publish(
        `${NS}/inbox/${peerLower}`,
        JSON.stringify({ type: 'typing', from: state.me.usernameLower, isTyping: false }),
        { qos: 0 }
      );
    }
  }, 1200);
});

els.messageForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = els.messageInput.value.trim();
  if (!text || !state.activePeer) return;

  const peerLower = state.activePeer.usernameLower;
  const msgId = `${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  const now = Date.now();

  const list = state.messagesByPeer[peerLower] || [];
  list.push({
    id: msgId,
    sender: state.me.usernameLower,
    receiver: peerLower,
    text,
    createdAt: now,
    read: false
  });
  state.messagesByPeer[peerLower] = list;
  saveMessages();

  if (state.client && state.connected) {
    state.client.publish(
      `${NS}/inbox/${peerLower}`,
      JSON.stringify({
        type: 'msg',
        id: msgId,
        from: state.me.usernameLower,
        text,
        createdAt: now
      }),
      { qos: 1 }
    );
    state.client.publish(
      `${NS}/inbox/${peerLower}`,
      JSON.stringify({ type: 'typing', from: state.me.usernameLower, isTyping: false }),
      { qos: 0 }
    );
  }

  els.messageInput.value = '';
  renderMessages();
  renderConversations();
});

function enterChat() {
  els.authScreen.hidden = true;
  els.chatScreen.hidden = false;
  els.meAvatar.textContent = initials(state.me.displayName);
  els.meAvatar.classList.add('online');
  els.meDisplayName.textContent = state.me.displayName;
  els.meUsername.textContent = `@${state.me.username}`;
  renderConversations();
}

// شروع برنامه
connectMqtt();
if (state.me) {
  enterChat();
} else {
  els.authScreen.hidden = false;
  els.chatScreen.hidden = true;
}
