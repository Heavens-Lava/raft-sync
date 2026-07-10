// Integration test: two real WebSocket servers/clients on localhost,
// two real PersonalDevice instances, real setInterval-driven ticks.
// Proves the transport + reconcile-over-the-wire protocol actually works
// across process-boundary-shaped connections, not just in-memory objects.
//
// Deliberately does NOT exercise mDNS discovery here — multicast on
// loopback is flaky in sandboxed/CI environments, and discovery is just
// "find host:port," which is orthogonal to whether the transport and wire
// reconciliation protocol are correct. connectTo() is called directly
// with known ports instead.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PersonalDevice } from '../src/personalDevice.js';
import { WsTransport } from '../src/wsTransport.js';

function freePort() {
  // Ports in the ephemeral-ish range, offset randomly per test run to
  // reduce collision chance if tests ever run concurrently.
  return 45000 + Math.floor(Math.random() * 5000);
}

function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function wireDevice(id, port, peerId, { reconcileOnConnect = true } = {}) {
  const transport = new WsTransport(id, port);
  const device = new PersonalDevice(id, [peerId], transport, { offlineThresholdMs: 100000 });

  transport.on('message', (fromId, message) => {
    if (message.type === 'ReconcileRequest') {
      const { merged } = device.applyRemoteLog(message.localLog);
      transport.send(fromId, { type: 'ReconcileResponse', localLog: device.localLog });
      return;
    }
    if (message.type === 'ReconcileResponse') {
      device.applyRemoteLog(message.localLog);
      return;
    }
    device.receive(message);
  });

  transport.on('peerConnected', (fromId) => {
    device._notePeerContact();
    if (reconcileOnConnect && device.localLog.length > 0) {
      transport.send(fromId, { type: 'ReconcileRequest', localLog: device.localLog });
    }
  });

  const interval = setInterval(() => device.tick(50), 50);

  return { device, transport, stop: () => { clearInterval(interval); transport.close(); } };
}

test('two real WebSocket-connected devices reconcile divergent local writes over the wire', async () => {
  const portA = freePort();
  const portB = freePort();

  const a = wireDevice('device-a', portA, 'device-b');
  const b = wireDevice('device-b', portB, 'device-a');

  try {
    // Both devices write to the same logical key while "apart" (no connection yet).
    a.device.write({ key: 'transaction:1', value: 'coffee $4', __timestamp: 10 });
    b.device.write({ key: 'transaction:1', value: 'coffee $4.50 (corrected)', __timestamp: 25 });
    b.device.write({ key: 'transaction:2', value: 'groceries $50', __timestamp: 30 });

    assert.equal(a.device.localLog.length, 1);
    assert.equal(b.device.localLog.length, 2);

    // Now actually connect over real sockets.
    a.transport.connectTo('device-b', '127.0.0.1', portB);

    await waitFor(() => a.device.localLog.length === 2 && b.device.localLog.length === 2);

    const aByKey = Object.fromEntries(a.device.localLog.map((e) => [e.command.key, e.command.value]));
    const bByKey = Object.fromEntries(b.device.localLog.map((e) => [e.command.key, e.command.value]));

    assert.deepEqual(aByKey, bByKey, 'both real processes-worth of devices should converge to the same merged log');
    assert.equal(aByKey['transaction:1'], 'coffee $4.50 (corrected)', 'later timestamp should win over the real wire');
    assert.equal(aByKey['transaction:2'], 'groceries $50');
  } finally {
    a.stop();
    b.stop();
  }
});

test('a device with no pending local writes just needs a live connection, no reconciliation required', async () => {
  const portA = freePort();
  const portB = freePort();

  const a = wireDevice('device-a', portA, 'device-b');
  const b = wireDevice('device-b', portB, 'device-a');

  try {
    a.transport.connectTo('device-b', '127.0.0.1', portB);
    await waitFor(() => a.transport.isReachable('device-b') && b.transport.isReachable('device-a'));

    assert.equal(a.device.localLog.length, 0);
    assert.equal(b.device.localLog.length, 0);
  } finally {
    a.stop();
    b.stop();
  }
});
