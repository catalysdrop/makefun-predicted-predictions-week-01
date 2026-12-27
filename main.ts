// Harbor Certainty — sandbox entrypoint for predicted-predictions-week-01.
//
// The make.fun grading sandbox is offline and secret-free, so this file does
// exactly one thing: hand the grader the bind-by-receipt file by copying
// PREDICTED.json from the repository root (/bot in the sandbox) to
// /output/PREDICTED.json, byte for byte. The live paper-trading bot is
// node/bot.mjs and runs on the entrant's own machine against
// api.predicted.gg; nothing in the sandbox trades or sees a key.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(botDir, 'PREDICTED.json');
if (!existsSync(source)) {
  throw new Error(
    'PREDICTED.json is missing from the repository root: run the bind step ' +
      '(node/bind.mjs) and commit the signed bind receipt before submitting.',
  );
}

// Fail closed on a malformed bind file instead of copying garbage to the
// grader: it must parse as JSON and carry a handle, the deterministic
// mf1: nonce as the bind order's client_order_id, and a signed receipt.
// Validation never rewrites the file; the copy stays byte-for-byte.
const bind = JSON.parse(readFileSync(source, 'utf8')) as {
  handle?: unknown;
  order?: { client_order_id?: unknown };
  receipt?: { signature?: unknown };
};
if (typeof bind.handle !== 'string' || bind.handle.length === 0) {
  throw new Error('PREDICTED.json has no agent handle: re-run the bind step.');
}
const nonce = bind.order?.client_order_id;
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  throw new Error('PREDICTED.json bind order carries no mf1: nonce: re-run the bind step.');
}
if (typeof bind.receipt?.signature !== 'string' || bind.receipt.signature.length === 0) {
  throw new Error('PREDICTED.json has no signed receipt: re-run the bind step.');
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied to output');
