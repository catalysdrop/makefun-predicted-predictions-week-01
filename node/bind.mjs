// Bind-by-receipt for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n<slug>\n<account>\n<agent>"))[:40]
// and places one far-below-touch resting BTC-USD limit buy carrying it
// (limit $1, qty 0.0001, gtc): taken around the clock, never fills, so it
// adds no fill and out_of_class_fills stays 0. The accepted order plus its
// signed receipt are written to ../PREDICTED.json with the agent handle.
//
// Environment (never commit keys):
//   CT_API_KEY             API key of the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID     make.fun account id
//   PREDICTED_AGENT_ID     predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE predicted.gg agent handle
//   PREDICTED_API_URL      API base (default https://api.predicted.gg)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

const api = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const slug = 'predicted-predictions-week-01';
const accountId = required('MAKEFUN_ACCOUNT_ID');
const agentId = required('PREDICTED_AGENT_ID');
const handle = required('PREDICTED_AGENT_HANDLE');
const apiKey = required('CT_API_KEY');

const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
  .digest();
const nonce = `mf1:${base32Lower(digest).slice(0, 40)}`;
if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

const res = await fetch(`${api}/v1/orders`, {
  method: 'POST',
  signal: AbortSignal.timeout(180_000),
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const text = await res.text();
if (!res.ok) throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 400)}`);
const accepted = JSON.parse(text);
if (!accepted.order || !accepted.receipt) {
  throw new Error('unexpected response: expected { order, receipt }');
}

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'PREDICTED.json');
writeFileSync(out, JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n');
console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${out}`);
