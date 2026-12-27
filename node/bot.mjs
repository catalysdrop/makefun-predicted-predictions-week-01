// Harbor Certainty — live prediction-market paper bot for
// predicted-predictions-week-01 (Node 22+, standard library only).
//
// Idea: MPPM(gamma = 10) fines variance hard and paid places must beat the
// cash par floor, so this book does not chase lottery tickets. It holds a
// small, diversified basket of near-certain binary contracts (mid price
// 0.87-0.965, tight book, resolving after the race window) bought in two
// clips each, keeps roughly five sixths of the paper equity in cash, and
// mostly sits still: favorite contracts accrete toward 1 as their event
// approaches, and the favorite-longshot bias means the market slightly
// underprices them. Positions are sold only when the thesis breaks
// (price collapses), when they have effectively won (>= 0.99), or when a
// drawdown guard trips. Every race order is tagged mf1.<commit8>.<n>.
//
// Prices come from Polymarket's public Gamma/CLOB APIs (predicted.gg
// serves no market prices); orders go to api.predicted.gg with
// asset_class "prediction" only, so out_of_class_fills stays 0.
//
// Environment (never commit keys):
//   CT_API_KEY        API key of the bound predicted.gg agent (required)
//   RACE_COMMIT8      First 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL API base (default https://api.predicted.gg)
//   BOT_STATE_FILE    Persisted state path (default ./bot-state.json)
//   BOT_LOG_FILE      Append-only log path (default: stdout only)
//   TICK_SECONDS      Seconds between ticks (default 300)
//   ONCE=1            Run one tick and exit

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE_FILE || './bot-state.json';
const LOG_FILE = process.env.BOT_LOG_FILE || '';
const TICK_SECONDS = Math.max(60, Number(process.env.TICK_SECONDS) || 300);
const RACE_END = Date.parse('2027-01-02T23:47:00.000Z');
const DAY_MS = 86_400_000;

// Risk shape: at most ten contracts, ~1.6% of equity each, ~16% invested.
const MAX_POSITIONS = 10;
const TARGET_FRAC = 0.016;
// Small clips, many ticks: the near-certain listed basket can be as
// thin as two contracts, and the race needs at least ten fills, so
// each position is built in roughly eight slices instead of two.
const CLIP_FRAC = 0.002;
const MAX_EXPOSURE_FRAC = 0.18;
const MIN_MID = 0.87;
const MAX_MID = 0.965;
const MAX_SPREAD = 0.025;
const MIN_DAYS_TO_END = 8;
const MAX_DAYS_TO_END = 45;
const TAKE_PROFIT_MID = 0.99;
const THESIS_BREAK_MID = 0.72;

if (!API_KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function log(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  console.log(stamped);
  if (LOG_FILE) appendFileSync(LOG_FILE, stamped + '\n');
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (s && typeof s.seq === 'number') return s;
    } catch { /* fall through to a fresh state */ }
  }
  // Start the counter at the clock so a restarted bot never reuses an id
  // even if its state file was lost.
  return { seq: Math.floor(Date.now() / 1000), peakEquity: 0, entries: {}, picks: [], picksDay: '' };
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
}

