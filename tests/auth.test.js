// Browser sign-in (OAuth + PKCE, loopback redirect) and the credential each request sends. fetch is mocked and
// ~/.vike is a temp dir: nothing leaves the machine. The only sockets are the login's listener on 127.0.0.1 and the
// requests that play the browser's redirect to it.

import { createHash } from 'node:crypto';
import { createServer, get } from 'node:http';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import {
  authHeaders, describeCredential, getCredential, readConfig, saveApiKey, saveOAuth,
} from '../src/auth.js';
import { browserLogin, pkce } from '../src/oauth.js';
import { callTool } from '../src/mcp-client.js';
import { registerLogin, registerLogout, registerWhoami } from '../src/commands/auth.js';

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal();
  const { mkdtempSync } = await vi.importActual('node:fs');
  const { join: joinPath } = await vi.importActual('node:path');
  const home = mkdtempSync(joinPath(os.tmpdir(), 'vike-auth-test-'));
  return { ...os, homedir: () => home, default: { ...os, homedir: () => home } };
});

// renameSync passes through unless a test queues a failure (mockImplementationOnce: nothing leaks into the next test).
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const busy = () => { throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); };

const DIR = join(homedir(), '.vike');
const CONFIG = join(DIR, 'config.json');
// A sign-in saved before 2026-12-07, when vike.io itself was the sign-in server: no issuer, no endpoints, a client secret.
const CLIENT = { client_id: 'vk_cid_saved', client_secret: 'vk_csk_saved', redirect_uri: 'http://127.0.0.1:1/callback' };
// The sign-in server data.vike.io names now, and a client saved from it: public, so no secret.
const RESOURCE = 'https://data.vike.io/.well-known/oauth-protected-resource';
const SERVER = {
  issuer: 'https://signin.invalid',
  token_endpoint: 'https://signin.invalid/oauth2/token',
  revocation_endpoint: 'https://signin.invalid/oauth2/revoke',
};
const METADATA = 'https://signin.invalid/.well-known/oauth-authorization-server';
const REGISTER = 'https://signin.invalid/oauth2/register';
const NEW_CLIENT = { client_id: 'client_saved', redirect_uri: 'http://127.0.0.1:1/callback', ...SERVER };
const TOKENS = { access_token: 'vk_oat_new', token_type: 'Bearer', expires_in: 3600, refresh_token: 'vk_ort_new' };
const at = (ms) => new Date(Date.now() + ms).toISOString();

function oauthConfig(o = {}) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({
    oauth: { ...CLIENT, access_token: 'vk_oat_old', refresh_token: 'vk_ort_old', expires_at: at(3600_000), ...o },
  }));
}

const reply = (status, body) => ({
  status, ok: status < 400, json: async () => body, text: async () => JSON.stringify(body),
});
const form = (init) => Object.fromEntries(new URLSearchParams(String(init.body)));

function mockFetch(handler) {
  const fn = vi.fn(async (url, init = {}) => handler(String(url), init));
  vi.stubGlobal('fetch', fn);
  return fn;
}

// The servers' side of a browser login: who signs users in, the registration and the code exchange.
const server = (url, init) => {
  if (url === RESOURCE) {
    return reply(200, {
      resource: 'https://data.vike.io/mcp', authorization_servers: [SERVER.issuer], scopes_supported: ['profile', 'email'],
    });
  }
  if (url === METADATA) {
    return reply(200, { ...SERVER, authorization_endpoint: 'https://signin.invalid/oauth2/authorize', registration_endpoint: REGISTER });
  }
  if (url === REGISTER) return reply(201, { client_id: 'client_new' });
  if (url === SERVER.token_endpoint) return reply(200, TOKENS);
  throw new Error(`unexpected request ${url} ${init.method}`);
};
const sent = (fetchMock, url) => fetchMock.mock.calls.filter(([u]) => u === url).map(([, init]) => init.body);
const registered = (fetchMock) => sent(fetchMock, REGISTER).map((body) => JSON.parse(body));

// Plays the browser: vike.io sends it back to the loopback redirect_uri with these query parameters.
function browser(query = (u) => ({ code: 'vk_oac_1', state: u.searchParams.get('state') })) {
  const seen = [];
  const open = (url) => {
    const u = new URL(url);
    seen.push(u);
    const back = new URL(u.searchParams.get('redirect_uri'));
    for (const [k, v] of Object.entries(query(u))) back.searchParams.set(k, v);
    get(back, (res) => res.resume()).on('error', () => {});
  };
  return { open, seen };
}

