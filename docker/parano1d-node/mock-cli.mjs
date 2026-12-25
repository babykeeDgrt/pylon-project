#!/usr/bin/env node
/**
 * Minimal stub for parano1d-cli / parano1d --check-hardware inside the mock node image.
 * Supports:
 *   --check-hardware
 *   --help / -h
 *   [-r|--rpc URL] [-j|--json] [--rpc-timeout SECONDS] status
 *   [-r|--rpc URL] [-j|--json] [--rpc-timeout SECONDS] peers
 *   [-r|--rpc URL] [-j|--json] [--rpc-timeout SECONDS] address
 *   [-r|--rpc URL] [-j|--json] [--rpc-timeout SECONDS] balance
 */

const args = process.argv.slice(2);

let rpcUrl = process.env.NOID_RPC || 'http://127.0.0.1:9602';
let asJson = false;
let timeoutSec = 60;
const positionals = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--check-hardware') {
    console.log('CPU features: MOCK (SSE4.1, PCLMULQDQ simulated)');
    console.log('NODE READY');
    process.exit(0);
  }
  if (arg === '-h' || arg === '--help') {
    console.log('Mock parano1d / parano1d-cli');
    console.log('Usage: parano1d-cli [-r|--rpc URL] [-j|--json] [--rpc-timeout SECONDS] <status|peers|address|balance>');
    console.log('       parano1d --check-hardware');
    process.exit(0);
  }
  if (arg === '-j' || arg === '--json') {
    asJson = true;
    continue;
  }
  if (arg === '-r' || arg === '--rpc') {
    rpcUrl = args[++i];
    if (!rpcUrl) {
      console.error('ERROR: missing value for --rpc');
      process.exit(2);
    }
    continue;
  }
  if (arg.startsWith('--rpc=')) {
    rpcUrl = arg.slice('--rpc='.length);
    continue;
  }
  if (arg === '--rpc-timeout') {
    const raw = args[++i];
    timeoutSec = Number.parseFloat(raw);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      console.error(`ERROR: invalid --rpc-timeout value '${raw}'`);
      process.exit(2);
    }
    continue;
  }
  if (arg.startsWith('--rpc-timeout=')) {
    const raw = arg.slice('--rpc-timeout='.length);
    timeoutSec = Number.parseFloat(raw);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      console.error(`ERROR: invalid --rpc-timeout value '${raw}'`);
      process.exit(2);
    }
    continue;
  }
  positionals.push(arg);
}

const command = positionals[0];

async function rpcCall(method, params = []) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.ceil(timeoutSec * 1000));
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${rpcUrl}`);
    }
    const payload = await res.json();
    if (payload.error) {
      throw new Error(`RPC error ${payload.error.code}: ${payload.error.message}`);
    }
    return payload.result;
  } finally {
    clearTimeout(timer);
  }
}

try {
  if (command === 'status') {
    const [chain, nodeStatus, peers] = await Promise.all([
      rpcCall('paranoid_getChainInfo'),
      rpcCall('paranoid_getNodeStatus'),
      rpcCall('paranoid_getPeerCount'),
    ]);
    const status = {
      height: chain.height,
      best_hash: chain.best_hash,
      synced: nodeStatus.synced,
      sync_stage: nodeStatus.sync_stage,
      peers,
    };
    if (asJson) {
      console.log(JSON.stringify(status));
    } else {
      console.log(`height: ${status.height}`);
      console.log(`best_hash: ${status.best_hash}`);
      console.log(`synced: ${status.synced} (${status.sync_stage})`);
      console.log(`peers: ${status.peers}`);
    }
    process.exit(0);
  }

  if (command === 'peers') {
    const peers = await rpcCall('paranoid_getPeerCount');
    if (asJson) {
      console.log(JSON.stringify({ peers }));
    } else {
      console.log(String(peers));
    }
    process.exit(0);
  }

  if (command === 'address') {
    const active = await rpcCall('paranoid_walletActiveAddress');
    if (asJson) {
      console.log(JSON.stringify(active));
    } else {
      console.log(active.address);
    }
    process.exit(0);
  }

  if (command === 'balance') {
    const balance = await rpcCall('paranoid_walletGetBalance');
    if (asJson) {
      console.log(JSON.stringify(balance));
    } else {
      console.log(`balance: ${balance.balance_noid} NOID (${balance.balance_micronoid} μNOID)`);
    }
    process.exit(0);
  }

  console.error(`ERROR: unknown command '${command ?? ''}' (supported: status, peers, address, balance)`);
  process.exit(2);
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
