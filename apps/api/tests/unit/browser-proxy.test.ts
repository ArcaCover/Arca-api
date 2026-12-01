import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { browserEnv, startBrowserProxy, type BrowserProxy } from '../../src/pipeline/browser-proxy.js';

let proxy: BrowserProxy | undefined;
afterEach(async () => { await proxy?.close(); proxy = undefined; });

const viaProxy = (server: string, target: string) => new Promise<number>((resolve, reject) => {
  const { hostname, port } = new URL(server);
  request({ host: hostname, port, path: target, method: 'GET' }, answer => { answer.resume(); resolve(answer.statusCode ?? 0); })
    .on('error', reject).end();
});
const tunnel = (server: string, authority: string) => new Promise<string>((resolve, reject) => {
  const { hostname, port } = new URL(server);
  const socket = connect(Number(port), hostname, () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
  socket.once('data', chunk => { resolve(chunk.toString('latin1').split('\r\n')[0]!); socket.destroy(); });
  socket.on('error', reject);
});

describe('the crawler browser proxy', () => {
  it('refuses the instance metadata, loopback and private addresses before opening any socket', async () => {
    const hits: string[] = [];
    const internal = createServer((req, res) => { hits.push(req.url ?? ''); res.end('secret'); });
    await new Promise<void>(resolve => internal.listen(0, '127.0.0.1', resolve));
    const { port } = internal.address() as { port: number };
    const refused: string[] = [];
    proxy = await startBrowserProxy(undefined, target => refused.push(target));
    try {
      expect(await viaProxy(proxy.server, 'http://169.254.169.254/latest/meta-data/iam/')).toBe(403);
      expect(await viaProxy(proxy.server, `http://127.0.0.1:${port}/`)).toBe(403);
      expect(await viaProxy(proxy.server, 'http://10.0.0.5/')).toBe(403);
      expect(await viaProxy(proxy.server, 'http://[::1]/')).toBe(403);
      expect(await tunnel(proxy.server, '127.0.0.1:443')).toBe('HTTP/1.1 403 Forbidden');
      expect(await tunnel(proxy.server, `127.0.0.1:${port}`)).toBe('HTTP/1.1 403 Forbidden');
      expect(hits).toEqual([]);
      expect(refused).toHaveLength(6);
    } finally {
      await new Promise(resolve => internal.close(resolve));
    }
  });

  it('forwards a plain request and a tunnel to an address its check allows, pinned to that address', async () => {
    const site = createServer((req, res) => res.end(`${req.headers.host} ${req.url}`));
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
    const { port } = site.address() as { port: number };
    proxy = await startBrowserProxy(async host => {
      if (host !== 'www.firm.example') throw new Error('Non-public network target');
      return [{ address: '127.0.0.1', port }];
    });
    try {
      expect(await viaProxy(proxy.server, 'http://www.firm.example/about?x=1')).toBe(200);
      expect(await tunnel(proxy.server, 'www.firm.example:443')).toBe('HTTP/1.1 200 Connection Established');
      expect(await viaProxy(proxy.server, 'http://other.example/')).toBe(403);
    } finally {
      await new Promise(resolve => site.close(resolve));
    }
  });
});

describe('browserEnv', () => {
  it('hands the browser what it needs to start and none of the API keys', () => {
    expect(browserEnv({ PATH: '/usr/bin', HOME: '/home/node', LANG: 'C.UTF-8', OPENAI_API_KEY: 'x', STRIPE_SECRET_KEY: 'x',
      SUPABASE_SECRET_KEY: 'x', SESSION_TOKEN_SECRET: 'x', APIFY_API_TOKEN: 'x', AWS_ACCESS_KEY_ID: 'x' }))
      .toEqual({ PATH: '/usr/bin', HOME: '/home/node', LANG: 'C.UTF-8' });
  });
});