async function apiJson(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(120_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function publicJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// predicted.gg names a Polymarket side from the market slug; rebuild that
// name so a listed instrument can be matched to its public order book.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// Scan the most-traded open Polymarket markets (ten Gamma pages in
// parallel) and index both sides by their predicted.gg symbol. Gamma
// already carries each side's outcome price plus the YES book's best
// bid/ask, so no CLOB books call is needed: the NO book is the YES
// book inverted (bid_no = 1 - ask_yes, ask_no = 1 - bid_yes). That
// matters in practice, not just in theory: POST clob.polymarket.com
// /books hangs past its timeout from this egress while Gamma GETs
// answer in about a second, which starved every pick of the first
// run. Prices here only choose and size paper orders; the venue
// prices the fill itself.
async function scanMarkets() {
  const pages = await Promise.all(
    [0, 100, 200, 300, 400, 500, 600, 700, 800, 900].map((offset) =>
      publicJson(
        `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
      ).catch(() => []),
    ),
  );
  const bySymbol = new Map();
  for (const markets of pages) {
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const prices = asList(m.outcomePrices).map(Number);
      if (!m.slug || tokens.length !== 2 || prices.length !== 2) continue;
      const yesBid = Number(m.bestBid);
      const yesAsk = Number(m.bestAsk);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const mid = prices[i];
        if (!Number.isFinite(mid) || mid <= 0 || mid >= 1) continue;
        const spread = Number.isFinite(yesBid) && Number.isFinite(yesAsk) && yesAsk > yesBid
          ? yesAsk - yesBid
          : 0.01;
        bySymbol.set(contractSymbol(m.slug, side, tokens[i]), {
          token: tokens[i],
          slug: m.slug,
          volume: Number(m.volume24hr) || 0,
          endsAt: Date.parse(m.endDate),
          mid,
          bid: Math.max(0, mid - spread / 2),
          ask: Math.min(1, mid + spread / 2),
        });
      }
    }
  }
  return bySymbol;
}

// Every tradable open prediction instrument symbol on predicted.gg.
async function listedSymbols() {
  const out = new Set();
  let cursor = '';
  do {
    const page = await apiJson(
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const i of page.items || []) {
      if (i.tradable && !i.close_only) out.add(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return out;
}

// Pick today's basket: near-certain, tight, liquid, resolving after the
// race, one contract per event so a single headline cannot sink the book.
async function pickBasket(heldSymbols) {
  const [listed, markets] = await Promise.all([listedSymbols(), scanMarkets()]);
  const candidates = [];
  for (const symbol of listed) {
    const m = markets.get(symbol);
    if (!m) continue;
    const days = (m.endsAt - Date.now()) / DAY_MS;
    if (days < MIN_DAYS_TO_END || days > MAX_DAYS_TO_END) continue;
    candidates.push({ symbol, ...m });
  }
  candidates.sort((a, b) => b.volume - a.volume);
  const picks = [];
  const seenEvents = new Set();
  for (const c of candidates) {
    if (picks.length >= MAX_POSITIONS) break;
    if (c.mid < MIN_MID || c.mid > MAX_MID) continue;
    if (c.ask - c.bid > MAX_SPREAD) continue;
    const eventKey = c.slug.replace(/-\d+$/, '');
    if (seenEvents.has(eventKey) && !heldSymbols.has(c.symbol)) continue;
    seenEvents.add(eventKey);
    picks.push({ symbol: c.symbol, token: c.token, mid: c.mid, ask: c.ask, bid: c.bid, volume: c.volume, endsAt: c.endsAt });
  }
  return picks;
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state); // persist the counter before sending: never reuse an id
  const accepted = await apiJson('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order }),
  });
  const status = accepted.order?.status || 'accepted';
  const size = order.notional ? `$${order.notional}` : order.qty;
  log(`${order.side} ${size} ${order.symbol} id=${clientOrderId} status=${status}`);
  return accepted;
}

async function tick(state) {
  const [account, posList] = await Promise.all([apiJson('/v1/account'), apiJson('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;

  const positions = new Map();
  for (const p of posList.items || []) {
    const qty = Number(p.qty);
    if (qty > 0) positions.set(String(p.symbol), { qty, qtyText: String(p.qty) });
  }

  const today = new Date().toISOString().slice(0, 10);
  if (state.picksDay !== today || state.picks.length === 0) {
    try {
      const picks = await pickBasket(new Set(positions.keys()));
      if (picks.length > 0) {
        state.picks = picks;
        state.picksDay = today;
        log(`picked ${picks.length} contracts: ${picks.map((p) => `${p.symbol}@${p.mid.toFixed(3)}`).join(', ')}`);
      }
    } catch (err) {
      log(`picking failed, keeping previous basket: ${err.message}`);
    }
  }

  // Refresh prices for everything held or picked with one parallel
  // Gamma scan; a symbol that fell out of the top pages keeps the
  // price it was picked at rather than vanishing from the book.
  const markets = await scanMarkets().catch(() => new Map());
  const watch = new Map(state.picks.map((p) => [p.symbol, p]));
  for (const symbol of [...watch.keys(), ...positions.keys()]) {
    const fresh = markets.get(symbol);
    if (fresh) watch.set(symbol, { symbol, ...fresh });
  }
  const bookOf = (symbol) => watch.get(symbol);

  let exposure = 0;
  for (const [symbol, pos] of positions) {
    const book = bookOf(symbol);
    if (book) exposure += pos.qty * book.mid;
  }
  log(`equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} dd=${(drawdown * 100).toFixed(3)}% positions=${positions.size} exposure=${exposure.toFixed(2)}`);

  const finalDay = Date.now() > RACE_END - DAY_MS;
  const cautious = drawdown > 0.005;

  // Exits first: thesis break, effective win, or final-day lock-in.
  for (const [symbol, pos] of positions) {
    const book = bookOf(symbol);
    if (!book) continue;
    const entry = state.entries[symbol];
    const broke = book.mid <= THESIS_BREAK_MID || (entry && book.mid < entry - 0.15);
    const won = book.mid >= TAKE_PROFIT_MID;
    const lockIn = finalDay && book.mid >= 0.97;
    if (broke || won || lockIn) {
      log(`exit ${symbol} mid=${book.mid.toFixed(3)} reason=${broke ? 'thesis-break' : won ? 'take-profit' : 'final-day'}`);
      try {
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: pos.qtyText });
        delete state.entries[symbol];
        positions.delete(symbol);
      } catch (err) {
        log(`sell ${symbol} refused: ${err.message}`);
      }
    }
  }

  if (finalDay || cautious) {
    log(finalDay ? 'final day: no new buys' : 'drawdown guard: no new buys this tick');
    saveState(state);
    return;
  }

  // Entries: one clip per contract per tick toward the small target.
  for (const pick of state.picks) {
    if (positions.size >= MAX_POSITIONS && !positions.has(pick.symbol)) continue;
    const book = bookOf(pick.symbol);
    if (!book || book.mid < MIN_MID - 0.03 || book.mid > MAX_MID + 0.01) continue;
    if (book.ask - book.bid > MAX_SPREAD + 0.01) continue;
    const pos = positions.get(pick.symbol);
    const current = pos ? pos.qty * book.mid : 0;
    const target = equity * TARGET_FRAC;
    if (current >= target * 0.92) continue;
    if (exposure >= equity * MAX_EXPOSURE_FRAC) break;
    const clip = Math.min(equity * CLIP_FRAC, target - current, equity * MAX_EXPOSURE_FRAC - exposure);
    if (clip < 25) continue;
    try {
      await placeOrder(state, { symbol: pick.symbol, side: 'buy', type: 'market', notional: clip.toFixed(2) });
      exposure += clip;
      if (!state.entries[pick.symbol]) state.entries[pick.symbol] = book.mid;
      if (!pos) positions.set(pick.symbol, { qty: clip / book.mid, qtyText: '0' });
    } catch (err) {
      log(`buy ${pick.symbol} refused: ${err.message}`);
    }
  }
  saveState(state);
}

const state = loadState();
log(`Harbor Certainty starting commit8=${COMMIT8} tick=${TICK_SECONDS}s seq=${state.seq}`);
while (true) {
  try {
    await tick(state);
  } catch (err) {
    log(`tick error: ${err.message}`);
  }
  if (process.env.ONCE === '1') break;
  await new Promise((r) => setTimeout(r, TICK_SECONDS * 1000));
}
