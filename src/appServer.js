// Local app-facing API: a plain WebSocket JSON protocol that a browser
// app (which can't run a WS server or do mDNS itself) connects to as a
// client. This is deliberately a separate port/protocol from the
// peer-to-peer WsTransport used for device-to-device Raft/reconcile
// traffic (src/wsTransport.js) — different audiences, different message
// shapes. Mixing them would make it hard to reason about which messages
// are "internal consensus protocol" vs. "app asking for its data."
//
// Protocol (client -> server):
//   { type: 'write', command: { key, value } }
//   { type: 'getState' }
//
// Protocol (server -> client):
//   { type: 'state', entries: [{ key, value, timestamp, deviceId }] }
//     — sent on connect, and again after every applied write/reconcile.
//   { type: 'writeAck', key }
//
// "State" here means: the latest value per logical key, derived from
// PersonalDevice.localLog (self-leader writes) — this milestone only
// syncs small key/value app state (openfinance's category overrides and
// categorization rules), not the committed Raft log, so we don't need to
// merge in raft.log entries yet. See docs/DESIGN.md milestone 4 notes.

import { WebSocketServer } from 'ws';

export function startAppServer(device, port, { onLog = console.log } = {}) {
  const wss = new WebSocketServer({ port });
  const clients = new Set();

  function currentState() {
    // Latest entry per key wins by construction: PersonalDevice.mergeLogs
    // already collapses to one entry per logical key, and write() only
    // ever appends — so the log is already "one entry per key" in the
    // common case. Still fold defensively in case a key was written
    // multiple times locally before any reconcile collapsed it.
    const byKey = new Map();
    for (const entry of device.localLog) {
      const key = entry.command.key;
      const existing = byKey.get(key);
      if (!existing || entry.timestamp >= existing.timestamp) byKey.set(key, entry);
    }
    return [...byKey.values()].map((e) => ({
      key: e.command.key,
      value: e.command.value,
      timestamp: e.timestamp,
      deviceId: e.deviceId,
    }));
  }

  function broadcastState() {
    const payload = JSON.stringify({ type: 'state', entries: currentState() });
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(payload);
    }
  }

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify({ type: 'state', entries: currentState() }));

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'write' && msg.command?.key !== undefined) {
        // device.write() synchronously fires onApply, which already
        // calls broadcastState() (wired below) — don't broadcast again
        // here, or every client gets two 'state' pushes per write.
        device.write({ ...msg.command, __timestamp: Date.now() });
        ws.send(JSON.stringify({ type: 'writeAck', key: msg.command.key }));
        return;
      }

      if (msg.type === 'getState') {
        ws.send(JSON.stringify({ type: 'state', entries: currentState() }));
      }
    });

    ws.on('close', () => clients.delete(ws));
  });

  // Push fresh state to connected app clients whenever the device applies
  // something new: a local write (onApply) or a reconcile that changed
  // the log, with or without a conflict (onReconcile — see
  // personalDevice.js for why this is a separate hook from onConflict).
  const previousOnApply = device.onApply;
  device.onApply = (command, meta) => {
    if (previousOnApply) previousOnApply(command, meta);
    broadcastState();
  };
  const previousOnReconcile = device.onReconcile;
  device.onReconcile = (merged, conflicts) => {
    if (previousOnReconcile) previousOnReconcile(merged, conflicts);
    broadcastState();
  };

  onLog(`[app-server] listening for browser clients on ws://localhost:${port}`);

  return {
    wss,
    close() {
      for (const ws of clients) ws.close();
      return new Promise((resolve) => wss.close(resolve));
    },
  };
}
