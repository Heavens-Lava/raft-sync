import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PersonalDevice, ConnectionState } from '../src/personalDevice.js';

class NullTransport {
  send() {}
}

test('a device with no reachable peers starts and stays self-leader, and writes always succeed', () => {
  const device = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });

  assert.equal(device.state, ConnectionState.SELF_LEADER);

  const result = device.write({ key: 'x', value: 1 });
  assert.equal(result.accepted, true);
  assert.equal(result.source, 'local');
  assert.equal(device.localLog.length, 1);
});

test('two devices that never contact each other each keep independent local logs', () => {
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  const desktop = new PersonalDevice('desktop', ['laptop'], new NullTransport(), { offlineThresholdMs: 100 });

  laptop.write({ key: 'x', value: 1, __timestamp: 10 });
  desktop.write({ key: 'y', value: 2, __timestamp: 20 });

  assert.equal(laptop.localLog.length, 1);
  assert.equal(desktop.localLog.length, 1);
});

test('reconcile merges non-conflicting entries from both devices with no conflicts reported', () => {
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  const desktop = new PersonalDevice('desktop', ['laptop'], new NullTransport(), { offlineThresholdMs: 100 });

  laptop.write({ key: 'transaction:1', value: 'coffee $4', __timestamp: 10 });
  desktop.write({ key: 'transaction:2', value: 'groceries $50', __timestamp: 20 });

  const { merged, conflicts } = laptop.reconcile(desktop);

  assert.equal(conflicts.length, 0);
  assert.equal(merged.length, 2);
  assert.deepEqual(laptop.localLog, desktop.localLog, 'both devices must converge to the same merged log');

  const keys = merged.map((e) => e.command.key).sort();
  assert.deepEqual(keys, ['transaction:1', 'transaction:2']);
});

test('reconcile resolves same-key conflicts via last-writer-wins by timestamp', () => {
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  const desktop = new PersonalDevice('desktop', ['laptop'], new NullTransport(), { offlineThresholdMs: 100 });

  // Same logical transaction edited on both devices while apart.
  laptop.write({ key: 'transaction:1', value: 'coffee $4', __timestamp: 10 });
  desktop.write({ key: 'transaction:1', value: 'coffee $4.50 (corrected)', __timestamp: 25 });

  const conflictsSeen = [];
  laptop.onConflict = (winner, loser) => conflictsSeen.push({ winner, loser });

  const { merged, conflicts } = laptop.reconcile(desktop);

  assert.equal(merged.length, 1, 'only one entry should survive for the conflicting key');
  assert.equal(merged[0].command.value, 'coffee $4.50 (corrected)', 'later timestamp should win');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].winner.command.value, 'coffee $4.50 (corrected)');
  assert.equal(conflicts[0].loser.command.value, 'coffee $4');
  assert.equal(conflictsSeen.length, 1, 'onConflict callback should fire for the discarded entry');

  assert.deepEqual(laptop.localLog, desktop.localLog, 'both devices converge after conflict resolution');
});

test('applyRemoteLog merges a log received over the wire without needing a live peer object', () => {
  // Simulates what runDevice.js does: a remote peer's localLog arrives as
  // plain JSON in a ReconcileRequest/Response message, not as a live
  // PersonalDevice instance.
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  laptop.write({ key: 'transaction:1', value: 'coffee $4', __timestamp: 10 });

  const remoteLogFromDesktop = [
    { epoch: 1, seq: 1, deviceId: 'desktop', command: { key: 'transaction:1', value: 'coffee $4.50 (corrected)' }, timestamp: 25 },
    { epoch: 1, seq: 2, deviceId: 'desktop', command: { key: 'transaction:2', value: 'groceries $50' }, timestamp: 30 },
  ];

  const { merged, conflicts } = laptop.applyRemoteLog(remoteLogFromDesktop);

  assert.equal(merged.length, 2);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].winner.command.value, 'coffee $4.50 (corrected)');
  assert.deepEqual(laptop.localLog, merged, 'applyRemoteLog should update this device\'s own log in place');
});

