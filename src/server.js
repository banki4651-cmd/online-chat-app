import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import {
  createUser,
  getConversationMessages,
  getConversations,
  getUserById,
  getUserByToken,
  isUsernameAvailable,
  markConversationRead,
  saveMessage,
  searchUsers,
  touchUser
} from './db.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');
const USERNAME_REGEX = /^[a-zA-Z0-9_.-]{3,24}$/;

export function createChatApp() {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  // Map<userId, Set<WebSocket>>
  const onlineSockets = new Map();

  app.use(express.json({ limit: '64kb' }));
  app.use(express.static(PUBLIC_DIR));

  function isUserOnline(userId) {
    const sockets = onlineSockets.get(userId);
    return Boolean(sockets && sockets.size > 0);
  }

  function sendToUser(userId, payload) {
    const sockets = onlineSockets.get(userId);
    if (!sockets) return;
    const data = JSON.stringify(payload);
    for (const ws of sockets) {
      if (ws.readyState === 1) {
        ws.send(data);
      }
    }
  }

  function broadcastPresence(userId, online) {
    const data = JSON.stringify({
      type: 'user_status',
      userId,
      online,
      lastSeen: Date.now()
    });
    for (const sockets of onlineSockets.values()) {
      for (const ws of sockets) {
        if (ws.readyState === 1) {
          ws.send(data);
        }
      }
    }
  }

  function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const user = getUserByToken(token);
    if (!user) {
      return res.status(401).json({ error: 'نشست کاربری معتبر نیست. لطفاً دوباره وارد شوید.' });
    }
    req.user = user;
    next();
  }

  function validateUsername(raw) {
    const username = String(raw || '').trim();
    if (!USERNAME_REGEX.test(username)) {
      return {
        ok: false,
        error: 'نام کاربری باید بین ۳ تا ۲۴ کاراکتر و فقط شامل حروف انگلیسی، اعداد، نقطه، خط تیره یا زیرخط (_) باشد.'
      };
    }
    return { ok: true, username };
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/check-username', (req, res) => {
    const check = validateUsername(req.query.username);
    if (!check.ok) {
      return res.json({ available: false, valid: false, message: check.error });
    }
    const available = isUsernameAvailable(check.username);
    res.json({
      available,
      valid: true,
      message: available
        ? 'این نام کاربری آزاد است'
        : 'این نام کاربری قبلاً انتخاب شده است'
    });
  });

  app.post('/api/register', (req, res) => {
    const check = validateUsername(req.body?.username);
    if (!check.ok) {
      return res.status(400).json({ error: check.error });
    }

    const displayName = String(req.body?.displayName || '').trim();
    if (displayName.length > 40) {
      return res.status(400).json({ error: 'نام نمایشی نباید بیشتر از ۴۰ کاراکتر باشد.' });
    }

    if (!isUsernameAvailable(check.username)) {
      return res.status(409).json({
        error: 'این نام کاربری قبلاً توسط کاربر دیگری انتخاب شده است. لطفاً نام کاربری دیگری وارد کنید.'
      });
    }

    try {
      const result = createUser({ username: check.username, displayName });
      res.status(201).json(result);
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) {
        return res.status(409).json({
          error: 'این نام کاربری قبلاً توسط کاربر دیگری انتخاب شده است. لطفاً نام کاربری دیگری وارد کنید.'
        });
      }
      res.status(500).json({ error: 'خطای داخلی سرور هنگام ثبت نام کاربری.' });
    }
  });

  app.get('/api/me', requireAuth, (req, res) => {
    res.json({
      user: {
        ...req.user,
        online: isUserOnline(req.user.id)
      }
    });
  });

  app.get('/api/users/search', requireAuth, (req, res) => {
    const q = String(req.query.q || '').trim();
    const users = searchUsers(req.user.id, q).map((u) => ({
      ...u,
      online: isUserOnline(u.id)
    }));
    res.json({ users });
  });

  app.get('/api/conversations', requireAuth, (req, res) => {
    const conversations = getConversations(req.user.id).map((conv) => ({
      ...conv,
      peer: {
        ...conv.peer,
        online: isUserOnline(conv.peer.id)
      }
    }));
    res.json({ conversations });
  });

  app.get('/api/messages/:peerId', requireAuth, (req, res) => {
    const peer = getUserById(req.params.peerId);
    if (!peer) {
      return res.status(404).json({ error: 'کاربر مورد نظر یافت نشد.' });
    }

    const { changes, readAt } = markConversationRead(peer.id, req.user.id);
    if (changes > 0) {
      sendToUser(peer.id, {
        type: 'messages_read',
        byUserId: req.user.id,
        readAt
      });
    }

    const messages = getConversationMessages(req.user.id, peer.id);
    res.json({
      peer: {
        ...peer,
        online: isUserOnline(peer.id)
      },
      messages
    });
  });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const token = url.searchParams.get('token') || '';
    const user = getUserByToken(token);

    if (!user) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    const wasOnline = isUserOnline(user.id);
    if (!onlineSockets.has(user.id)) {
      onlineSockets.set(user.id, new Set());
    }
    onlineSockets.get(user.id).add(ws);
    touchUser(user.id);

    if (!wasOnline) {
      broadcastPresence(user.id, true);
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }

      if (msg.type === 'send_message') {
        const toUserId = String(msg.toUserId || '').trim();
        const text = String(msg.text || '').trim();
        if (!toUserId || !text || text.length > 2000) return;
        if (toUserId === user.id) return;

        const target = getUserById(toUserId);
        if (!target) return;

        const saved = saveMessage({
          senderId: user.id,
          receiverId: toUserId,
          text
        });

        const payload = {
          type: 'new_message',
          message: saved,
          sender: {
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            online: true
          },
          clientMsgId: msg.clientMsgId || null
        };

        sendToUser(user.id, payload);
        sendToUser(toUserId, payload);
      } else if (msg.type === 'typing') {
        const toUserId = String(msg.toUserId || '').trim();
        if (!toUserId) return;
        sendToUser(toUserId, {
          type: 'typing',
          fromUserId: user.id,
          isTyping: Boolean(msg.isTyping)
        });
      } else if (msg.type === 'mark_read') {
        const peerId = String(msg.peerId || '').trim();
        if (!peerId) return;
        const { changes, readAt } = markConversationRead(peerId, user.id);
        if (changes > 0) {
          sendToUser(peerId, {
            type: 'messages_read',
            byUserId: user.id,
            readAt
          });
        }
      }
    });

    ws.on('close', () => {
      const sockets = onlineSockets.get(user.id);
      if (sockets) {
        sockets.delete(ws);
        if (sockets.size === 0) {
          onlineSockets.delete(user.id);
          touchUser(user.id);
          broadcastPresence(user.id, false);
        }
      }
    });
  });

  return { app, server, wss };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const { server } = createChatApp();
  server.listen(port, '0.0.0.0', () => {
    console.log(`Online Chat Server listening on http://localhost:${port}`);
  });
}
