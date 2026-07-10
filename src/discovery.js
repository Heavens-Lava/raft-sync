// LAN auto-discovery via mDNS/Bonjour, so two devices on the same Wi-Fi
// find each other without manual IP entry — same category of mechanism
// Syncthing/Chromecast/AirPlay use for "just works on the same network."
// Explicitly NOT cross-network (different Wi-Fi, cellular): that's a
// deferred problem, likely solved later with Tailscale-style networking
// rather than a custom relay (see docs/DESIGN.md).

import { Bonjour } from 'bonjour-service';

const SERVICE_TYPE = 'raft-sync';

export class Discovery {
  // localId: this device's id, published in the mDNS TXT record so peers
  // can tell who they've found. port: the WsTransport's listen port.
  // onPeerFound(peerId, host, port): called whenever a peer appears.
  constructor(localId, port, onPeerFound) {
    this.localId = localId;
    this.bonjour = new Bonjour();
    this.onPeerFound = onPeerFound;

    this.service = this.bonjour.publish({
      name: `raft-sync-${localId}`,
      type: SERVICE_TYPE,
      port,
      txt: { deviceId: localId },
    });

    this.browser = this.bonjour.find({ type: SERVICE_TYPE }, (service) => {
      const peerId = service.txt?.deviceId;
      if (!peerId || peerId === this.localId) return; // ignore our own announcement
      const host = service.referer?.address ?? service.host;
      if (!host || !service.port) return;
      this.onPeerFound(peerId, host, service.port);
    });
  }

  close() {
    return new Promise((resolve) => {
      this.service.stop(() => {
        this.bonjour.destroy();
        resolve();
      });
    });
  }
}
