#!/usr/bin/env node
// Manual two-terminal demo. Run on two machines on the same LAN (or two
// terminals on one machine using different ports) to watch real mDNS
// discovery + WebSocket connection + reconciliation happen live.
//
// Usage:
//   node bin/device.js --id laptop --port 6001 --peers desktop
//   node bin/device.js --id desktop --port 6002 --peers laptop
//
// Then type a line of JSON to write a command, e.g.:
//   {"key":"transaction:1","value":"coffee $4"}
// and press enter. Watch the other terminal pick it up once connected.
//
// Add --app-port <port> to also start the browser-facing WebSocket API
// (src/appServer.js), so a real app (e.g. openfinance) can connect as a
// client instead of you typing JSON by hand:
//   node bin/device.js --id laptop --port 6001 --peers desktop --app-port 7001

import { runDevice } from '../src/runDevice.js';
import readline from 'node:readline';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    args[key] = argv[i + 1];
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.id || !args.port) {
  console.error('Usage: node bin/device.js --id <name> --port <port> [--peers <comma,separated,ids>]');
  process.exit(1);
}

const knownPeerIds = args.peers ? args.peers.split(',') : [];

const { device, stop } = runDevice({
  id: args.id,
  port: Number(args.port),
  knownPeerIds,
  appPort: args['app-port'] ? Number(args['app-port']) : null,
});

console.log(`[${args.id}] listening on ${args.port}, expecting peers: ${knownPeerIds.join(', ') || '(none configured — relying on discovery)'}`);
console.log('Type a JSON command and press enter to write it, e.g. {"key":"transaction:1","value":"coffee $4"}');
console.log('Ctrl+C to stop.');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const command = JSON.parse(trimmed);
    const result = device.write(command);
    console.log(`[${args.id}] wrote via ${result.source}`, result);
  } catch (e) {
    console.error('Could not parse as JSON:', e.message);
  }
});

process.on('SIGINT', async () => {
  console.log(`\n[${args.id}] shutting down...`);
  await stop();
  process.exit(0);
});
