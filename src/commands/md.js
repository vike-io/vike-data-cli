import { addTool } from './tool-command.js';
import { fmtNum } from '../format.js';

// Each subcommand is one GET of the REST namespace /v1/marketdata (not an MCP tool): the flags are
// exactly its query parameters (the server refuses any other with a 400), and --json prints the
// route's body as served.
export function registerMarketdata(program) {
  const cmd = program
    .command('marketdata')
    .alias('md')
    .description('CEX market data from the REST API /v1/marketdata: funding history, now, OI-weighted and the coin x venue matrix, spreads and their history, open interest, its movers and participation, long/short and its matrix, liquidations and their per-coin summary, delistings, carry screener, dated-futures basis, spot and perp trade flow, perp prices, Deribit option flow, trades, candles, skew and DVOL, option chains');

  const P = '/v1/marketdata/perp';
  const EXCHANGE = ['--exchange <venue>', 'Only this venue, lower case (e.g. binance); omit for every venue'];
  // oi and long-short: the series window is --hours before now or --start/--end (both: a 400); none of the three
  // is the newest print per venue.
  const SERIES = [
    ['--hours <n>', 'A series over this many hours before now, 1-8760 (a year); not with --start/--end. Omit --hours, --start and --end for the newest print per venue'],
    ['--start <time>', 'A series from this time, inclusive: ISO-8601 (2026-11-01, 2026-11-01T08:00:00Z) or unix seconds, floored to the interval (default: 7 days before --end)'],
    ['--end <time>', 'A series up to this time, exclusive; same forms as --start (default: now)'],
    ['--interval <i>', 'The series bucket, the last print in each: 1h (default) | 4h | 1d; 4h and 1d start at 00:00 UTC. Only with --hours, --start or --end'],
  ];

  addTool(cmd, 'funding <symbol>', {
    path: `${P}/funding`,
    args: ['symbol'],
    desc: 'Funding-rate history of one perp symbol (e.g. BTC), newest first, every venue or one: rate, interval_h, rate_8h, apr, mark_price, venue_symbol (the venue\'s own name: a stock such as NVDA also brings Hyperliquid HIP-3 xyz:NVDA, io:NVDA and BingX NCSKNVDA2USD; xyz:NVDA alone is that one market)',
    human: (r) => (Array.isArray(r?.funding) ? { ...r, funding: r.funding.map(venueFirst) } : r),
    options: [
      EXCHANGE,
      ['--start <time>', 'From this time, inclusive: ISO-8601 (2026-11-01, 2026-11-01T08:00:00Z) or unix seconds'],
      ['--end <time>', 'Before this time, exclusive; same forms as --start'],
      ['--limit <n>', 'Rows, 1-5000 (default 500)'],
    ],
  });

  addTool(cmd, 'funding-now [symbol]', {
    path: `${P}/funding/current`,
    args: ['symbol'],
    desc: 'Current funding of one symbol on each venue (with 7/30-day average APR, 1/7/30-day sums, oi_usd, venue_symbol); without a symbol, the top 5 cross-venue funding-arbitrage pairs (with age, 7-day stability, 7/30-day average spread). Marks a capped rate and a delisting or reduce-only venue',
    human: (r) => (Array.isArray(r) ? r.map((row) => venueFirst(markLegs(row))) : r),
  });

  addTool(cmd, 'funding-oi [symbol]', {
    path: `${P}/funding/oi-weighted`,
    args: ['symbol'],
    desc: 'Each coin\'s current funding averaged across venues by open interest (rate_8h, apr, oi_usd, venues), largest open interest first; a symbol for one coin',
    options: [['--limit <n>', 'Coins, 1-500 (default 50)']],
    human: rowsOr('rows'),
  });

  addTool(cmd, 'spreads [symbol]', {
    path: `${P}/spreads`,
    args: ['symbol'],
    desc: 'The 10 widest cross-venue price gaps (>= 0.5%): buy on one venue, sell the dearer perp; a symbol gives its one row whatever the gap. Marks a delisting or reduce-only venue',
    human: (r) => (Array.isArray(r) ? r.map(markLegs) : r),
  });

  addTool(cmd, 'spreads-history <symbol>', {
    path: `${P}/spreads/history`,
    args: ['symbol'],
    desc: 'Price of leg A over leg B per bucket, in bps ((A / B - 1) x 10,000), since 2026-05-30: open, close, avg, high/low bounds, samples, bid-ask width',
    options: [
      ['--a <venue>', 'Leg A\'s venue, lower case (e.g. binance)', true],
      ['--b <venue>', 'Leg B\'s venue, lower case (e.g. okx)', true],
      ['--market-a <m>', 'perp (default) | spot'],
      ['--market-b <m>', 'perp (default) | spot'],
      ['--interval <i>', '1h (default) | 4h | 1d; 4h and 1d buckets start at 00:00 UTC'],
      ['--start <time>', 'From this time, inclusive: ISO-8601 or unix seconds, floored to the interval (default: 7 days before --end)'],
      ['--end <time>', 'Before this time, exclusive; same forms (default: now)'],
      ['--level-bps <bps>', 'Adds hold_hours: how many hours in a row, back from hold_last_ts, the hourly avg_bps stayed at or above this level (at most 168)'],
    ],
    names: { a: 'exchange_a', b: 'exchange_b' },
    human: rowsOr('rows'),
  });

  addTool(cmd, 'oi <symbol>', {
    path: `${P}/oi`,
    args: ['symbol'],
    desc: 'Open interest of one perp symbol on each venue, USD notional (stale_venues are never summed in): the newest print, or a series of [ts, oi_usd] per 1h/4h/1d bucket; history from 2026-04-10, at most 10,000 buckets a venue',
    options: [EXCHANGE, ...SERIES],
  });

  addTool(cmd, 'long-short <symbol>', {
    path: `${P}/long-short`,
    args: ['symbol'],
    desc: 'Long/short split of one perp symbol on each venue: the newest print, or a series of [ts, long_short_ratio] per 1h/4h/1d bucket (window as in oi); each venue counts something different (basis): compare a venue with itself',
    options: [EXCHANGE, ...SERIES],
  });

  addTool(cmd, 'liquidations [symbol]', {
    path: `${P}/liquidations`,
    args: ['symbol'],
    desc: 'Forced liquidations on CEX perps, newest first, one row each (side = the liquidated position) or long/short totals per --interval bucket; binance and aster undercount (see coverage)',
    options: [
      ['--exchange <venue>', 'Only this venue: binance, bybit, okx, deribit or aster; omit for every venue'],
      ['--side <s>', 'long | short: only liquidations of this position side'],
      ['--start <time>', 'From this time, inclusive: ISO-8601 or unix seconds'],
      ['--end <time>', 'Before this time, exclusive; same forms as --start'],
      ['--interval <i>', '1m | 5m | 15m | 1h | 4h | 1d: long and short totals per UTC bucket instead of one row each, with max_usd and (with a symbol) avg_price'],
      ['--group <g>', 'exchange: with --interval, one bucket row per venue'],
      ['--min-usd <usd>', 'Only liquidations of at least this notional, USD'],
      ['--limit <n>', 'Rows or buckets, 1-5000 (default 500)'],
    ],
  });

  addTool(cmd, 'liq-summary [symbol]', {
    path: `${P}/liquidations/summary`,
    args: ['symbol'],
    desc: 'Liquidations per coin over a window (the table of vike.io/perp/liquidations), the most liquidated first: long_usd, short_usd, by_exchange, squeeze_bp (liquidated per traded, basis points); --json adds largest_24h, largest_all, next_cursor and coverage',
    options: [
      ['--exchange <venue>', 'Only this venue: binance, bybit, okx, deribit or aster; omit for every venue'],
      ['--window <w>', '1h | 4h | 12h | 24h (default) before --end'],
      ['--end <time>', 'The window\'s end: ISO-8601 or unix seconds, floored to the minute (default: now; Free plan: the last 30 days)'],
      ['--limit <n>', 'Coins a page'],
      ['--cursor <c>', 'next_cursor of the previous answer, verbatim (--json shows it)'],
    ],
    human: rowsOr('rows'),
  });

  addTool(cmd, 'market-status', {
    path: `${P}/market-status`,
    desc: 'Perp markets a venue is delisting or holds reduce-only, soonest delisting first: exchange, symbol, status, delist_ts, since_ts (the table of vike.io/perp/delistings)',
    options: [
      ['--exchange <venue>', 'Only this venue: binance, bybit, okx, bitget, gate, kucoin or aster; omit for every venue'],
      ['--status <s>', 'delisting | reduce_only (default both)'],
    ],
    human: rowsOr('markets'),
  });

  addTool(cmd, 'oi-participation <symbol>', {
    path: `${P}/oi/participation`,
    args: ['symbol'],
    desc: 'Per hour, does the volume open positions or churn them: oi_change_usd (the open interest change in coins at the hour\'s price, so a price move alone is 0) beside taker_volume_usd and the venues with both, oldest first',
    options: [
      EXCHANGE,
      ['--start <time>', 'From this hour, inclusive: ISO-8601 or unix seconds (default: 168 hours before --end; Free plan: the last 30 days)'],
      ['--end <time>', 'Before this hour, exclusive (default: the end of the hour in progress); at most 744 hours after --start'],
    ],
    human: rowsOr('rows'),
  });

  const MATRIX = [
    EXCHANGE,
    ['--limit <n>', 'Rows a page, by symbol then exchange (default 500, max 5000)'],
    ['--cursor <c>', 'next_cursor of the previous answer, verbatim (--json shows it)'],
  ];

  addTool(cmd, 'funding-matrix', {
    path: `${P}/funding/matrix`,
    desc: 'Every coin\'s current funding rate on every venue (the matrix of vike.io/perp/funding): funding_rate, interval_h, rate_8h, apr, capped, next_ts, vol_24h_usd, market_status',
    options: MATRIX,
    human: (r) => (r?.rows?.length ? r.rows.map(markLegs) : r),
  });

  addTool(cmd, 'long-short-matrix', {
    path: `${P}/long-short/matrix`,
    desc: 'Every coin\'s newest long/short print of the last hour on every venue: long_share, short_share, long_short_ratio and basis (what the venue counts: compare a venue with itself)',
    options: MATRIX,
    human: rowsOr('rows'),
  });

  // CEX trade flow: /v1/marketdata/spot/* (spot, or perps with --market perp) and /perp/prices (MCP: cex_trades).
  const S = '/v1/marketdata/spot';
  const MARKET = ['--market <m>', 'spot (default) | perp (mexc and kucoin are not served)'];
  const tradeWindow = (dflt, max = '') => [
    ['--start <time>', `From this time, inclusive: ISO-8601 or unix seconds (default: ${dflt} before --end; Free plan: the last 30 days)`],
    ['--end <time>', `Before this time, exclusive; same forms (default: now)${max}`],
  ];
  const MAX31 = '; at most 31 days after --start';

  addTool(cmd, 'orderflow <symbol>', {
    path: `${S}/orderflow`,
    args: ['symbol'],
    desc: 'Every trade of one coin summed per bucket, oldest first: buy_usd, sell_usd, delta_usd, cum_delta_usd, trade counts, and the trades of $10,000 or more apart (large_*)',
    options: [
      EXCHANGE, MARKET, ...tradeWindow('24 hours'),
      ['--interval <i>', '1m | 5m | 15m | 1h (default) | 4h | 1d; 4h and 1d start at 00:00 UTC'],
      ['--by <b>', 'exchange: one series per venue'],
    ],
    human: rowsOr('rows'),
  });

  addTool(cmd, 'trades [symbol]', {
    path: `${S}/trades`,
    args: ['symbol'],
    desc: 'Trades of $10,000 or more, newest first: ts, exchange, symbol, side (the taker\'s), price, qty, usd_value, size_tier; without a symbol at most 7 days a window',
    options: [
      EXCHANGE, MARKET,
      ['--min-usd <usd>', 'Only trades of at least this many USD'],
      ['--min-tier <t>', 'This tier and larger: small ($10,000) | medium ($50,000) | large ($100,000) | whale ($500,000) | mega ($1,000,000)'],
      ...tradeWindow('24 hours'),
      ['--limit <n>', 'Trades a page, 1-1000 (default 100)'],
      ['--cursor <c>', 'next_cursor of the previous answer, to page back (--json shows it)'],
    ],
    human: rowsOr('trades'),
  });

  addTool(cmd, 'volume-profile <symbol>', {
    path: `${S}/volume-profile`,
    args: ['symbol'],
    desc: 'The trades of $10,000 or more of one coin summed by price level, lowest first: price (the level\'s lower bound), buy_usd, sell_usd, count',
    options: [EXCHANGE, MARKET, ...tradeWindow('24 hours', MAX31), ['--bins <n>', 'Price levels, 5-200 (default 40)']],
    human: rowsOr('levels'),
  });

  addTool(cmd, 'tiers <symbol>', {
    path: `${S}/tiers`,
    args: ['symbol'],
    desc: 'The trades of $10,000 or more of one coin summed per size tier, largest first: buy_usd, sell_usd, delta_usd, buy_count, sell_count',
    options: [EXCHANGE, MARKET, ...tradeWindow('24 hours', MAX31)],
    human: rowsOr('tiers'),
  });

  addTool(cmd, 'divergences <symbol>', {
    path: `${S}/divergences`,
    args: ['symbol'],
    desc: 'The buckets where the venues\' net flow parted most (the 50 newest above --min-spread): buyer_exchange, buyer_delta, seller_exchange, seller_delta, spread (USD)',
    options: [
      MARKET, ...tradeWindow('24 hours', MAX31),
      ['--interval <i>', '1m | 5m (default) | 15m | 1h | 4h | 1d'],
      ['--min-spread <usd>', 'Only buckets whose gap is above this many USD (default 50000)'],
    ],
    human: rowsOr('buckets'),
  });

  addTool(cmd, 'whale-heatmap', {
    path: `${S}/whale-heatmap`,
    desc: 'Trades of --min-usd or more of every coin summed per coin and UTC hour of the day: symbol, hour, buy_usd, sell_usd, delta_usd, count',
    options: [
      EXCHANGE, MARKET, ...tradeWindow('7 days', MAX31),
      ['--min-usd <usd>', 'Only trades of at least this many USD (default 500000)'],
    ],
    human: rowsOr('cells'),
  });

  addTool(cmd, 'perp-prices <symbol>', {
    path: `${P}/prices`,
    args: ['symbol'],
    desc: 'One perp\'s price on each venue per bucket, oldest first: ts, exchange, price (the last ticker reading in the bucket), kept 6 months',
    options: [
      EXCHANGE, ...tradeWindow('7 days'),
      ['--interval <i>', '1m | 5m | 15m | 1h (default) | 4h | 1d; 4h and 1d start at 00:00 UTC'],
    ],
    human: rowsOr('prices'),
  });

  addTool(cmd, 'carry', {
    path: `${P}/carry`,
    desc: 'Carry screener: long one leg, short the other on another venue; price gap plus funding over the horizon as gross_apr and net_apr (fractions), fees_usd, breakeven_h. Marks a capped rate and a delisting or reduce-only venue',
    options: [
      ['--legs <l>', 'all (default) | perp_perp (a perp on each venue) | perp_spot (spot bought, a perp shorted)'],
      ['--direction <d>', 'funding (default: long the lower funding rate, short the higher) | convergence (long the cheaper price, short the dearer)'],
      ['--costs <c>', 'What net_apr subtracts: none | fees | fees_slippage (default)'],
      ['--fee-bps <bps>', 'Taker fee per fill for every venue, 0-100 (default: each venue\'s own); refused with --costs none'],
      ['--slippage-bps <bps>', 'Slippage per fill, 0-100 (default 2); only with --costs fees_slippage'],
      ['--horizon <hours>', 'Hours the pair is held, 1-720 (default 48); sent as horizon_h'],
      ['--min-spread-pct <p>', 'Smallest price gap between the two legs, percent, either sign, 0-25 (default 0)'],
      ['--sort <s>', 'net (default) | gross'],
      ['--limit <n>', 'Rows, 1-500 (default 50)'],
    ],
    names: { horizon: 'horizon_h' },
    human: (r) => (Array.isArray(r?.rows) ? r.rows.map(markLegs) : r),
  });

  addTool(cmd, 'basis [symbol]', {
    path: '/v1/marketdata/futures/basis',
    args: ['symbol'],
    desc: 'Dated futures (quarterly, monthly, weekly) on binance, bybit, okx, deribit, gate and kraken: basis against --ref and apr, the cash-and-carry yield to expiry before fees',
    options: [
      ['--exchange <venue>', 'Only this venue: binance, bybit, okx, deribit, gate or kraken; omit for every venue'],
      ['--ref <r>', 'What the basis is measured against: index (default, the index the contract settles on) | spot | perp (the same venue\'s)'],
      ['--sort <s>', 'apr (default, highest first) | expiry (soonest first)'],
      ['--limit <n>', 'Rows, 1-5000 (default 500)'],
    ],
    human: rowsOr('futures'),
  });

  addTool(cmd, 'options-flow [symbol]', {
    path: '/v1/marketdata/options/flow',
    args: ['symbol'],
    desc: 'Deribit option flow of BTC (default), ETH or SOL, per expiry or per time bucket, then the window\'s total: trades, put_call_ratio, call and put premium in USD, call and put net premium (taker buys minus sells: positive is net buying) and net_premium_usd. History from 2024-12-03',
    options: [
      ['--by <b>', 'expiry (default: one row per expiry, soonest first) | time (one row per --interval bucket, newest first)'],
      ['--interval <i>', '1m | 5m | 15m | 1h (default) | 4h | 1d: the UTC bucket of --by time'],
      ['--start <time>', 'From this time, inclusive: ISO-8601 or unix seconds (default: 24 hours before --end)'],
      ['--end <time>', 'Before this time, exclusive; same forms (default: now); at most 366 days after --start'],
      ['--expiry <date>', 'YYYY-MM-DD: only options expiring that day'],
      ['--limit <n>', 'Rows, 1-5000 (default 500); the total counts every row'],
    ],
    human: flowTable,
  });

  // skew and dvol page back in time: --end = the oldest ts of the previous page (has_more says there is more).
  const VOL_WINDOW = [
    ['--start <time>', 'From this time, inclusive: ISO-8601 or unix seconds (default: 7 days before --end); on the Free plan more than 30 days back is a 403'],
    ['--end <time>', 'Before this time, exclusive; same forms (default: the end of the hour in progress); page back with the oldest ts of the previous page'],
    ['--limit <n>', 'Hours per page, newest first, 1-5000 (default 500)'],
  ];

  addTool(cmd, 'options-skew [currency]', {
    path: '/v1/marketdata/options/skew',
    args: ['currency'],
    desc: 'Deribit implied-vol skew of BTC (default) or ETH per hour at 7, 30 and 90 days, newest first: atm_iv, iv_call_25, iv_put_25, rr_25 (25-delta risk reversal, negative = puts dearer), bf_25 (butterfly), in vol points; from December 2026',
    options: [['--tenor <days>', '7 | 30 | 90 (default all three)'], ...VOL_WINDOW],
    human: rowsOr('items'),
  });

  addTool(cmd, 'options-dvol [currency]', {
    path: '/v1/marketdata/options/dvol',
    args: ['currency'],
    desc: 'Deribit\'s DVOL, the 30-day implied volatility index of BTC (default) or ETH, as hourly open/high/low/close in vol points, newest first, from 2021-03-24',
    options: VOL_WINDOW,
    human: rowsOr('items'),
  });

  const OPT_TYPE = ['--type <t>', 'C (calls) | P (puts); default both'];

  addTool(cmd, 'options-chain [currency]', {
    path: '/v1/marketdata/options/chain',
    args: ['currency'],
    desc: 'One venue\'s option chain at one snapshot of BTC (default), ETH or SOL (bybit only), by expiry, strike and type: bid, ask, mark, iv, greeks (bybit), oi, vol_24h; bybit near-money up to 8 days every minute, deribit every listed option hourly from December 2026',
    options: [
      ['--venue <v>', 'bybit (default) | deribit'],
      ['--expiry <date>', 'YYYY-MM-DD: only this expiry'],
      OPT_TYPE,
      ['--at <time>', 'The chain as it stood at this time, ISO-8601 or unix seconds (default: now; Free plan: the last 30 days)'],
      ['--limit <n>', 'Contracts, by expiry then strike'],
    ],
    human: rowsOr('contracts'),
  });

  addTool(cmd, 'options-trades [currency]', {
    path: '/v1/marketdata/options/trades',
    args: ['currency'],
    desc: 'Every Deribit option trade of BTC (default), ETH or SOL, newest first: instrument, expiry, strike, type, price, iv, mark_price, index_price, size, usd, direction (the taker\'s); history from 2024-12-03',
    options: [
      ['--instrument <name>', 'One option by Deribit\'s name, e.g. BTC-25DEC26-100000-C (sets the currency)'],
      ['--expiry <date>', 'YYYY-MM-DD: only options expiring that day'],
      ['--strike <n>', 'Only this strike'],
      OPT_TYPE,
      ['--start <time>', 'From this time, inclusive: ISO-8601 or unix seconds (default: 24 hours before --end; Free plan: the last 30 days)'],
      ['--end <time>', 'Before this time, exclusive (default: now); at most 7 days after --start for a whole currency'],
      ['--min-usd <usd>', 'Only prints of at least this many USD'],
      ['--limit <n>', 'Prints a page'],
      ['--cursor <c>', 'next_cursor of the previous answer, to page back (--json shows it)'],
    ],
    human: rowsOr('trades'),
  });

  addTool(cmd, 'options-ohlcv <instrument>', {
    path: '/v1/marketdata/options/ohlcv',
    args: ['instrument'],
    desc: 'One Deribit option\'s candles from its trades, oldest first: open, high, low, close (as Deribit quotes them), iv_open, iv_close, volume, usd, trades; history from 2024-12-03',
    options: [
      ['--interval <i>', '1h | 4h | 1d; 4h and 1d start at 00:00 UTC'],
      ['--start <time>', 'From this time, inclusive: ISO-8601 or unix seconds (default: 7 days before --end; Free plan: the last 30 days)'],
      ['--end <time>', 'Before this time, exclusive (default: now)'],
    ],
    human: rowsOr('candles'),
  });

  addTool(cmd, 'oi-movers', {
    path: `${P}/oi/movers`,
    desc: 'The coins whose open interest, summed over the venues of md oi, rose and fell most over 1h, 4h or 24h: oi_usd, chg_1h_pct, chg_4h_pct, chg_24h_pct (percent), vol_24h_usd, venues',
    options: [
      ['--window <w>', 'Rank by the change over 1h | 4h (default) | 24h'],
      ['--min-oi-usd <usd>', 'Only coins with at least this much open interest in USD (default 10000000)'],
      ['--limit <n>', 'Coins in rising and in falling, 1-100 (default 10)'],
    ],
    human: moversRows,
  });
}

