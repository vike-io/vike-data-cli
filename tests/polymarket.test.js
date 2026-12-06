// `polymarket chainlink-prices <symbol>` must call polymarket_chainlink_prices with the symbol and
// the given flags under their snake_case names, and send no flag that was not given (the server's
// defaults stay the defaults). fetch is mocked; nothing leaves the machine.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';
import { registerPolymarket, unusualRows } from '../src/commands/polymarket.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function run(args) {
  vi.stubEnv('VIKE_API_KEY', 'vk_test');
  vi.stubEnv('VIKE_MCP_URL', 'https://mcp.invalid/mcp');
  const fetchMock = vi.fn(async () => ({
    status: 200,
    text: async () => JSON.stringify({
      jsonrpc: '2.0', id: 1,
      result: { content: [{ type: 'text', text: JSON.stringify({ rows: [], has_more: false, next_cursor: null }) }] },
    }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const program = new Command();
  registerPolymarket(program);
  await program.parseAsync(['node', 'vike-data', 'polymarket', ...args]);
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

describe('polymarket chainlink-prices', () => {
  it('sends the symbol and every given flag to polymarket_chainlink_prices', async () => {
    const body = await run([
      'chainlink-prices', 'btc', '--series', 'twap60', '--interval', '15m',
      '--from-ms', '1794268800000', '--to-ms', '1794355200000', '--cursor', 'c1', '--limit', '96', '--json',
    ]);
    expect(body.params.name).toBe('polymarket_chainlink_prices');
    expect(body.params.arguments).toEqual({
      symbol: 'btc', series: 'twap60', interval: '15m',
      from_ms: '1794268800000', to_ms: '1794355200000', cursor: 'c1', limit: '96',
    });
  });

  it('sends only the symbol when no flag is given', async () => {
    const body = await run(['chainlink-prices', 'eth', '--json']);
    expect(body.params.arguments).toEqual({ symbol: 'eth' });
  });
});

describe('polymarket smart-money', () => {
  it('sends no flag that was not given: each mode keeps the server defaults', async () => {
    expect((await run(['smart-money', '--json'])).params.arguments).toEqual({});
  });

  it('--mode feed sends the window, filters and cursor', async () => {
    const body = await run([
      'smart-money', '--mode', 'feed', '--from-ms', '1796083200000', '--to-ms', '1796169600000', '--side', 'BUY',
      '--category', 'Crypto', '--min-trade-usd', '1000', '--min-pnl', '5000', '--cursor', 'c1', '--limit', '200', '--json',
    ]);
    expect(body.params.name).toBe('polymarket_smart_money');
    expect(body.params.arguments).toEqual({
      mode: 'feed', from_ms: '1796083200000', to_ms: '1796169600000', side: 'BUY', category: 'Crypto',
      min_trade_usd: '1000', min_pnl: '5000', cursor: 'c1', limit: '200',
    });
  });

  it('--mode unusual sends block, wallet and condition_id', async () => {
    const w = '0x' + '1'.repeat(40);
    const c = '0x' + 'a'.repeat(64);
    const body = await run(['smart-money', '--mode', 'unusual', '--block', 'resolved', '--wallet', w, '--condition-id', c, '--json']);
    expect(body.params.arguments).toEqual({ mode: 'unusual', block: 'resolved', wallet: w, condition_id: c });
  });

  it('the unusual table: position rows in the readable columns; any other answer as served', () => {
    const row = { wallet: '0xw', condition_id: '0xc', question: 'Q?', outcome: 'Yes', usd: 5000, avg_price: 0.1,
      score: 7, signals: [['new wallet', 3]], luck_p: 0.01 };
    expect(unusualRows({ asof: 't', total: 1, rows: [row] })).toEqual([
      { wallet: '0xw', condition_id: '0xc', question: 'Q?', outcome: 'Yes', usd: 5000, avg_price: 0.1, score: 7 },
    ]);
    const accuracy = { rows: [{ band: '5+', positions: 10, won_pct: 20 }] };
    expect(unusualRows(accuracy)).toBe(accuracy);
    const feed = { trades: [], has_more: false, next_cursor: null };
    expect(unusualRows(feed)).toBe(feed);
  });
});
