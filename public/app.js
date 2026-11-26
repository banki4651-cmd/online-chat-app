const TOKEN_KEY = 'online_chat_token';

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  me: null,
  ws: null,
  conversations: [],
  activePeer: null,
  messages: [],
  typingPeers: new Set(),
  typingTimer: null,
  checkTimer: null,
  searchTimer: null
};

const els = {
  authScreen: document.getElementById('auth-screen'),
  chatScreen: document.getElementById('chat-screen'),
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

function initials(name) {
  const clean = String(name || '?').trim();
  return clean.slice(0, 2).toUpperCase();
}

function formatTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('fa-IR', {
    hour: '2-digit',
    minute: '2-digit'
  });
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'خطا در ارتباط با سرور');
  }
  return data;
}

function showAuthScreen() {
  els.chatScreen.hidden = true;
  els.authScreen.hidden = false;
  els.usernameInput.focus();
}

function showChatScreen() {
  els.authScreen.hidden = true;
  els.chatScreen.hidden = false;
  els.meAvatar.textContent = initials(state.me.displayName || state.me.username);
  els.meAvatar.classList.add('online');
  els.meDisplayName.textContent = state.me.displayName;
  els.meUsername.textContent = `@${state.me.username}`;
}

// بررسی لحظه‌ای تکراری نبودن نام کاربری
els.usernameInput.addEventListener('input', () => {
  const val = els.usernameInput.value.trim();
  els.authError.hidden = true;
  clearTimeout(state.checkTimer);

  if (!val) {
    els.usernameStatus.textContent = '';
    els.usernameStatus.className = 'field-hint';
    return;
  }

  state.checkTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/check-username?username=${encodeURIComponent(val)}`);
      els.usernameStatus.textContent = data.message;
      els.usernameStatus.className = `field-hint ${data.available ? 'ok' : 'err'}`;
    } catch {
      els.usernameStatus.textContent = '';
    }
  }, 220);
});

els.registerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.authError.hidden = true;
  els.registerBtn.disabled = true;

  try {
    const data = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({
        username: els.usernameInput.value.trim(),
        displayName: els.displayNameInput.value.trim()
      })
    });
    state.token = data.token;
    state.me = data.user;
    localStorage.setItem(TOKEN_KEY, state.token);
    await enterChat();
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.hidden = false;
  } finally {
    els.registerBtn.disabled = false;
  }
});

els.logoutBtn.addEventListener('click', () => {
  localStorage.removeItem(TOKEN_KEY);
  state.token = '';
  state.me = null;
  state.activePeer = null;
  state.conversations = [];
  state.messages = [];
  if (state.ws) {
    state.ws.close();
    state.ws = null;
  }
  els.registerForm.reset();
  els.usernameStatus.textContent = '';
  showAuthScreen();
});

// جستجوی کاربران با نام کاربری
async function runUserSearch(query) {
  try {
    const data = await api(`/api/users/search?q=${encodeURIComponent(query)}`);
    renderSearchResults(data.users);
  } catch {
    els.searchResults.innerHTML = '';
  }
}

els.searchInput.addEventListener('focus', () => {
  els.searchSection.hidden = false;
  runUserSearch(els.searchInput.value.trim());
});

els.searchInput.addEventListener('input', () => {
  const q = els.searchInput.value.trim();
  els.searchSection.hidden = false;
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => runUserSearch(q), 180);
});

function renderSearchResults(users) {
  els.searchResults.innerHTML = '';
  if (!users.length) {
    const p = document.createElement('p');
    p.className = 'empty-hint';
    p.textContent = 'کاربری با این نام کاربری پیدا نشد.';
    els.searchResults.appendChild(p);
    return;
  }

  for (const user of users) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'user-item';
    btn.innerHTML = `
      <div class="avatar ${user.online ? 'online' : ''}">${initials(user.displayName)}</div>
      <div class="user-item-body">
        <div class="user-item-top">
          <span class="user-item-name"></span>
          <span class="user-item-time">${user.online ? 'آنلاین' : 'آفلاین'}</span>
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
  els.conversationsList.innerHTML = '';
  els.emptyConversations.hidden = state.conversations.length > 0;

  for (const conv of state.conversations) {
    const { peer, lastMessage, unreadCount } = conv;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `user-item ${state.activePeer?.id === peer.id ? 'active' : ''}`;
    btn.innerHTML = `
      <div class="avatar ${peer.online ? 'online' : ''}">${initials(peer.displayName)}</div>
      <div class="user-item-body">
        <div class="user-item-top">
          <span class="user-item-name"></span>
          <span class="user-item-time">${formatTime(lastMessage?.createdAt)}</span>
        </div>
        <div class="user-item-sub">
          <span class="user-item-preview"></span>
          ${unreadCount > 0 ? `<span class="unread-badge">${unreadCount}</span>` : ''}
        </div>
      </div>
    `;
    btn.querySelector('.user-item-name').textContent = `${peer.displayName} (@${peer.username})`;
    btn.querySelector('.user-item-preview').textContent = lastMessage?.text || 'شروع گفتگو';
    btn.addEventListener('click', () => openChatWith(peer));
    els.conversationsList.appendChild(btn);
  }
}

async function loadConversations() {
  const data = await api('/api/conversations');
  state.conversations = data.conversations;
  renderConversations();
}

async function openChatWith(peer) {
  state.activePeer = peer;
  els.chatScreen.classList.add('chat-open');
  els.noChatSelected.hidden = true;
  els.activeChat.hidden = false;

  updatePeerHeader();
  renderConversations();

  const data = await api(`/api/messages/${peer.id}`);
  state.activePeer = data.peer;
  state.messages = data.messages;
  updatePeerHeader();
  renderMessages();

  const conv = state.conversations.find((c) => c.peer.id === peer.id);
  if (conv) {
    conv.unreadCount = 0;
    renderConversations();
  }
  els.messageInput.focus();
}

function updatePeerHeader() {
  if (!state.activePeer) return;
  els.peerAvatar.textContent = initials(state.activePeer.displayName);
  els.peerAvatar.className = `avatar ${state.activePeer.online ? 'online' : ''}`;
  els.peerDisplayName.textContent = `${state.activePeer.displayName} (@${state.activePeer.username})`;

  if (state.typingPeers.has(state.activePeer.id)) {
    els.peerStatus.textContent = 'در حال نوشتن...';
    els.peerStatus.className = 'peer-status online';
  } else if (state.activePeer.online) {
    els.peerStatus.textContent = 'آنلاین';
    els.peerStatus.className = 'peer-status online';
  } else {
    els.peerStatus.textContent = 'آفلاین';
    els.peerStatus.className = 'peer-status';
  }
}

function renderMessages() {
  els.messagesList.innerHTML = '';
  for (const m of state.messages) {
    const isMine = m.senderId === state.me.id;
    const row = document.createElement('div');
    row.className = `msg-row ${isMine ? 'sent' : 'received'}`;

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.textContent = m.text;

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const ticks = isMine ? (m.readAt ? '✓✓' : '✓') : '';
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
  if (!state.ws || state.ws.readyState !== 1 || !state.activePeer) return;
  state.ws.send(JSON.stringify({
    type: 'typing',
    toUserId: state.activePeer.id,
    isTyping: true
  }));
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(() => {
    if (state.ws && state.ws.readyState === 1 && state.activePeer) {
      state.ws.send(JSON.stringify({
        type: 'typing',
        toUserId: state.activePeer.id,
        isTyping: false
      }));
    }
  }, 1200);
});

els.messageForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = els.messageInput.value.trim();
  if (!text || !state.activePeer || !state.ws || state.ws.readyState !== 1) return;

  state.ws.send(JSON.stringify({
    type: 'send_message',
    toUserId: state.activePeer.id,
    text
  }));
  state.ws.send(JSON.stringify({
    type: 'typing',
    toUserId: state.activePeer.id,
    isTyping: false
  }));
  els.messageInput.value = '';
});