test('applyRemoteLog fires onReconcile even for a clean merge with no conflicts', () => {
  // Regression test: a device that never wrote anything locally, whose
  // peer sends over one brand-new key, must still be notified that its
  // state changed — a listener that only hooked onConflict would stay
  // silent here and an app UI would never refresh.
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });

  let reconcileCalls = 0;
  let lastMerged = null;
  laptop.onReconcile = (merged) => { reconcileCalls += 1; lastMerged = merged; };

  const remoteLog = [
    { epoch: 1, seq: 1, deviceId: 'desktop', command: { key: 'transaction:1', value: 'coffee $4' }, timestamp: 10 },
  ];

  const { conflicts } = laptop.applyRemoteLog(remoteLog);

  assert.equal(conflicts.length, 0, 'no same-key collision, so no conflict');
  assert.equal(reconcileCalls, 1, 'onReconcile should still fire because the log changed');
  assert.equal(lastMerged.length, 1);
});

test('applying an identical already-merged remote log again does not fire onReconcile', () => {
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  const remoteLog = [
    { epoch: 1, seq: 1, deviceId: 'desktop', command: { key: 'transaction:1', value: 'coffee $4' }, timestamp: 10 },
  ];
  laptop.applyRemoteLog(remoteLog);

  let reconcileCalls = 0;
  laptop.onReconcile = () => { reconcileCalls += 1; };
  laptop.applyRemoteLog(remoteLog);

  assert.equal(reconcileCalls, 0, 're-applying the identical log should not be treated as a change');
});

test('applying the same remote log twice (both sides sending ReconcileRequest) is idempotent', () => {
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  laptop.write({ key: 'transaction:1', value: 'coffee $4', __timestamp: 10 });

  const remoteLog = [
    { epoch: 1, seq: 1, deviceId: 'desktop', command: { key: 'transaction:1', value: 'coffee $4.50' }, timestamp: 25 },
  ];

  laptop.applyRemoteLog(remoteLog);
  const second = laptop.applyRemoteLog(remoteLog);

  assert.equal(second.conflicts.length, 0, 're-applying the same remote log should not re-report conflicts');
  assert.equal(second.merged.length, 1);
});

test('reconcile is idempotent: reconciling already-merged devices produces no new conflicts', () => {
  const laptop = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  const desktop = new PersonalDevice('desktop', ['laptop'], new NullTransport(), { offlineThresholdMs: 100 });

  laptop.write({ key: 'transaction:1', value: 'coffee $4', __timestamp: 10 });
  desktop.write({ key: 'transaction:1', value: 'coffee $4.50', __timestamp: 25 });

  laptop.reconcile(desktop);
  const second = laptop.reconcile(desktop);

  assert.equal(second.conflicts.length, 0, 're-reconciling identical logs should not re-report conflicts');
  assert.equal(second.merged.length, 1);
});

test('receiving a message from a peer marks the device online and clears self-leader state when no local writes happened', () => {
  const device = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 100 });
  assert.equal(device.state, ConnectionState.SELF_LEADER);

  device.receive({ type: 'AppendEntries', term: 1, leaderId: 'desktop', prevLogIndex: 0, prevLogTerm: 0, entries: [], leaderCommit: 0, requestId: 1 });

  assert.equal(device.state, ConnectionState.ONLINE);
});

test('going offline after being online bumps the epoch, distinguishing separate offline stints', () => {
  const device = new PersonalDevice('laptop', ['desktop'], new NullTransport(), { offlineThresholdMs: 50 });
  const startEpoch = device.epoch;

  device.receive({ type: 'AppendEntries', term: 1, leaderId: 'desktop', prevLogIndex: 0, prevLogTerm: 0, entries: [], leaderCommit: 0, requestId: 1 });
  assert.equal(device.state, ConnectionState.ONLINE);

  device.tick(100); // exceed offlineThresholdMs with no further contact
  assert.equal(device.state, ConnectionState.SELF_LEADER);
  assert.equal(device.epoch, startEpoch + 1);
});
