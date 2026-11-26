import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = process.env.CHAT_DB_PATH || join(DATA_DIR, 'chat.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_lower TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(username_lower);
  CREATE INDEX IF NOT EXISTS idx_users_token ON users(token);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    sender_id TEXT NOT NULL,
    receiver_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    FOREIGN KEY (sender_id) REFERENCES users(id),
    FOREIGN KEY (receiver_id) REFERENCES users(id)
  );

  CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_receiver_unread ON messages(receiver_id, read_at);
`);

const stmts = {
  findByUsernameLower: db.prepare('SELECT id, username, display_name, created_at, last_seen FROM users WHERE username_lower = ?'),
  findByToken: db.prepare('SELECT id, username, display_name, created_at, last_seen FROM users WHERE token = ?'),
  findById: db.prepare('SELECT id, username, display_name, created_at, last_seen FROM users WHERE id = ?'),
  insertUser: db.prepare(`
    INSERT INTO users (id, username, username_lower, display_name, token, created_at, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `),
  updateLastSeen: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),
  searchUsers: db.prepare(`
    SELECT id, username, display_name, last_seen
    FROM users
    WHERE id != ? AND (username_lower LIKE ? OR LOWER(display_name) LIKE ?)
    ORDER BY username_lower ASC
    LIMIT 25
  `),
  listOtherUsers: db.prepare(`
    SELECT id, username, display_name, last_seen
    FROM users
    WHERE id != ?
    ORDER BY last_seen DESC
    LIMIT 25
  `),
  insertMessage: db.prepare(`
    INSERT INTO messages (id, sender_id, receiver_id, text, created_at, read_at)
    VALUES (?, ?, ?, ?, ?, NULL)
  `),
  getMessagesBetween: db.prepare(`
    SELECT id, sender_id, receiver_id, text, created_at, read_at
    FROM messages
    WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)
    ORDER BY created_at ASC
    LIMIT 200
  `),
  markMessagesRead: db.prepare(`
    UPDATE messages
    SET read_at = ?
    WHERE sender_id = ? AND receiver_id = ? AND read_at IS NULL
  `),
  getConversations: db.prepare(`
    SELECT
      u.id,
      u.username,
      u.display_name,
      u.last_seen,
      m.text AS last_message_text,
      m.created_at AS last_message_at,
      m.sender_id AS last_message_sender_id,
      (
        SELECT COUNT(*)
        FROM messages unread
        WHERE unread.sender_id = u.id AND unread.receiver_id = ? AND unread.read_at IS NULL
      ) AS unread_count
    FROM users u
    JOIN messages m ON m.id = (
      SELECT m2.id
      FROM messages m2
      WHERE (m2.sender_id = ? AND m2.receiver_id = u.id)
         OR (m2.sender_id = u.id AND m2.receiver_id = ?)
      ORDER BY m2.created_at DESC
      LIMIT 1
    )
    WHERE u.id != ?
    ORDER BY m.created_at DESC
  `)
};

export function isUsernameAvailable(username) {
  const normalized = String(username || '').trim().toLowerCase();
  if (!normalized) return false;
  return !stmts.findByUsernameLower.get(normalized);
}

export function createUser({ username, displayName }) {
  const cleanUsername = String(username || '').trim();
  const normalized = cleanUsername.toLowerCase();
  const cleanDisplay = String(displayName || '').trim() || cleanUsername;
  const now = Date.now();
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');

  stmts.insertUser.run(id, cleanUsername, normalized, cleanDisplay, token, now, now);

  return {
    user: {
      id,
      username: cleanUsername,
      displayName: cleanDisplay,
      createdAt: now,
      lastSeen: now
    },
    token
  };
}

export function getUserByToken(token) {
  if (!token) return null;
  const row = stmts.findByToken.get(token);
  return row ? mapUser(row) : null;
}

export function getUserById(id) {
  const row = stmts.findById.get(id);
  return row ? mapUser(row) : null;
}

export function touchUser(id) {
  stmts.updateLastSeen.run(Date.now(), id);
}

export function searchUsers(currentUserId, query) {
  const q = String(query || '').trim().toLowerCase();
  const rows = q
    ? stmts.searchUsers.all(currentUserId, `%${q}%`, `%${q}%`)
    : stmts.listOtherUsers.all(currentUserId);
  return rows.map(mapUser);
}

export function saveMessage({ senderId, receiverId, text }) {
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  stmts.insertMessage.run(id, senderId, receiverId, text, createdAt);
  return {
    id,
    senderId,
    receiverId,
    text,
    createdAt,
    readAt: null
  };
}

export function getConversationMessages(userA, userB) {
  return stmts.getMessagesBetween.all(userA, userB, userB, userA).map((row) => ({
    id: row.id,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    text: row.text,
    createdAt: row.created_at,
    readAt: row.read_at
  }));
}

export function markConversationRead(peerId, currentUserId) {
  const now = Date.now();
  const result = stmts.markMessagesRead.run(now, peerId, currentUserId);
  return { changes: result.changes, readAt: now };
}

export function getConversations(currentUserId) {
  return stmts.getConversations.all(currentUserId, currentUserId, currentUserId, currentUserId).map((row) => ({
    peer: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      lastSeen: row.last_seen
    },
    lastMessage: {
      text: row.last_message_text,
      createdAt: row.last_message_at,
      senderId: row.last_message_sender_id
    },
    unreadCount: row.unread_count
  }));
}

function mapUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    createdAt: row.created_at,
    lastSeen: row.last_seen
  };
}