async function listening(port = 0) {
  const s = createServer();
  await new Promise((r) => s.listen(port, '127.0.0.1', r));
  return s;
}

async function freePort() {
  const s = await listening();
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

beforeEach(() => {
  rmSync(DIR, { recursive: true, force: true });
  vi.stubEnv('VIKE_API_KEY', '');
  vi.stubEnv('VIKE_MCP_URL', 'https://mcp.invalid/mcp');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('browser login', () => {
  it('pkce: a 43-character verifier and its S256 challenge, new each time', () => {
    const a = pkce();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.challenge).toBe(createHash('sha256').update(a.verifier).digest('base64url'));
    expect(pkce().verifier).not.toBe(a.verifier);
  });

  it('no saved client: signs in at the server data.vike.io names, on a free port, with PKCE and no secret', async () => {
    const fetchMock = mockFetch(server);
    const { open, seen } = browser();
    const o = await browserLogin({ open });

    expect(o.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(registered(fetchMock)).toEqual([{
      client_name: 'vike-data CLI', redirect_uris: [o.redirect_uri], scope: 'profile email', token_endpoint_auth_method: 'none',
    }]);

    const authorize = seen[0];
    expect(authorize.origin + authorize.pathname).toBe('https://signin.invalid/oauth2/authorize');
    const q = Object.fromEntries(authorize.searchParams);
    expect(q).toMatchObject({
      response_type: 'code', client_id: 'client_new', redirect_uri: o.redirect_uri,
      code_challenge_method: 'S256', scope: 'profile email', resource: 'https://data.vike.io/mcp',
    });
    expect(q.state).toMatch(/^[A-Za-z0-9_-]{22}$/);

    const exchange = Object.fromEntries(sent(fetchMock, SERVER.token_endpoint)[0]);
    expect(exchange).toEqual({
      grant_type: 'authorization_code', code: 'vk_oac_1', redirect_uri: o.redirect_uri, client_id: 'client_new',
      code_verifier: exchange.code_verifier, resource: 'https://data.vike.io/mcp',
    });
    expect(createHash('sha256').update(exchange.code_verifier).digest('base64url')).toBe(q.code_challenge);
    expect(o).toEqual({
      ...SERVER, client_id: 'client_new', redirect_uri: o.redirect_uri,
      access_token: 'vk_oat_new', refresh_token: 'vk_ort_new', expires_at: o.expires_at,
    });
    expect(Date.parse(o.expires_at) - Date.now()).toBeGreaterThan(3500_000);
  });

  it('a saved client is re-used on its own port: checked, not registered again', async () => {
    const saved = { ...NEW_CLIENT, redirect_uri: `http://127.0.0.1:${await freePort()}/callback` };
    const fetchMock = mockFetch((url, init) => (url === SERVER.token_endpoint && !form(init).code
      ? reply(400, { error: 'invalid_request' })        // the client check: a known client
      : server(url, init)));
    const o = await browserLogin({ saved, open: browser().open });
    expect(registered(fetchMock)).toEqual([]);
    expect(sent(fetchMock, SERVER.token_endpoint)).toHaveLength(2);
    expect(o).toMatchObject({ client_id: 'client_saved', redirect_uri: saved.redirect_uri, access_token: 'vk_oat_new' });
  });

  it('a saved client the server no longer knows: a new one on the same port', async () => {
    const saved = { ...NEW_CLIENT, redirect_uri: `http://127.0.0.1:${await freePort()}/callback` };
    const fetchMock = mockFetch((url, init) => (url === SERVER.token_endpoint && !form(init).code
      ? reply(401, { error: 'invalid_client' })
      : server(url, init)));
    const o = await browserLogin({ saved, open: browser().open });
    expect(registered(fetchMock).map((c) => c.redirect_uris)).toEqual([[saved.redirect_uri]]);
    expect(o).toMatchObject({ client_id: 'client_new', redirect_uri: saved.redirect_uri });
  });

  it('a client saved from the old vike.io server is not sent to the new one: a new client, no old secret kept', async () => {
    const saved = { ...CLIENT, redirect_uri: `http://127.0.0.1:${await freePort()}/callback` };
    const fetchMock = mockFetch(server);
    const o = await browserLogin({ saved, open: browser().open });
    expect(registered(fetchMock)).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([, init]) => String(init.body).includes('vk_c'))).toBe(false);
    expect(o).toMatchObject({ client_id: 'client_new', issuer: SERVER.issuer });
    expect(o).not.toHaveProperty('client_secret');
  });

  it('the saved port is busy: a new client on a free port', async () => {
    const busy = await listening();
    try {
      const saved = { ...NEW_CLIENT, redirect_uri: `http://127.0.0.1:${busy.address().port}/callback` };
      const fetchMock = mockFetch(server);
      const o = await browserLogin({ saved, open: browser().open });
      expect(o.client_id).toBe('client_new');
      expect(o.redirect_uri).not.toBe(saved.redirect_uri);
      expect(registered(fetchMock).map((c) => c.redirect_uris)).toEqual([[o.redirect_uri]]);
    } finally {
      busy.close();
    }
  });

  it('metadata that names no server, or a server that names another issuer: an error, nothing registered', async () => {
    let fetchMock = mockFetch((url, init) => (url === RESOURCE ? reply(200, {}) : server(url, init)));
    await expect(browserLogin({ open: () => {} })).rejects.toThrow(/names no sign-in server/);
    expect(registered(fetchMock)).toEqual([]);
    fetchMock = mockFetch((url, init) => (url === METADATA ? reply(200, { ...SERVER, issuer: 'https://other.invalid' }) : server(url, init)));
    await expect(browserLogin({ open: () => {} })).rejects.toThrow(/another issuer/);
    expect(registered(fetchMock)).toEqual([]);
  });

  it('a redirect with another state gets an error page and the wait goes on', async () => {
    const fetchMock = mockFetch(server);
    const statuses = [];
    const open = (url) => {
      const u = new URL(url);
      const back = u.searchParams.get('redirect_uri');
      get(`${back}?code=forged&state=wrong`, (res) => {
        statuses.push(res.statusCode);
        res.resume();
        get(`${back}?code=vk_oac_1&state=${u.searchParams.get('state')}`, (r) => r.resume()).on('error', () => {});
      }).on('error', () => {});
    };
    await browserLogin({ open });
    expect(statuses[0]).toBe(400);
    expect(form(fetchMock.mock.calls.at(-1)[1]).code).toBe('vk_oac_1');
  });

  it('error=access_denied with our state ends the login with that error', async () => {
    mockFetch(server);
    const { open } = browser((u) => ({ error: 'access_denied', state: u.searchParams.get('state') }));
    await expect(browserLogin({ open })).rejects.toThrow(/access_denied/);
  });

  it('--port: that port and a client registered for it; --no-browser prints the ssh -L hint for it', async () => {
    const port = await freePort();
    const fetchMock = mockFetch(server);
    const { open } = browser();
    const lines = [];
    const o = await browserLogin({
      port,
      browser: false,
      log: (line) => {        // nothing opens the URL with --no-browser: play the browser from the printed one
        lines.push(line);
        const url = line.match(/https:\/\/signin\.invalid\/oauth2\/authorize\S+/);
        if (url) open(url[0]);
      },
    });
    expect(o.redirect_uri).toBe(`http://127.0.0.1:${port}/callback`);
    expect(registered(fetchMock).map((c) => c.redirect_uris)).toEqual([[o.redirect_uri]]);
    expect(lines.join('\n')).toContain(`ssh -L ${port}:127.0.0.1:${port}`);
  });

  it('--port that is taken: a clear error, nothing registered', async () => {
    const taken = await listening();
    try {
      const fetchMock = mockFetch(server);
      await expect(browserLogin({ port: taken.address().port, open: () => {} })).rejects.toThrow(/choose another --port/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      taken.close();
    }
  });

  it('no answer from the browser: a timeout that says to log in again', async () => {
    mockFetch(server);
    await expect(browserLogin({ open: () => {}, timeoutMs: 50 })).rejects.toThrow(/Run `vike-data login` again/);
  });
});

describe('credential', () => {
  it('headers: X-API-KEY for a key, a bearer for a browser login; env key > saved key > browser login', () => {
    expect(authHeaders({ type: 'api_key', value: 'vk_k' })).toEqual({ 'X-API-KEY': 'vk_k' });
    expect(authHeaders({ type: 'oauth', value: 'vk_oat_t' })).toEqual({ Authorization: 'Bearer vk_oat_t' });
    expect(describeCredential()).toBeNull();
    oauthConfig();
    expect(describeCredential()).toMatchObject({ type: 'oauth', value: 'vk_oat_old' });
    saveApiKey('vk_saved_key_123');
    expect(describeCredential()).toMatchObject({ type: 'api_key', value: 'vk_saved_key_123', source: 'config' });
    vi.stubEnv('VIKE_API_KEY', 'vk_env_key_456');
    expect(describeCredential()).toMatchObject({ type: 'api_key', value: 'vk_env_key_456', source: 'env' });
  });

  it('one credential at a time: a key drops the tokens (the client stays), a browser login drops the key', () => {
    oauthConfig();
    saveApiKey('vk_k');
    expect(readConfig().oauth).toEqual(CLIENT);
    saveOAuth({ ...CLIENT, access_token: 'a', refresh_token: 'r', expires_at: at(3600_000) });
    expect(readConfig().api_key).toBeUndefined();
    expect(readConfig().oauth.refresh_token).toBe('r');
  });

  it('a fresh token is sent as is; one expiring within a minute is refreshed and saved', async () => {
    oauthConfig();
    const fetchMock = mockFetch(() => reply(200, TOKENS));
    expect((await getCredential()).value).toBe('vk_oat_old');
    expect(fetchMock).not.toHaveBeenCalled();

    oauthConfig({ expires_at: at(30_000) });
    expect((await getCredential()).value).toBe('vk_oat_new');
    expect(fetchMock.mock.calls[0][0]).toBe('https://vike.io/oauth/token');
    expect(form(fetchMock.mock.calls[0][1])).toEqual({
      grant_type: 'refresh_token', refresh_token: 'vk_ort_old', client_id: 'vk_cid_saved', client_secret: 'vk_csk_saved',
    });
    expect(readConfig().oauth).toMatchObject({ ...CLIENT, access_token: 'vk_oat_new', refresh_token: 'vk_ort_new' });
    if (process.platform !== 'win32') expect(statSync(CONFIG).mode & 0o777).toBe(0o600);
    expect(existsSync(join(DIR, 'refresh.lock'))).toBe(false);
  });

  it('a sign-in at the new server is refreshed there, with no client secret', async () => {
    oauthConfig({ ...NEW_CLIENT, client_secret: undefined, expires_at: at(30_000) });
    const fetchMock = mockFetch(() => reply(200, TOKENS));
    expect((await getCredential()).value).toBe('vk_oat_new');
    expect(fetchMock.mock.calls[0][0]).toBe(SERVER.token_endpoint);
    expect(form(fetchMock.mock.calls[0][1]))
      .toEqual({ grant_type: 'refresh_token', refresh_token: 'vk_ort_old', client_id: 'client_saved' });
    expect(readConfig().oauth).toMatchObject({ ...NEW_CLIENT, access_token: 'vk_oat_new', refresh_token: 'vk_ort_new' });
  });

  it('callTool: a bearer refused with 401 is refreshed once and the call sent again', async () => {
    oauthConfig();
    const fetchMock = mockFetch((url, init) => {
      if (url === 'https://vike.io/oauth/token') return reply(200, TOKENS);
      return init.headers.Authorization === 'Bearer vk_oat_new'
        ? reply(200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"ok":1}' }] } })
        : reply(401, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Invalid or missing API key' } });
    });
    expect(await callTool('wallet_ens', {})).toEqual({ ok: 1 });
    const mcp = fetchMock.mock.calls.filter(([u]) => u === 'https://mcp.invalid/mcp').map(([, i]) => i.headers);
    expect(mcp.map((h) => h.Authorization)).toEqual(['Bearer vk_oat_old', 'Bearer vk_oat_new']);
    expect(mcp.some((h) => 'X-API-KEY' in h)).toBe(false);
  });

  it('callTool: a key refused with 401 is not retried', async () => {
    vi.stubEnv('VIKE_API_KEY', 'vk_bad');
    const fetchMock = mockFetch(() => reply(401, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Invalid or missing API key' } }));
    await expect(callTool('wallet_ens', {})).rejects.toThrow(/Invalid or missing API key/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ 'X-API-KEY': 'vk_bad' });
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it('a refused refresh re-reads the config: another process saved new tokens meanwhile', async () => {
    oauthConfig({ expires_at: at(-1000) });
    const fetchMock = mockFetch(() => {
      oauthConfig({ access_token: 'vk_oat_other', refresh_token: 'vk_ort_other' });   // it won the rotation
      return reply(400, { error: 'invalid_grant', error_description: 'refresh_token revoked' });
    });
    expect((await getCredential()).value).toBe('vk_oat_other');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a refused refresh with nothing new in the config: log in again', async () => {
    oauthConfig({ expires_at: at(-1000) });
    mockFetch(() => reply(400, { error: 'invalid_grant' }));
    await expect(getCredential()).rejects.toThrow(/Run `vike-data login` again/);
  });

  it('vike.io unreachable: the error says so and the tokens stay', async () => {
    oauthConfig({ expires_at: at(-1000) });
    mockFetch(() => { throw new TypeError('fetch failed'); });
    await expect(getCredential()).rejects.toThrow(/Could not reach https:\/\/vike\.io/);
    expect(readConfig().oauth.refresh_token).toBe('vk_ort_old');
  });

  it('two refreshes at once: one request (the lock), both get the new token', async () => {
    oauthConfig({ expires_at: at(-1000) });
    const fetchMock = mockFetch(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return reply(200, TOKENS);
    });
    const [a, b] = await Promise.all([getCredential(), getCredential()]);
    expect([a.value, b.value]).toEqual(['vk_oat_new', 'vk_oat_new']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('no expires_at: the token is used as is; only a 401 (stale) refreshes it', async () => {
    oauthConfig({ expires_at: undefined });
    const fetchMock = mockFetch(() => reply(200, TOKENS));
    expect((await getCredential()).value).toBe('vk_oat_old');
    expect((await getCredential()).value).toBe('vk_oat_old');
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await getCredential({ stale: 'vk_oat_old' })).value).toBe('vk_oat_new');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a rename refused twice (antivirus, indexer) is retried; the rotated token reaches disk', async () => {
    oauthConfig({ expires_at: at(-1000) });
    mockFetch(() => reply(200, TOKENS));
    vi.mocked(renameSync).mockImplementationOnce(busy).mockImplementationOnce(busy);
    expect((await getCredential()).value).toBe('vk_oat_new');
    expect(readConfig().oauth.refresh_token).toBe('vk_ort_new');
    expect(readdirSync(DIR).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a rename that keeps failing falls back to writing in place, and the temp file is removed', async () => {
    oauthConfig({ expires_at: at(-1000) });
    mockFetch(() => reply(200, TOKENS));
    vi.mocked(renameSync).mockImplementationOnce(busy).mockImplementationOnce(busy).mockImplementationOnce(busy);
    expect((await getCredential()).value).toBe('vk_oat_new');
    expect(readConfig().oauth).toMatchObject({ ...CLIENT, access_token: 'vk_oat_new', refresh_token: 'vk_ort_new' });
    expect(readdirSync(DIR).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('an unreadable config throws (no quote of its content) and is never overwritten', async () => {
    mkdirSync(DIR, { recursive: true });
    const broken = '{"oauth": {"client_secret": "vk_csk_secret", "refresh_token": "vk_ort_secret",}';
    writeFileSync(CONFIG, broken);
    for (const call of [() => describeCredential(), () => saveApiKey('vk_k'), () => saveOAuth({ ...CLIENT })]) {
      expect(call).toThrow(/config unreadable at .*config\.json/);
      try { call(); } catch (err) { expect(err.message).not.toMatch(/vk_csk_secret|vk_ort_secret/); }
    }
    await expect(getCredential()).rejects.toThrow(/config unreadable/);
    expect(readFileSync(CONFIG, 'utf8')).toBe(broken);
  });

  it('a stale lock (its process died) is taken over: one refresh, no lock left behind', async () => {
    oauthConfig({ expires_at: at(-1000) });
    const lock = join(DIR, 'refresh.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const fetchMock = mockFetch(() => reply(200, TOKENS));
    expect((await getCredential()).value).toBe('vk_oat_new');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(DIR).filter((f) => f.startsWith('refresh.lock'))).toEqual([]);
  });

  it('a live lock that is never released: the refresh throws instead of going on without it', async () => {
    oauthConfig({ expires_at: at(-1000) });
    const lock = join(DIR, 'refresh.lock');
    writeFileSync(lock, '');
    const later = new Date(Date.now() + 3600_000);    // never stale, whatever the fake clock says
    utimesSync(lock, later, later);
    const fetchMock = mockFetch(() => reply(200, TOKENS));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const result = expect(getCredential()).rejects.toThrow(/Another vike-data process holds .*refresh\.lock .*; try again/);
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(lock)).toBe(true);
  });
});

describe('whoami / logout', () => {
  async function run(register, args) {
    const program = new Command();
    register(program);
    await program.parseAsync(['node', 'vike-data', ...args]);
  }

  it('whoami masks the token; logout revokes both tokens and keeps the client', async () => {
    oauthConfig({ access_token: 'vk_oat_abcdefghijklmnop' });
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await run(registerWhoami, ['whoami']);
    expect(out.mock.calls[0][0]).not.toContain('abcdefghijklmnop');
    expect(JSON.parse(out.mock.calls[0][0]))
      .toMatchObject({ authenticated: true, auth: 'oauth', source: 'config', token: 'vk_oat_a...mnop' });

    const fetchMock = mockFetch(() => reply(200, {}));
    await run(registerLogout, ['logout']);
    expect(fetchMock.mock.calls.map(([u, i]) => [u, form(i).token, form(i).token_type_hint, form(i).client_id])).toEqual([
      ['https://vike.io/oauth/revoke', 'vk_ort_old', 'refresh_token', 'vk_cid_saved'],
      ['https://vike.io/oauth/revoke', 'vk_oat_abcdefghijklmnop', 'access_token', 'vk_cid_saved'],
    ]);
    expect(JSON.parse(out.mock.calls[1][0])).toEqual({ ok: true, revoked: true, cleared: true });
    expect(readConfig().oauth).toEqual(CLIENT);
  });

  it('logout of a sign-in at the new server revokes there', async () => {
    oauthConfig({ ...NEW_CLIENT, client_secret: undefined });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const fetchMock = mockFetch(() => reply(200, {}));
    await run(registerLogout, ['logout']);
    expect(fetchMock.mock.calls.map(([u, i]) => [u, form(i)])).toEqual([
      [SERVER.revocation_endpoint, { token: 'vk_ort_old', token_type_hint: 'refresh_token', client_id: 'client_saved' }],
      [SERVER.revocation_endpoint, { token: 'vk_oat_old', token_type_hint: 'access_token', client_id: 'client_saved' }],
    ]);
    expect(readConfig().oauth).toEqual(NEW_CLIENT);
  });

  it('logout: a server that cannot revoke its short-lived access token still counts as revoked, its refresh token not', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    for (const refused of ['access_token', 'refresh_token']) {
      oauthConfig({ ...NEW_CLIENT, client_secret: undefined });
      mockFetch((url, init) => (form(init).token_type_hint === refused
        ? reply(400, { error: 'unsupported_token_type' })
        : reply(200, {})));
      await run(registerLogout, ['logout']);
    }
    expect(out.mock.calls.map(([line]) => JSON.parse(line).revoked)).toEqual([true, false]);
  });

  it('logout: a failed refresh-token revoke still revokes the access token, says revoked false and where to revoke', async () => {
    oauthConfig();
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const fetchMock = mockFetch((url, init) => (form(init).token_type_hint === 'refresh_token'
      ? reply(503, {})
      : reply(200, {})));
    await run(registerLogout, ['logout']);
    expect(fetchMock.mock.calls.map(([, i]) => form(i).token_type_hint)).toEqual(['refresh_token', 'access_token']);
    expect(JSON.parse(out.mock.calls[0][0])).toEqual({ ok: true, revoked: false, cleared: true });
    expect(err.mock.calls.join('')).toMatch(/Connected Apps at https:\/\/vike\.io\/account\?tab=api-keys/);
    expect(readConfig().oauth).toEqual(CLIENT);
  });

  it('VIKE_API_KEY set: login --api-key and logout say it still wins', async () => {
    vi.stubEnv('VIKE_API_KEY', 'vk_env_key_456');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await run(registerLogin, ['login', '--api-key', 'vk_saved_key_123']);
    expect(err.mock.calls.join('')).toMatch(/VIKE_API_KEY is set: commands keep using it instead of the saved key/);
    err.mockClear();
    await run(registerLogout, ['logout']);
    expect(err.mock.calls.join('')).toMatch(/VIKE_API_KEY is set: commands keep using it after this logout/);
    expect(err.mock.calls.join('')).not.toContain('vk_env_key_456');
  });

  it('whoami with a key: auth api_key, masked', async () => {
    vi.stubEnv('VIKE_API_KEY', 'vk_live_0123456789abcdef');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await run(registerWhoami, ['whoami']);
    expect(JSON.parse(out.mock.calls[0][0]))
      .toEqual({ authenticated: true, auth: 'api_key', source: 'env', api_key: 'vk_live_...cdef' });
  });
});
