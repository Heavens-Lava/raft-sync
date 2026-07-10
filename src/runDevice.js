// Wires PersonalDevice to a real WebSocket transport, real mDNS discovery,
// and a real clock. This is the thing you actually run as a process on
// each device — everything above this file (raftNode.js, personalDevice.js)
// is transport-agnostic and doesn't know this module exists.

import { PersonalDevice } from './personalDevice.js';
import { WsTransport } from './wsTransport.js';
import { Discovery } from './discovery.js';
import { startAppServer } from './appServer.js';

const TICK_MS = 50; // matches RaftNode's default heartbeatInterval

export function runDevice({
  id,
  port,
  knownPeerIds,
  offlineThresholdMs = 3000,
  appPort = null, // if set, also start the browser-facing API on this port
  onLog = console.log,
}) {
  const transport = new WsTransport(id, port);
  const device = new PersonalDevice(id, knownPeerIds, transport, { offlineThresholdMs });

  device.onApply = (command, meta) => {
    onLog(`[${id}] applied`, command, meta);
  };
  device.onConflict = (winner, loser) => {
    onLog(`[${id}] conflict resolved: kept`, winner.command, 'discarded', loser.command);
  };

  transport.on('message', (peerId, message) => {
    if (message.type === 'ReconcileRequest') {
      const { merged, conflicts } = device.applyRemoteLog(message.localLog);
      if (conflicts.length > 0) {
        onLog(`[${id}] reconciled with ${peerId}: ${merged.length} entries, ${conflicts.length} conflicts`);
      }
      transport.send(peerId, { type: 'ReconcileResponse', localLog: device.localLog });
      return;
    }
    if (message.type === 'ReconcileResponse') {
      const { merged, conflicts } = device.applyRemoteLog(message.localLog);
      if (conflicts.length > 0) {
        onLog(`[${id}] reconciled with ${peerId}: ${merged.length} entries, ${conflicts.length} conflicts`);
      }
      return;
    }
    device.receive(message);
  });

  transport.on('peerConnected', (peerId) => {
    onLog(`[${id}] connected to ${peerId}`);
    // A brand-new connection counts as peer contact even before any Raft
    // message arrives — otherwise a device could sit SELF_LEADER for up
    // to offlineThresholdMs after actually reconnecting.
    device._notePeerContact();

    // Kick off reconciliation over the wire. Both sides may send a
    // ReconcileRequest (whichever notices the connection first); the
    // merge is commutative/idempotent (PersonalDevice.mergeLogs), so
    // processing both directions is harmless, not double-applied damage.
    if (device.localLog.length > 0) {
      transport.send(peerId, { type: 'ReconcileRequest', localLog: device.localLog });
    }
  });

  transport.on('peerDisconnected', (peerId) => {
    onLog(`[${id}] disconnected from ${peerId}`);
  });

  const discovery = new Discovery(id, port, (peerId, host, peerPort) => {
    onLog(`[${id}] discovered ${peerId} at ${host}:${peerPort}`);
    transport.connectTo(peerId, host, peerPort);
  });

  const interval = setInterval(() => device.tick(TICK_MS), TICK_MS);

  const appServer = appPort ? startAppServer(device, appPort, { onLog }) : null;

  return {
    device,
    transport,
    discovery,
    appServer,
    async stop() {
      clearInterval(interval);
      transport.close();
      if (appServer) await appServer.close();
      return discovery.close();
    },
  };
}
