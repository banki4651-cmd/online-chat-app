import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const tempDir = mkdtempSync(join(tmpdir(), 'chat-test-'));
process.env.CHAT_DB_PATH = join(tempDir, 'test.db');

const { createChatApp } = await import('../src/server.js');

let server;
let baseUrl;
let wsBaseUrl;

test.before(async () => {
  const appObj = createChatApp();
  server = appObj.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  rmSync(tempDir, { recursive: true, force: true });
});

test('unique username registration, duplicate rejection, search, and real-time messaging', async () => {
  // 1. Register user 1
  const res1 = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Ali_99', displayName: 'علی' })
  });
  assert.equal(res1.status, 201);
  const u1 = await res1.json();
  assert.equal(u1.user.username, 'Ali_99');
  assert.ok(u1.token);

  // 2. Duplicate username (case-insensitive) must be rejected with 409
  const resDup = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ali_99', displayName: 'علی دوم' })
  });
  assert.equal(resDup.status, 409);

  // 3. Check username availability endpoint
  const chkTaken = await fetch(`${baseUrl}/api/check-username?username=ALI_99`).then((r) => r.json());
  assert.equal(chkTaken.available, false);
  const chkFree = await fetch(`${baseUrl}/api/check-username?username=sara_22`).then((r) => r.json());
  assert.equal(chkFree.available, true);

  // 4. Register user 2
  const res2 = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'sara_22', displayName: 'سارا' })
  });
  assert.equal(res2.status, 201);
  const u2 = await res2.json();

  // 5. User 1 searches for "sara"
  const searchRes = await fetch(`${baseUrl}/api/users/search?q=sara`, {
    headers: { Authorization: `Bearer ${u1.token}` }
  }).then((r) => r.json());
  assert.equal(searchRes.users.length, 1);
  assert.equal(searchRes.users[0].username, 'sara_22');

  // 6. Real-time messaging over WebSocket
  const ws1 = new WebSocket(`${wsBaseUrl}/ws?token=${u1.token}`);
  const ws2 = new WebSocket(`${wsBaseUrl}/ws?token=${u2.token}`);

  await Promise.all([
    new Promise((resolve) => ws1.once('open', resolve)),
    new Promise((resolve) => ws2.once('open', resolve))
  ]);

  const receivedByUser2 = new Promise((resolve) => {
    ws2.on('message', (raw) => {
      const data = JSON.parse(String(raw));
      if (data.type === 'new_message') resolve(data.message);
    });
  });

  ws1.send(JSON.stringify({
    type: 'send_message',
    toUserId: u2.user.id,
    text: 'سلام سارا!'
  }));

  const msg = await receivedByUser2;
  assert.equal(msg.text, 'سلام سارا!');
  assert.equal(msg.senderId, u1.user.id);
  assert.equal(msg.receiverId, u2.user.id);

  // 7. Message history & conversations endpoint
  const history = await fetch(`${baseUrl}/api/messages/${u1.user.id}`, {
    headers: { Authorization: `Bearer ${u2.token}` }
  }).then((r) => r.json());
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].text, 'سلام سارا!');

  ws1.close();
  ws2.close();
});
