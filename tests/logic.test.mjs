// Logic tests for the btc-race-24h-20261201-1800 entry (run: node tests/logic.test.mjs).
//
// Black-box tests: the test drives the real main.ts over the protocol with
// synthetic bars (flat bars, o = h = l = c) and asserts on its replies.
// Fills are modelled simply (next bar's open, no fee/slippage/impact — the
// exact fill model is proven separately by grade-local); what matters here
// is the DECISION logic: which bars buy, which bars sell, and the quantities.
//
// Covered:
//   1. Warmup: no orders in the first 90 bars, and none at all on flat bars.
//   2. Breakout buy: after 90 flat bars, a ramp through EMA(90) + 80 bps on
//      an up bar buys once, full-size (all $1,000 of cash).
//   3. Trailing stop: after the buy, a rise to +210 bps over the fill arms
//      the trail, and an 80 bps pullback from the peak sells the whole position.
//   4. Regime-loss exit: after the buy, a slow bleed under EMA(90) - 80 bps
//      sells the whole position (trailing never arms on this path).
//   5. No fresh entries in the final 60 bars, even on a clean breakout.
//   6. Determinism hygiene (source check): no clock, randomness, env or eval.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'main.ts'), 'utf8');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

// ---------------------------------------------------------------- mini harness
// Drives main.ts with synthetic bars. Bars are {close} with o=h=l=c=close.
// Fills: a buy decided on bar k fills at bar k+1's open for its full
// notional (no fee); a sell fills at bar k+1's open for its qty.
async function drive(closes, firstCloseMs) {
  const child = spawn('node', ['main.ts'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const lines = [];
  let resolveLine = null;
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) {
        lines.push(line);
        if (resolveLine) {
          const r = resolveLine;
          resolveLine = null;
          r();
        }
      }
    }
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });
  const nextLine = () => {
    if (lines.length) return Promise.resolve(lines.shift());
    return new Promise((r) => {
      resolveLine = r;
    }).then(() => lines.shift());
  };
  const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');

  const n = closes.length;
  send({
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '1',
    symbols: [{ symbol: 'CBBTC', mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', price_scale: 5, qty_scale: 8 }],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
    bar_interval: '1m',
    first_close_ms: firstCloseMs,
    caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10000, shorts: false, leverage: false },
    fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  });
  const raw = (usd) => BigInt(Math.round(usd * 1e5));
  const valueMicro = (qty, priceRaw) => (qty * priceRaw * 1_000_000n) / 10n ** 13n;

  let cash = 1_000_000_000n;
  let qty = 0n;
  let cost = 0n;
  let pending = [];
  const replies = [];
  for (let k = 0; k < n; k++) {
    const priceRaw = raw(closes[k]);
    const fills = [];
    if (pending.length) {
      const openRaw = priceRaw; // synthetic bars: open == close
      for (const o of pending) {
        if (o.side === 'buy') {
          const notional = BigInt(o.notional_quote_units);
          const q = (notional * 10n ** 13n) / (openRaw * 1_000_000n);
          cash -= notional;
          qty += q;
          cost += notional;
          fills.push({ client_id: o.client_id, symbol: 'CBBTC', side: 'buy', status: 'filled', reason: null, decided_bar: k - 1, fill_bar: k, price: openRaw.toString(), qty: q.toString(), notional_quote_units: notional.toString(), fee_quote_units: '0' });
        } else {
          const q = BigInt(o.qty);
          const proceeds = valueMicro(q, openRaw);
          cash += proceeds;
          cost = qty > 0n ? (cost * (qty - q)) / qty : 0n;
          qty -= q;
          fills.push({ client_id: o.client_id, symbol: 'CBBTC', side: 'sell', status: 'filled', reason: null, decided_bar: k - 1, fill_bar: k, price: openRaw.toString(), qty: q.toString(), notional_quote_units: proceeds.toString(), fee_quote_units: '0' });
        }
      }
    }
    pending = [];
    const bar = { symbol: 'CBBTC', t: firstCloseMs + k * 60000, o: priceRaw.toString(), h: priceRaw.toString(), l: priceRaw.toString(), c: priceRaw.toString(), v: null, o_depth: ['720000000000'], c_depth: ['720000000000'] };
    const account = {
      cash_quote_units: cash.toString(),
      positions: qty > 0n ? [{ symbol: 'CBBTC', qty: qty.toString(), cost_quote_units: cost.toString() }] : [],
      equity_quote_units: (cash + valueMicro(qty, priceRaw)).toString(),
    };
    send({ type: 'batch', seq: k, t: bar.t, bars: [bar], fills, account });
    const reply = JSON.parse(await nextLine());
    if (reply.seq !== k) throw new Error(`reply seq ${reply.seq} != ${k}: ${stderr}`);
    replies.push(reply.orders ?? []);
    for (const o of reply.orders ?? []) {
      if (o.side === 'buy') {
        if (BigInt(o.notional_quote_units) >= 1_000_000n && BigInt(o.notional_quote_units) <= cash) pending.push(o);
      } else {
        const q = BigInt(o.qty);
        if (q > 0n && q <= qty) pending.push(o);
      }
    }
  }
  send({ type: 'done', seq: n, reason: 'end_of_data', account: { cash_quote_units: cash.toString(), positions: [], equity_quote_units: cash.toString() } });
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
  return { replies, cash, stderr };
}

function ordersAt(replies, bar) {
  return replies[bar] ?? [];
}
function allOrders(replies) {
  return replies.flat();
}

// ---------------------------------------------------------------- scenario 1: flat bars, no trades
{
  const closes = Array(200).fill(100);
  const { replies } = await drive(closes, 1797000000000);
  check('flat bars: no orders at all in 200 bars', allOrders(replies).length === 0, `${allOrders(replies).length} orders`);
}