// Table view of a movers answer (md oi-movers, hl oi-movers): `rising` then `falling`, each row marked by its side;
// with neither, the whole answer, so its `note` shows.
export function moversRows(r) {
  const rows = [...(r?.rising ?? []).map((x) => ({ side: 'rising', ...x })),
    ...(r?.falling ?? []).map((x) => ({ side: 'falling', ...x }))];
  return rows.length ? rows : r;
}

// Table view of options-flow: the rows (`expiries`, or `buckets` with --by time) in fewer columns, then the
// window's `total` as a last row labelled "total"; with no rows, the whole answer, so its `notes` show.
const FLOW_COLS = ['trades', 'put_call_ratio', 'call_premium_usd', 'put_premium_usd', 'call_net_premium_usd',
  'put_net_premium_usd', 'net_premium_usd'];
export function flowTable(r) {
  const [key, rows] = r?.buckets ? ['ts', r.buckets] : ['expiry', r?.expiries];
  if (!rows?.length) return r;
  const pick = (row, label) => Object.fromEntries([[key, label], ...FLOW_COLS.map((c) => [c, row[c]])]);
  return [...rows.map((row) => pick(row, row[key])), ...(r.total ? [pick(r.total, 'total')] : [])];
}

// Table view of a funding row: venue_symbol, the venue's own name for the perp (NCSKNVDA2USD, xyz:NVDA), right after
// its exchange, so two Hyperliquid HIP-3 markets of one stock read apart.
export function venueFirst(row) {
  if (!row || !('venue_symbol' in row) || !('exchange' in row)) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'venue_symbol') continue;
    out[k] = v;
    if (k === 'exchange') out.venue_symbol = row.venue_symbol;
  }
  return out;
}

