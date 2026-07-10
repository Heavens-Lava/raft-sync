// Real WebSocket transport implementing the same { send(toId, message) }
// interface that SimNetwork provides in tests. RaftNode/PersonalDevice
// don't know or care that messages are now crossing an actual network.
//
// Each device runs both a WS *server* (so peers can connect to it) and
// opens WS *client* connections to peers it discovers. A connection can
// therefore exist in either direction; whichever socket is open for a
// given peerId is used, and the peer's self-announced id (sent as the
// first frame on any new connection) is what we key connections by — not
// which side dialed, since either side may have dialed first.

import { WebSocketServer, WebSocket } from 'ws';
import { EventEmitter } from 'node:events';

const HELLO = 'hello'; // { type: 'hello', deviceId }

export class WsTransport extends EventEmitter {
  // localId: this device's id, announced to peers on connect.
  // port: TCP port to listen on for inbound connections.
  constructor(localId, port) {
    super();
    this.localId = localId;
    this.port = port;
    this.sockets = new Map(); // peerId -> WebSocket (established, hello exchanged)
    this._pending = new Map(); // socket -> partial state while awaiting hello

    this.server = new WebSocketServer({ port });
    this.server.on('connection', (socket) => this._handleInboundConnection(socket));
  }

  // Called by discovery when a peer's address becomes known. No-ops if
  // we already have a live connection to that peer (from either direction).
  connectTo(peerId, host, port) {
    if (this.sockets.has(peerId)) return;
    if (peerId === this.localId) return;

    const socket = new WebSocket(`ws://${host}:${port}`);
    socket.on('open', () => {
      socket.send(JSON.stringify({ type: HELLO, deviceId: this.localId }));
    });
    this._wireSocket(socket, peerId);
  }

  _handleInboundConnection(socket) {
    // We don't know the peer's id until its hello frame arrives.
    this._wireSocket(socket, null);
  }

  _wireSocket(socket, expectedPeerId) {
    let peerId = expectedPeerId;

    socket.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // drop malformed frames rather than crashing the process
      }

      if (msg.type === HELLO) {
        peerId = msg.deviceId;
        const existing = this.sockets.get(peerId);
        if (existing && existing !== socket && existing.readyState === WebSocket.OPEN) {
          // Duplicate connection (both sides dialed each other). Keep the
          // lexicographically-smaller-id's outbound connection, close the other.
          const keepThisOne = this.localId < peerId ? socket === existing : true;
          if (!keepThisOne) {
            socket.close();
            return;
          }
        }
        this.sockets.set(peerId, socket);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: HELLO, deviceId: this.localId }));
        }
        this.emit('peerConnected', peerId);
        return;
      }

      if (peerId) this.emit('message', peerId, msg);
    });

    socket.on('close', () => {
      if (peerId && this.sockets.get(peerId) === socket) {
        this.sockets.delete(peerId);
        this.emit('peerDisconnected', peerId);
      }
    });

    socket.on('error', () => {
      // Swallow — 'close' fires after 'error' for connection failures, and
      // that's where cleanup happens. Discovery will retry connectTo later.
    });
  }

  // The interface RaftNode/PersonalDevice actually call.
  send(peerId, message) {
    const socket = this.sockets.get(peerId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return; // peer unreachable — dropped, same as a lost packet
    socket.send(JSON.stringify(message));
  }

  isReachable(peerId) {
    const socket = this.sockets.get(peerId);
    return Boolean(socket && socket.readyState === WebSocket.OPEN);
  }

  close() {
    this.server.close();
    for (const socket of this.sockets.values()) socket.close();
  }
}