function connectWebSocket() {
  if (state.ws) {
    state.ws.close();
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(state.token)}`);
  state.ws = ws;

  ws.addEventListener('message', (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }

    if (data.type === 'new_message') {
      const m = data.message;
      const peerId = m.senderId === state.me.id ? m.receiverId : m.senderId;

      if (state.activePeer?.id === peerId) {
        if (!state.messages.some((x) => x.id === m.id)) {
          state.messages.push(m);
          renderMessages();
        }
        if (m.senderId === peerId && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'mark_read', peerId }));
        }
      }
      loadConversations().catch(() => {});
    } else if (data.type === 'user_status') {
      if (state.activePeer?.id === data.userId) {
        state.activePeer.online = data.online;
        updatePeerHeader();
      }
      for (const conv of state.conversations) {
        if (conv.peer.id === data.userId) {
          conv.peer.online = data.online;
        }
      }
      renderConversations();
    } else if (data.type === 'typing') {
      if (data.isTyping) {
        state.typingPeers.add(data.fromUserId);
      } else {
        state.typingPeers.delete(data.fromUserId);
      }
      if (state.activePeer?.id === data.fromUserId) {
        updatePeerHeader();
      }
    } else if (data.type === 'messages_read') {
      if (state.activePeer?.id === data.byUserId) {
        for (const m of state.messages) {
          if (m.senderId === state.me.id && !m.readAt) {
            m.readAt = data.readAt;
          }
        }
        renderMessages();
      }
    }
  });

  ws.addEventListener('close', () => {
    if (state.token && state.me) {
      setTimeout(() => {
        if (state.token && state.me) connectWebSocket();
      }, 2000);
    }
  });
}

async function enterChat() {
  showChatScreen();
  await loadConversations();
  connectWebSocket();
}

async function bootstrap() {
  if (!state.token) {
    showAuthScreen();
    return;
  }
  try {
    const data = await api('/api/me');
    state.me = data.user;
    await enterChat();
  } catch {
    localStorage.removeItem(TOKEN_KEY);
    state.token = '';
    showAuthScreen();
  }
}

bootstrap();