// Table view of the rows under `key`; with none, the whole answer, so its `note` shows.
const rowsOr = (key) => (r) => (r?.[key]?.length ? r[key] : r);

// Table view of a leg: "capped" after a rate at the venue's published cap or floor, the interval as
// published ("8h assumed" when the venue publishes none), and the venue's market status after its name
// ("binance (delisting 2026-12-05)", "bybit (reduce_only)"). --json keeps the raw fields.
export function markLegs(row) {
  const out = { ...row };
  for (const p of ['', 'long_', 'short_', 'buy_', 'sell_']) {
    const rate = [`${p}funding_rate`, `${p}daily_pct`].find((k) => k in out);
    if (out[`${p}capped`] === true && rate) out[rate] = `${typeof out[rate] === 'number' ? fmtNum(out[rate]) : out[rate]} capped`;
    delete out[`${p}capped`];
    if (`${p}interval_src` in out) {
      const h = out[`${p}interval_h`];
      out[`${p}interval_h`] = h == null ? null : `${h}h${out[`${p}interval_src`] === 'default' ? ' assumed' : ''}`;
      delete out[`${p}interval_src`];
    }
    const venue = [`${p}exchange`, `${p}venue`].find((k) => k in out);
    if (venue && (`${p}market_status` in out || `${p}delist_ts` in out)) {
      const status = out[`${p}market_status`];
      const ts = out[`${p}delist_ts`];
      const date = ts ? new Date(ts * 1000).toISOString().slice(0, 10) : null;
      if (status || date) out[venue] = `${out[venue]} (${[status ?? 'delisting', date].filter(Boolean).join(' ')})`;
      delete out[`${p}market_status`];
      delete out[`${p}delist_ts`];
    }
  }
  return out;
}