// ---------------------------------------------------------------- scenario 2: breakout buy + trailing sell
// Bars 0-89: flat 100 (EMA(90) = 100). Bars 90-95: +0.15/bar ramp.
// Bar 95 closes 100.90: EMA ~100.01, threshold ~100.81 -> first buy, on an
// up bar. Bar 94 (100.75) is still under the threshold, so no earlier buy.
// Bars 96-105 rise to 103.20 (peak +210 bps over the ~101.05 fill; the trail
// arms once the peak passes 101.05 * 1.015 = 102.57, at bar 102).
// Bars 106-108 fall: 102.90, 102.60, 102.35. Peak * 0.992 = 102.37, so the
// 80 bps pullback from the peak triggers the sell at bar 108.
{
  const closes = [];
  for (let i = 0; i < 90; i++) closes.push(100);
  closes.push(100.15, 100.30, 100.45, 100.60, 100.75, 100.90);
  closes.push(101.05, 101.20, 101.50, 101.80, 102.10, 102.40, 102.70, 103.00, 103.20, 103.20);
  closes.push(102.90, 102.60, 102.35, 102.35, 102.35);
  const { replies } = await drive(closes, 1797000000000);
  const buys = allOrders(replies).filter((o) => o.side === 'buy');
  const sells = allOrders(replies).filter((o) => o.side === 'sell');
  check('breakout buys exactly once', buys.length === 1, `${buys.length} buys`);
  check('breakout buy fires at bar 95', ordersAt(replies, 95).some((o) => o.side === 'buy'), `bar-95 orders: ${JSON.stringify(ordersAt(replies, 95))}`);
  check('no buy before bar 95', !replies.slice(0, 95).flat().some((o) => o.side === 'buy'));
  if (buys.length === 1) {
    check('buy spends the full cash ($1,000)', BigInt(buys[0].notional_quote_units) === 1_000_000_000n, `notional ${buys[0].notional_quote_units}`);
    check('buy caps slippage at 300 bps', buys[0].max_slippage_bps === 300);
  }
  check('trailing stop sells exactly once', sells.length === 1, `${sells.length} sells`);
  check('trailing sell fires at bar 108', ordersAt(replies, 108).some((o) => o.side === 'sell'), `bar-108 orders: ${JSON.stringify(ordersAt(replies, 108))}`);
  check('no sell before bar 108', !replies.slice(0, 108).flat().some((o) => o.side === 'sell'));
  if (sells.length === 1 && buys.length === 1) {
    // The sell must clear the whole position: its qty equals the qty the
    // buy filled (recomputed here from the fill price at bar 96, 101.05).
    const fillRaw = BigInt(Math.round(101.05 * 1e5));
    const expectedQty = (1_000_000_000n * 10n ** 13n) / (fillRaw * 1_000_000n);
    check('sell clears the whole position', BigInt(sells[0].qty) === expectedQty, `sell ${sells[0].qty} vs filled ${expectedQty}`);
  }
}

// ---------------------------------------------------------------- scenario 3: slow bleed -> regime-loss exit
// Same breakout as scenario 2, then a slow bleed: 100.80, 100.50, 100.20,
// 99.90, 99.60, 99.30, 99.00, 98.70. The peak never reaches +150 bps over
// the fill, so the trailing stop never arms; the close falling under
// EMA(90) * 0.992 sells the position.
{
  const closes = [];
  for (let i = 0; i < 90; i++) closes.push(100);
  closes.push(100.15, 100.30, 100.45, 100.60, 100.75, 100.90);
  closes.push(100.80, 100.50, 100.20, 99.90, 99.60, 99.30, 99.00, 98.70, 98.70, 98.70);
  const { replies } = await drive(closes, 1797000000000);
  const buys = allOrders(replies).filter((o) => o.side === 'buy');
  const sells = allOrders(replies).filter((o) => o.side === 'sell');
  check('bleed scenario buys once', buys.length === 1, `${buys.length} buys`);
  check('bleed scenario sells once, before bar 110', sells.length === 1 && replies.findIndex((os) => os.some((o) => o.side === 'sell')) < 110, `${sells.length} sells`);
  if (sells.length === 1 && buys.length === 1) {
    const fillRaw = BigInt(Math.round(100.80 * 1e5));
    const expectedQty = (1_000_000_000n * 10n ** 13n) / (fillRaw * 1_000_000n);
    check('bleed sell clears the whole position', BigInt(sells[0].qty) === expectedQty, `sell ${sells[0].qty} vs filled ${expectedQty}`);
  }
}

// ---------------------------------------------------------------- scenario 4: no entry in the final hour
// 1440 bars: flat 100 until bar 1399, then a clean breakout (102) at bar
// 1400. The bot must not buy: bar 1400 is inside the last 60 bars.
{
  const closes = Array(1400).fill(100);
  closes.push(102, 102, 102, 102, 102, 102, 102, 102, 102, 102);
  while (closes.length < 1440) closes.push(102);
  const { replies } = await drive(closes, 1797000000000);
  check('no buy in the final 60 bars despite a breakout', !allOrders(replies).some((o) => o.side === 'buy'), `${allOrders(replies).filter((o) => o.side === 'buy').length} buys`);
}

// ---------------------------------------------------------------- scenario 5: determinism hygiene (source check)
{
  check('no wall clock', !src.includes('Date(') && !src.includes('Date.now'), 'Date( found');
  check('no randomness', !src.includes('Math.random'), 'Math.random found');
  check('no environment reads', !src.includes('process.env'), 'process.env found');
  check('no eval', !src.includes('eval('), 'eval( found');
}

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
