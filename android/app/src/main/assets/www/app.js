const BROKER_URL = 'wss://broker.emqx.io:8084/mqtt';
const NS = 'agychat_v2_9182';
const ME_KEY = `${NS}_me`;
const MSGS_KEY = `${NS}_msgs`;
const ADMIN_PIN = 'Adamak7m';
const USERNAME_REGEX = /^[a-zA-Z0-9_.-]{3,24}$/;
const MAX_MEDIA_BYTES = 4 * 1024 * 1024; // 4 MB

const state = {
  me: loadJson(ME_KEY, null),
  client: null,
  connected: false,
  users: new Map(),      // usernameLower -> { username, usernameLower, displayName, createdAt }
  presence: new Map(),   // usernameLower -> { online, lastSeen }
  events: [],            // { id, text, at }
  messagesByPeer: loadJson(MSGS_KEY, {}),
  unreadByPeer: new Map(),
  activePeer: null,
  typingPeers: new Set(),
  typingTimer: null,
  adminUnlocked: false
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
  messageInput: document.getElementById('message-input'),
  mediaInput: document.getElementById('media-input'),
  attachBtn: document.getElementById('attach-btn'),
  authLogoTrigger: document.getElementById('auth-logo-trigger'),
  adminModal: document.getElementById('admin-modal'),
  closeAdminBtn: document.getElementById('close-admin-btn'),
  adminPinView: document.getElementById('admin-pin-view'),
  adminPinForm: document.getElementById('admin-pin-form'),
  adminPinInput: document.getElementById('admin-pin-input'),
  adminPinError: document.getElementById('admin-pin-error'),
  adminDashboardView: document.getElementById('admin-dashboard-view'),
  statTotalUsers: document.getElementById('stat-total-users'),
  statOnlineUsers: document.getElementById('stat-online-users'),
  statEventsCount: document.getElementById('stat-events-count'),
  adminUsersList: document.getElementById('admin-users-list'),
  adminEventsList: document.getElementById('admin-events-list')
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

function publishEvent(text) {
  if (!state.client || !state.connected) return;
  const ev = {
    id: `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    text,
    at: Date.now()
  };
  state.client.publish(`${NS}/events`, JSON.stringify(ev), { qos: 1 });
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
    client.subscribe(`${NS}/events`, { qos: 1 });

    setTimeout(() => updateUsernameHint(), 900);

    if (state.me) {
      client.subscribe(`${NS}/inbox/${state.me.usernameLower}`, { qos: 1 });
      client.publish(
        `${NS}/presence/${state.me.usernameLower}`,
        JSON.stringify({ online: true, lastSeen: Date.now() }),
        { qos: 1, retain: true }
      );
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
    const rawStr = payloadBuf.toString();

    if (topic.startsWith(`${NS}/users/`)) {
      const unameLower = topic.slice(`${NS}/users/`.length);
      let data = null;
      if (rawStr) {
        try { data = JSON.parse(rawStr); } catch {}
      }
      if (!rawStr || data?.deleted) {
        // حذف حساب کاربری
        state.users.delete(unameLower);
        state.presence.delete(unameLower);
        if (!els.searchSection.hidden) renderSearchResults(els.searchInput.value.trim());
        renderConversations();
        renderAdminDashboard();
        updateUsernameHint();
        return;
      }
      if (data?.username) {
        state.users.set(unameLower, {
          username: data.username,
          usernameLower: unameLower,
          displayName: data.displayName || data.username,
          createdAt: data.createdAt || Date.now()
        });
        if (!els.searchSection.hidden) renderSearchResults(els.searchInput.value.trim());
        renderConversations();
        renderAdminDashboard();
      }
      return;
    }

    if (topic.startsWith(`${NS}/presence/`)) {
      const unameLower = topic.slice(`${NS}/presence/`.length);
      if (!rawStr) {
        state.presence.delete(unameLower);
      } else {
        try {
          const data = JSON.parse(rawStr);
          state.presence.set(unameLower, {
            online: Boolean(data?.online),
            lastSeen: data?.lastSeen || Date.now()
          });
        } catch {}
      }
      if (state.activePeer?.usernameLower === unameLower) updatePeerHeader();
      if (!els.searchSection.hidden) renderSearchResults(els.searchInput.value.trim());
      renderConversations();
      renderAdminDashboard();
      return;
    }

    if (topic === `${NS}/events`) {
      try {
        const ev = JSON.parse(rawStr);
        if (ev?.id && !state.events.some((x) => x.id === ev.id)) {
          state.events.unshift(ev);
          if (state.events.length > 60) state.events.length = 60;
          renderAdminDashboard();
        }
      } catch {}
      return;
    }

    if (state.me && topic === `${NS}/inbox/${state.me.usernameLower}`) {
      try {
        handleIncomingInbox(JSON.parse(rawStr));
      } catch {}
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
        text: data.text || '',
        mediaType: data.mediaType || null,
        mediaData: data.mediaData || null,
        fileName: data.fileName || '',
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
    if (data.isTyping) state.typingPeers.add(peerLower);
    else state.typingPeers.delete(peerLower);
    if (state.activePeer?.usernameLower === peerLower) updatePeerHeader();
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
      if (state.activePeer?.usernameLower === peerLower) renderMessages();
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
  publishEvent(`کاربر جدید وارد شد: @${username}`);

  connectMqtt();
  enterChat();
});

function publishAsync(topic, payload, options = { qos: 1 }) {
  return new Promise((resolve) => {
    if (!state.client || !state.connected) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => resolve(false), 2500);
    state.client.publish(topic, payload, options, (err) => {
      clearTimeout(timer);
      resolve(!err);
    });
  });
}

// خروج و حذف کامل اکانت قبلی
els.logoutBtn.addEventListener('click', async () => {
  const oldUser = state.me;
  els.logoutBtn.disabled = true;

  try {
    if (state.client && state.connected && oldUser) {
      await Promise.all([
        publishAsync(`${NS}/users/${oldUser.usernameLower}`, JSON.stringify({ deleted: true, deletedAt: Date.now() }), { qos: 1, retain: true }),
        publishAsync(`${NS}/presence/${oldUser.usernameLower}`, JSON.stringify({ online: false, deleted: true }), { qos: 1, retain: true })
      ]);
      publishEvent(`حساب کاربری خارج و حذف شد: @${oldUser.username}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally {
    els.logoutBtn.disabled = false;
  }

  if (oldUser) {
    state.users.delete(oldUser.usernameLower);
    state.presence.delete(oldUser.usernameLower);
  }
  localStorage.removeItem(ME_KEY);
  localStorage.removeItem(MSGS_KEY);
  state.me = null;
  state.activePeer = null;
  state.messagesByPeer = {};
  state.unreadByPeer.clear();
  els.registerForm.reset();
  els.usernameStatus.textContent = '';
  els.chatScreen.hidden = true;
  els.authScreen.hidden = false;
  connectMqtt();
});

els.searchInput.addEventListener('input', () => {
  const q = els.searchInput.value.trim();
  if (!q) {
    els.searchSection.hidden = true;
    els.searchResults.innerHTML = '';
    return;
  }
  els.searchSection.hidden = false;
  renderSearchResults(q);
});

function renderSearchResults(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) {
    els.searchSection.hidden = true;
    els.searchResults.innerHTML = '';
    return;
  }
  const list = [];
  for (const u of state.users.values()) {
    if (u.usernameLower === state.me?.usernameLower) continue;
    if (u.usernameLower.includes(q)) {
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

function previewText(m) {
  if (!m) return '';
  if (m.mediaType === 'image') return '📷 تصویر';
  if (m.mediaType === 'audio') return '🎵 پیام صوتی';
  if (m.mediaType === 'video') return '🎬 ویدیو';
  return m.text || '';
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
    btn.querySelector('.user-item-preview').textContent = previewText(last);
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

    if (m.mediaType === 'image' && m.mediaData) {
      const img = document.createElement('img');
      img.src = m.mediaData;
      img.className = 'msg-media';
      img.alt = m.fileName || 'image';
      bubble.appendChild(img);
    } else if (m.mediaType === 'audio' && m.mediaData) {
      const audio = document.createElement('audio');
      audio.src = m.mediaData;
      audio.controls = true;
      audio.className = 'msg-audio';
      bubble.appendChild(audio);
    } else if (m.mediaType === 'video' && m.mediaData) {
      const video = document.createElement('video');
      video.src = m.mediaData;
      video.controls = true;
      video.playsInline = true;
      video.className = 'msg-media';
      bubble.appendChild(video);
    }

    if (m.text) {
      const txt = document.createElement('div');
      txt.textContent = m.text;
      bubble.appendChild(txt);
    }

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

els.attachBtn.addEventListener('click', () => {
  els.mediaInput.value = '';
  els.mediaInput.click();
});

function compressImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const maxSide = 1024;
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          if (width > height) {
            height = Math.round((height * maxSide) / width);
            width = maxSide;
          } else {
            width = Math.round((width * maxSide) / height);
            height = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.78));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

els.mediaInput.addEventListener('change', async () => {
  const file = els.mediaInput.files?.[0];
  if (!file || !state.activePeer) return;

  let mediaType = null;
  if (file.type.startsWith('image/')) mediaType = 'image';
  else if (file.type.startsWith('audio/')) mediaType = 'audio';
  else if (file.type.startsWith('video/')) mediaType = 'video';

  if (!mediaType) {
    alert('لطفاً فقط فایل عکس، صوت یا ویدیو انتخاب کنید.');
    return;
  }

  if (mediaType !== 'image' && file.size > MAX_MEDIA_BYTES) {
    alert('حجم فایل صوتی یا ویدیویی نباید بیشتر از ۴ مگابایت باشد.');
    return;
  }

  try {
    const mediaData = mediaType === 'image' ? await compressImage(file) : await readAsDataUrl(file);
    sendChatPayload({
      text: els.messageInput.value.trim(),
      mediaType,
      mediaData,
      fileName: file.name
    });
    els.messageInput.value = '';
  } catch {
    alert('خطا در خواندن فایل انتخاب‌شده.');
  }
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

function sendChatPayload({ text = '', mediaType = null, mediaData = null, fileName = '' }) {
  if (!state.activePeer) return;
  const peerLower = state.activePeer.usernameLower;
  const msgId = `${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  const now = Date.now();

  const list = state.messagesByPeer[peerLower] || [];
  list.push({
    id: msgId,
    sender: state.me.usernameLower,
    receiver: peerLower,
    text,
    mediaType,
    mediaData,
    fileName,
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
        mediaType,
        mediaData,
        fileName,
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

  renderMessages();
  renderConversations();
}

els.messageForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = els.messageInput.value.trim();
  if (!text || !state.activePeer) return;
  sendChatPayload({ text });
  els.messageInput.value = '';
});

// پنل مدیریت سازنده
function openAdminModal() {
  els.adminModal.hidden = false;
  els.adminPinError.hidden = true;
  if (state.adminUnlocked) {
    els.adminPinView.hidden = true;
    els.adminDashboardView.hidden = false;
    renderAdminDashboard();
  } else {
    els.adminPinView.hidden = false;
    els.adminDashboardView.hidden = true;
    els.adminPinInput.value = '';
    els.adminPinInput.focus();
  }
}

function attachFiveTapAdmin(el) {
  if (!el) return;
  let taps = 0;
  let resetTimer = null;
  el.addEventListener('click', () => {
    taps += 1;
    clearTimeout(resetTimer);
    if (taps >= 5) {
      taps = 0;
      openAdminModal();
      return;
    }
    resetTimer = setTimeout(() => { taps = 0; }, 1400);
  });
}

attachFiveTapAdmin(els.authLogoTrigger);
attachFiveTapAdmin(els.meAvatar);
els.closeAdminBtn.addEventListener('click', () => {
  els.adminModal.hidden = true;
});

els.adminPinForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (els.adminPinInput.value.trim() === ADMIN_PIN) {
    state.adminUnlocked = true;
    els.adminPinView.hidden = true;
    els.adminDashboardView.hidden = false;
    renderAdminDashboard();
  } else {
    els.adminPinError.textContent = 'رمز مدیریت اشتباه است.';
    els.adminPinError.hidden = false;
  }
});

function renderAdminDashboard() {
  if (!state.adminUnlocked || els.adminModal.hidden) return;
  const users = Array.from(state.users.values()).sort((a, b) => b.createdAt - a.createdAt);
  const onlineCount = users.filter((u) => isOnline(u.usernameLower)).length;

  els.statTotalUsers.textContent = users.length.toLocaleString('fa-IR');
  els.statOnlineUsers.textContent = onlineCount.toLocaleString('fa-IR');
  els.statEventsCount.textContent = state.events.length.toLocaleString('fa-IR');

  els.adminUsersList.innerHTML = '';
  if (!users.length) {
    els.adminUsersList.innerHTML = '<div class="empty-hint">هیچ کاربری ثبت نشده است.</div>';
  } else {
    for (const u of users) {
      const online = isOnline(u.usernameLower);
      const row = document.createElement('div');
      row.className = 'admin-row';
      row.innerHTML = `
        <div>
          <strong></strong>
          <div class="admin-row-meta">@${u.username} • ${online ? 'آنلاین' : 'آفلاین'} • ورود: ${formatTime(u.createdAt)}</div>
        </div>
        <button type="button" class="btn-danger-ghost">حذف</button>
      `;
      row.querySelector('strong').textContent = u.displayName;
      row.querySelector('button').addEventListener('click', () => {
        if (state.client && state.connected) {
          state.client.publish(`${NS}/users/${u.usernameLower}`, JSON.stringify({ deleted: true, deletedAt: Date.now() }), { qos: 1, retain: true });
          state.client.publish(`${NS}/presence/${u.usernameLower}`, JSON.stringify({ online: false, deleted: true }), { qos: 1, retain: true });
          publishEvent(`حساب @${u.username} توسط مدیر حذف شد`);
        }
      });
      els.adminUsersList.appendChild(row);
    }
  }

  els.adminEventsList.innerHTML = '';
  if (!state.events.length) {
    els.adminEventsList.innerHTML = '<div class="empty-hint">هنوز رویدادی ثبت نشده است.</div>';
  } else {
    for (const ev of state.events) {
      const row = document.createElement('div');
      row.className = 'admin-row';
      const txt = document.createElement('span');
      txt.textContent = ev.text;
      const tm = document.createElement('span');
      tm.className = 'admin-row-meta';
      tm.textContent = formatTime(ev.at);
      row.appendChild(txt);
      row.appendChild(tm);
      els.adminEventsList.appendChild(row);
    }
  }
}

function enterChat() {
  els.authScreen.hidden = true;
  els.chatScreen.hidden = false;
  els.meAvatar.textContent = initials(state.me.displayName);
  els.meAvatar.classList.add('online');
  els.meDisplayName.textContent = state.me.displayName;
  els.meUsername.textContent = `@${state.me.username}`;
  renderConversations();
}

connectMqtt();
if (state.me) {
  enterChat();
} else {
  els.authScreen.hidden = false;
  els.chatScreen.hidden = true;
}
