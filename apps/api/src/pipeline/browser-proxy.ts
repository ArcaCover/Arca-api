import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { LaunchOptions } from 'playwright';
import { publicAddresses } from './network.js';

/**
 * Where the crawler's browser may connect for a host and port: the addresses to dial, or a throw to refuse. The default
 * is the transport's own rule (public unicast only, ports 80 and 443), so a hop the browser takes by itself obeys the same
 * check as a request the route handler fetches.
 */
export type ProxyTargets = (host: string, port: number) => Promise<Array<{ address: string; port: number }>>;

export const publicTargets: ProxyTargets = async (host, port) => {
  const bracketed = host.includes(':') ? `[${host}]` : host;
  const addresses = await publicAddresses(`${port === 443 ? 'https' : 'http'}://${bracketed}:${port}/`);
  return addresses.map(({ address }) => ({ address, port }));
};

export type BrowserProxy = { server: string; close(): Promise<void> };

// Hop-by-hop headers (RFC 9110 §7.6.1) and the proxy's own: never forwarded to the site.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade']);
const forwardable = (headers: IncomingHttpHeaders) =>
  Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !HOP_BY_HOP.has(name.toLowerCase())));
const IDLE_MS = 15_000;

/**
 * A forward proxy on loopback that every request of the crawler's Chromium goes through (DN-07 §6, security review of
 * 2026-12-01). The route handler fetches what it can through the transport, but the browser follows a redirect hop by
 * itself, out of the handler's sight: without this, a site's `302 → http://169.254.169.254/…` or `→ 127.0.0.1:8080` was
 * fetched by the browser from inside the API's network. Here every hop, plain HTTP or a CONNECT tunnel, is resolved and
 * checked before a socket opens, and the socket is pinned to the checked address, so DNS rebinding cannot slip past it.
 */
export async function startBrowserProxy(targets: ProxyTargets = publicTargets,
  onRefused: (target: string, reason: string) => void = () => {}): Promise<BrowserProxy> {
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    let url: URL;
    try { url = new URL(request.url ?? ''); } catch { response.writeHead(400).end(); return; }
    if (url.protocol !== 'http:') { response.writeHead(400).end(); return; }
    const port = Number(url.port || 80);
    targets(url.hostname.replace(/^\[|\]$/g, ''), port).then(([target]) => {
      if (!target) throw new Error('No address');
      const upstream = httpRequest({ host: target.address, port: target.port, method: request.method, path: `${url.pathname}${url.search}`,
        headers: { ...forwardable(request.headers), host: url.host }, setHost: false, timeout: IDLE_MS }, answer => {
        response.writeHead(answer.statusCode ?? 502, forwardable(answer.headers));
        answer.pipe(response);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('Upstream timed out')));
      upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
      // The browser gave the answer up (a download it refused, a page closed): stop reading it from the site too.
      response.on('close', () => { if (!response.writableFinished) upstream.destroy(); });
      request.pipe(upstream);
    }, (error: unknown) => {
      onRefused(url.href, error instanceof Error ? error.message : 'Refused');
      response.writeHead(403, { 'content-type': 'text/plain' }).end('Refused by the crawler');
    });
  });
  server.on('connect', (request, client: Socket, head: Buffer) => {
    const authority = request.url ?? '';
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(authority);
    const refuse = (reason: string) => { onRefused(`https://${authority}/`, reason); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); };
    if (!match) { refuse('Malformed CONNECT'); return; }
    targets(match[1]!.replace(/^\[|\]$/g, ''), Number(match[2])).then(([target]) => {
      if (!target) throw new Error('No address');
      const upstream = connect(target.port, target.address);
      sockets.add(upstream);
      upstream.setTimeout(IDLE_MS, () => upstream.destroy());
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client); client.pipe(upstream);
      });
      const end = () => { upstream.destroy(); client.destroy(); };
      upstream.on('error', end); upstream.on('close', end); client.on('error', end); client.on('close', end);
    }, (error: unknown) => refuse(error instanceof Error ? error.message : 'Refused'));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

// What the crawler's Chromium inherits from the API's environment: what a browser needs to start and draw text, never
// the API's keys (the review of 2026-12-01: a renderer exploit would otherwise read every production secret).
const BROWSER_ENV = new Set(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'LC_ALL', 'TZ', 'FONTCONFIG_PATH',
  'FONTCONFIG_FILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'PLAYWRIGHT_BROWSERS_PATH',
  // Windows, for a developer's machine: Chromium does not start without these.
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']);
export function browserEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && BROWSER_ENV.has(entry[0].toUpperCase())));
}

/**
 * How the crawler and the report renderer start Chromium. Always with Chromium's own sandbox: the crawler runs any website's
 * JavaScript, and without it (Playwright's `--no-sandbox`) a renderer exploit runs as the API itself. In the container the
 * sandbox needs user namespaces, which deploy/chromium-seccomp.json allows (compose.yaml); there is no fallback without it,
 * so a host that cannot sandbox fails the crawl and the render loudly instead of running them unsandboxed.
 */
export function browserLaunchOptions(): LaunchOptions & { chromiumSandbox: true } {
  return { headless: true, timeout: 10_000, env: browserEnv(), chromiumSandbox: true };
}
