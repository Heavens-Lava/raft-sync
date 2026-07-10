// Integration test for the browser-facing API (src/appServer.js): a real
// WebSocket client (standing in for openfinance's browser-side adapter)
// connects, writes a command, and receives pushed state — then a second
// simulated device reconciles in and the first client must see the
// merged state without asking for it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { PersonalDevice } from '../src/personalDevice.js';
import { startAppServer } from '../src/appServer.js';

function freePort() {
  return 46000 + Math.floor(Math.random() * 5000);
}

class NullTransport {
  send() {}
}

// appServer.js pushes the initial 'state' message synchronously as soon
// as the server sees the connection — which can race a naive
// connect-then-listen client: the server-side push and the client's
// 'open' event resolving are on different ticks, so a message can arrive
// with no listener attached yet and be lost forever (ws does not buffer
// past events for listeners added later). Queue every message from the
// moment the socket is constructed, before 'open' even fires, so nothing
// sent immediately on connect can be missed.
function connectClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}`);
    const queue = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString());
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    });

    ws.next = () =>
      new Promise((resolveNext) => {
        if (queue.length) resolveNext(queue.shift());
        else waiters.push(resolveNext);
      });

    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

test('a browser-shaped WS client can write a command and get it echoed back as state', async () => {
  const device = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100000 });
  const port = freePort();
  const server = startAppServer(device, port, { onLog: () => {} });

  try {
    const client = await connectClient(port);
    const initial = await client.next(); // sent immediately on connect
    assert.deepEqual(initial, { type: 'state', entries: [] });

    client.send(JSON.stringify({ type: 'write', command: { key: 'catOverride:tx1', value: 'Groceries' } }));

    // device.write() fires onApply synchronously, which broadcasts state
    // *before* the handler gets to send writeAck — so state arrives first.
    const pushed = await client.next();
    assert.equal(pushed.type, 'state');
    assert.equal(pushed.entries.length, 1);
    assert.equal(pushed.entries[0].key, 'catOverride:tx1');
    assert.equal(pushed.entries[0].value, 'Groceries');

    const ack = await client.next();
    assert.equal(ack.type, 'writeAck');
    assert.equal(ack.key, 'catOverride:tx1');

    client.close();
  } finally {
    await server.close();
  }
});

test('reconciling in a remote log pushes fresh state to connected app clients without them asking', async () => {
  const device = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100000 });
  const port = freePort();
  const server = startAppServer(device, port, { onLog: () => {} });

  try {
    const client = await connectClient(port);
    await client.next(); // initial empty state

    const remoteLog = [
      { epoch: 1, seq: 1, deviceId: 'desktop', command: { key: 'catOverride:tx2', value: 'Dining' }, timestamp: 50 },
    ];
    device.applyRemoteLog(remoteLog);

    const pushed = await client.next();
    assert.equal(pushed.type, 'state');
    assert.equal(pushed.entries.length, 1);
    assert.equal(pushed.entries[0].key, 'catOverride:tx2');
    assert.equal(pushed.entries[0].value, 'Dining');

    client.close();
  } finally {
    await server.close();
  }
});
