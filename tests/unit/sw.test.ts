import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const SW_SOURCE = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf-8');

type RequestLike = {
  url: string;
  method?: string;
  mode?: string;
  destination?: string;
  cache?: string;
  headers?: Headers;
  body?: ReadableStream<Uint8Array> | null;
};

function createHarness(fonts: string[] = [], assets: string[] = []) {
  const listeners = new Map<string, Array<(event: any) => void>>();
  const cachesByKey = new Map<string, Map<string, Response>>();
  let fetchImpl: (input: string) => Promise<Response> = async () => {
    throw new Error('fetch not stubbed for this test');
  };

  const urlOf = (input: string | RequestLike) => (typeof input === 'string' ? input : input.url);

  const storage: any = {
    async open(name: string) {
      let entries = cachesByKey.get(name);
      if (!entries) {
        entries = new Map();
        cachesByKey.set(name, entries);
      }
      return {
        match: async (req: string | RequestLike) => entries?.get(urlOf(req))?.clone(),
        put: async (req: string | RequestLike, res: Response) => {
          entries?.set(urlOf(req), res);
        },
        delete: async (req: string | RequestLike) => entries?.delete(urlOf(req)) ?? false,
        addAll: async (urls: string[]) => {
          for (const url of urls) {
            const res = await fetchImpl(url);
            if (!res.ok) throw new Error(`addAll failed for ${url}`);
            entries?.set(url, res);
          }
        },
        keys: async () => [...(entries?.keys() ?? [])].map((url) => ({ url })),
      };
    },
    async keys() {
      return [...cachesByKey.keys()];
    },
    async delete(name: string) {
      return cachesByKey.delete(name);
    },
    async match(req: string | RequestLike, options?: { cacheName: string }) {
      const caches = options ? [cachesByKey.get(options.cacheName)] : cachesByKey.values();
      for (const entries of caches) {
        const hit = entries?.get(urlOf(req));
        if (hit) return hit.clone();
      }
      return undefined;
    },
  };

  const sandbox: any = {
    self: {
      location: { origin: 'https://app.example.com' },
      registration: { scope: 'https://app.example.com/' },
      addEventListener(type: string, fn: (event: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      skipWaiting: vi.fn(),
      clients: {
        matchAll: vi.fn(async () => [{ id: 'window-1' }]),
      },
    },
    caches: storage,
    fetch: (input: string | RequestLike) => fetchImpl(urlOf(input)),
    Response,
    URL,
    URLSearchParams,
    TextDecoder,
    crypto,
    setTimeout,
    clearTimeout,
    console,
  };

  vm.createContext(sandbox);
  vm.runInContext(SW_SOURCE.replace('[] // __PRECACHE_ASSETS__', JSON.stringify(assets)).replace('[] // __JAPANESE_FONTS__', JSON.stringify(fonts)), sandbox, { filename: 'public/sw.js' });

  function dispatchFetch(request: RequestLike) {
    let respondWith: Promise<Response | undefined> | undefined;
    const event = {
      request,
      waitUntil() {},
      respondWith(p: Promise<Response | undefined>) {
        respondWith = p;
      },
    };
    for (const fn of listeners.get('fetch') ?? []) fn(event);
    return respondWith;
  }

  async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return {
    setFetch(impl: (input: string) => Promise<Response>) {
      fetchImpl = impl;
    },
    seedEntry(cacheName: string, url: string, response: Response) {
      if (!cachesByKey.has(cacheName)) cachesByKey.set(cacheName, new Map());
      cachesByKey.get(cacheName)!.set(url, response);
    },
    entriesFor(cacheName: string, url: string) {
      return cachesByKey.get(cacheName)?.get(url);
    },
    dispatchFetch,
    async install() {
      const pending: Promise<void>[] = [];
      for (const fn of listeners.get('install') ?? []) {
        fn({ waitUntil: (promise: Promise<void>) => pending.push(promise) });
      }
      await Promise.all(pending);
    },
    legacyActivation() {
      for (const fn of listeners.get('message') ?? []) fn({ data: 'SKIP_WAITING' });
      return sandbox.self.skipWaiting;
    },
    setClientsCount(count: number) {
      sandbox.self.clients.matchAll.mockResolvedValue(
        Array.from({ length: count }, (_, i) => ({ id: `window-${i + 1}` })),
      );
    },
    async requestSilentSkipWaiting() {
      const pending: Promise<unknown>[] = [];
      for (const fn of listeners.get('message') ?? []) {
        fn({
          data: { type: 'linger-skip-waiting' },
          waitUntil: (promise: Promise<unknown>) => pending.push(promise),
        });
      }
      await Promise.all(pending);
      return sandbox.self.skipWaiting;
    },
    async prepareFonts(mode: 'sans' | 'serif' = 'sans') {
      const pending: Promise<void>[] = [];
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: { type: 'linger-cache-japanese', mode }, waitUntil: (p: Promise<void>) => pending.push(p) });
      }
      await Promise.all(pending);
    },
    async activate() {
      const pending: Promise<unknown>[] = [];
      for (const fn of listeners.get('activate') ?? []) {
        fn({ waitUntil: (promise: Promise<unknown>) => pending.push(promise) });
      }
      await Promise.all(pending);
    },
    takeShare(location: string) {
      const reply = vi.fn();
      const id = new URL(location).hash.replace('#linger-share=', '');
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: { type: 'linger-take-share', id }, ports: [{ postMessage: reply }] });
      }
      return reply.mock.calls[0]?.[0];
    },
    getVersion() {
      const reply = vi.fn();
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: { type: 'linger-get-version' }, ports: [{ postMessage: reply }] });
      }
      return reply.mock.calls[0]?.[0];
    },
    flush,
    CACHE_NAME: '__CACHE_VERSION__',
  };
}

type Harness = ReturnType<typeof createHarness>;

function jsResponse(body: string) {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
}

function htmlResponse(body = '<!doctype html><html></html>') {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } });
}

describe('service worker (public/sw.js) fetch handling', () => {
  let h: Harness;
  const ASSET_URL = 'https://app.example.com/assets/index-abc123.js';
  const APP_URL = 'https://app.example.com/';

  beforeEach(() => {
    h = createHarness();
  });

  it('warms only selected Japanese subsets and retries missing fonts for offline use', async () => {
    const css = 'assets/fonts/entry-fonts-ja-a.css';
    const font = 'assets/fonts/noto-sans-jp-a.woff2';
    const lineSeed = 'assets/fonts/line-seed-jp-japanese-400-normal-a.woff2';
    h = createHarness([css, font, lineSeed, 'assets/fonts/noto-serif-jp-a.woff2']);
    const fetch = vi.fn(async (url: string) => url.endsWith('.css')
      ? new Response('css', { headers: { 'Content-Type': 'text/css' } }) : htmlResponse());
    h.setFetch(fetch);
    await h.prepareFonts();
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockClear().mockResolvedValue(new Response('glyphs', { headers: { 'Content-Type': 'font/woff2' } }));
    await h.prepareFonts();
    expect(fetch.mock.calls).toEqual([[APP_URL + font], [APP_URL + lineSeed]]);
    h.setFetch(async () => { throw new Error('offline'); });
    const response = await h.dispatchFetch({ url: APP_URL + font, method: 'GET', destination: 'font' });
    expect(await response?.text()).toBe('glyphs');
    const lineSeedResponse = await h.dispatchFetch({ url: APP_URL + lineSeed, method: 'GET', destination: 'font' });
    expect(await lineSeedResponse?.text()).toBe('glyphs');
  });

  it('skips line-seed-jp when warming Japanese serif fonts', async () => {
    const css = 'assets/fonts/entry-fonts-ja-a.css';
    const sans = 'assets/fonts/noto-sans-jp-a.woff2';
    const serif = 'assets/fonts/noto-serif-jp-a.woff2';
    const lineSeed = 'assets/fonts/line-seed-jp-japanese-400-normal-a.woff2';
    h = createHarness([css, sans, serif, lineSeed]);
    const fetch = vi.fn(async (url: string) => url.endsWith('.css')
      ? new Response('css', { headers: { 'Content-Type': 'text/css' } })
      : new Response('glyphs', { headers: { 'Content-Type': 'font/woff2' } }));
    h.setFetch(fetch);
    await h.prepareFonts('serif');
    expect(fetch.mock.calls).toEqual([[APP_URL + css], [APP_URL + serif]]);
  });

  it('caches a JavaScript asset response and serves it from cache later', async () => {
    h.setFetch(async (url) => jsResponse(`/* ${url} */`));

    const first = await h.dispatchFetch({ url: ASSET_URL, method: 'GET', destination: 'script' });
    await h.flush();

    expect(await first?.text()).toContain('assets/index-abc123.js');
    const cached = h.entriesFor(h.CACHE_NAME, ASSET_URL);
    expect(cached).toBeDefined();
    expect(cached?.headers.get('Content-Type')).toContain('javascript');

    const spy = vi.fn(async () => {
      throw new Error('network should not be hit');
    });
    h.setFetch(spy);
    const second = await h.dispatchFetch({ url: ASSET_URL, method: 'GET', destination: 'script' });
    expect(await second?.text()).toContain('assets/index-abc123.js');
    expect(spy).not.toHaveBeenCalled();
  });

  it('never caches an HTML fallback response under an asset URL', async () => {
    h.setFetch(async () => htmlResponse('<!doctype html><title>fallback</title>'));

    const result = await h.dispatchFetch({ url: ASSET_URL, method: 'GET', destination: 'script' });
    await h.flush();

    expect(await result?.text()).toContain('fallback');
    expect(h.entriesFor(h.CACHE_NAME, ASSET_URL)).toBeUndefined();
  });

  it.each([
    ['style', 'entry-fonts-ko-test.css', 'text/css'],
    ['font', 'noto-sans-kr-test.woff2', 'font/woff2'],
  ])('keeps an acquired font %s available offline after app cache cleanup', async (destination, file, contentType) => {
    const url = `https://app.example.com/assets/fonts/${file}`;
    h.seedEntry('linger-0123456789abcdef', ASSET_URL, jsResponse('older build'));
    h.seedEntry('linger-fedcba9876543210', ASSET_URL, jsResponse('previous build'));
    h.setFetch(async () => new Response('font asset', { headers: { 'Content-Type': contentType } }));

    await h.dispatchFetch({ url, method: 'GET', destination });
    await h.flush();
    await h.activate();
    expect(h.entriesFor('linger-0123456789abcdef', ASSET_URL)).toBeUndefined();
    expect(h.entriesFor('linger-fedcba9876543210', ASSET_URL)).toBeDefined();

    const offline = vi.fn(async () => { throw new TypeError('network down'); });
    h.setFetch(offline);
    const cached = await h.dispatchFetch({ url, method: 'GET', destination });
    expect(await cached?.text()).toBe('font asset');
    expect(offline).not.toHaveBeenCalled();
  });

  it('ignores a poisoned HTML cache entry and refetches from the network, healing the entry', async () => {
    h.seedEntry(h.CACHE_NAME, ASSET_URL, htmlResponse('<!doctype html><title>poison</title>'));
    h.setFetch(async () => jsResponse('/* fresh */'));

    const result = await h.dispatchFetch({ url: ASSET_URL, method: 'GET', destination: 'script' });
    await h.flush();

    expect(await result?.text()).toContain('fresh');
    expect(h.entriesFor(h.CACHE_NAME, ASSET_URL)?.headers.get('Content-Type')).toContain('javascript');
  });

  it('does not serve a poisoned HTML cache entry when the network is down', async () => {
    h.seedEntry(h.CACHE_NAME, ASSET_URL, htmlResponse('<!doctype html><title>poison</title>'));
    h.setFetch(async () => {
      throw new TypeError('network down');
    });

    const result = await h.dispatchFetch({ url: ASSET_URL, method: 'GET', destination: 'script' });
    const res = await result;
    expect(res?.type).toBe('error');
    expect(res?.ok).toBe(false);
  });

  it('settles with an error response instead of rejecting when the network fails for an asset', async () => {
    h.setFetch(async () => {
      throw new TypeError('network down');
    });

    const result = await h.dispatchFetch({ url: ASSET_URL, method: 'GET', destination: 'script' });
    const res = await result;
    expect(res?.type).toBe('error');
    expect(h.entriesFor(h.CACHE_NAME, ASSET_URL)).toBeUndefined();
  });

  it.each([
    ['style', 'app.css', 'text/css'],
    ['image', 'icon.png', 'image/png'],
    ['font', 'font.woff2', 'font/woff2'],
    ['manifest', 'manifest.webmanifest', 'application/manifest+json'],
  ])('caches a %s response whose MIME matches', async (destination, file, contentType) => {
    const url = `https://app.example.com/assets/${file}`;
    h.setFetch(async () => new Response('data', { status: 200, headers: { 'Content-Type': contentType } }));

    await h.dispatchFetch({ url, method: 'GET', destination: destination as string });
    await h.flush();

    expect(h.entriesFor(h.CACHE_NAME, url)).toBeDefined();
  });

  it.each([
    ['style', 'app.css'],
    ['image', 'icon.png'],
    ['font', 'font.woff2'],
    ['manifest', 'manifest.webmanifest'],
  ])('does not cache an HTML fallback under a %s URL', async (destination, file) => {
    const url = `https://app.example.com/assets/${file}`;
    h.setFetch(async () => htmlResponse('<!doctype html>'));

    await h.dispatchFetch({ url, method: 'GET', destination: destination as string });
    await h.flush();

    expect(h.entriesFor(h.CACHE_NAME, url)).toBeUndefined();
  });

  it('pins the installed shell and lazy modules across windows until native activation', async () => {
    h = createHarness([], ['./assets/index-abc123.js', './assets/diary.js']);
    h.setFetch(async url => url.endsWith('.js') ? jsResponse('v1')
      : htmlResponse('<script src="/assets/index-abc123.js"></script>'));
    await h.install();
    expect(h.legacyActivation()).not.toHaveBeenCalled();
    const network = vi.fn(async () => htmlResponse('v2'));
    h.setFetch(network);
    const shell = await h.dispatchFetch({ url: APP_URL, method: 'GET', mode: 'navigate' });
    expect(await shell?.text()).toContain('index-abc123');
    const chunk = await h.dispatchFetch({ url: APP_URL + 'assets/diary.js', method: 'GET', destination: 'script' });
    expect(await chunk?.text()).toBe('v1');
    expect(network).not.toHaveBeenCalled();
  });

  it.each(['missing', 'wrong shell', 'offline'])('rejects %s without losing the running release', async failure => {
    h = createHarness([], ['./assets/index-abc123.js']);
    const previous = 'linger-0123456789abcdef';
    h.seedEntry(previous, APP_URL, htmlResponse('old'));
    h.setFetch(async url => {
      if (failure === 'offline') throw new Error('offline');
      if (url === ASSET_URL && failure !== 'missing') return jsResponse('v2');
      return htmlResponse('<script src="/assets/other.js"></script>');
    });
    await expect(h.install()).rejects.toThrow();
    expect(h.entriesFor(h.CACHE_NAME, APP_URL)).toBeUndefined();
    expect(await h.entriesFor(previous, APP_URL)?.text()).toBe('old');
  });

  it('retains the most recent previous release and removes older retired app releases on activation', async () => {
    h.seedEntry('linger-0123456789abcdef', APP_URL, htmlResponse('older'));
    h.seedEntry('linger-fedcba9876543210', APP_URL, htmlResponse('previous'));
    h.seedEntry('unrelated', APP_URL, htmlResponse('other'));
    await h.activate();
    expect(h.entriesFor('linger-0123456789abcdef', APP_URL)).toBeUndefined();
    expect(h.entriesFor('linger-fedcba9876543210', APP_URL)).toBeDefined();
    expect(h.entriesFor('unrelated', APP_URL)).toBeDefined();
  });

  it('calls skipWaiting for linger-skip-waiting only when at most one controlled window is open', async () => {
    h.setClientsCount(2);
    const skipWaiting = await h.requestSilentSkipWaiting();
    expect(skipWaiting).not.toHaveBeenCalled();

    h.setClientsCount(1);
    await h.requestSilentSkipWaiting();
    expect(skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('keeps the offline start page after a visit to the privacy policy', async () => {
    const privacyUrl = new URL('privacy', APP_URL).href;
    h.seedEntry(h.CACHE_NAME, APP_URL, htmlResponse('<title>Linger</title>'));
    h.seedEntry(h.CACHE_NAME, privacyUrl + '.html', htmlResponse('<title>Privacy Policy</title>'));
    h.setFetch(async () => htmlResponse('<title>Privacy Policy</title>'));

    await h.dispatchFetch({ url: privacyUrl, method: 'GET', mode: 'navigate', destination: 'document' });
    await h.flush();
    h.setFetch(async () => { throw new TypeError('offline'); });

    const launch = await h.dispatchFetch({ url: APP_URL, method: 'GET', mode: 'navigate', destination: 'document' });
    expect(await launch?.text()).toContain('<title>Linger</title>');
    const shortcut = await h.dispatchFetch({ url: APP_URL + '?shortcut=search', method: 'GET', mode: 'navigate', destination: 'document' });
    expect(await shortcut?.text()).toContain('<title>Linger</title>');
    const privacy = await h.dispatchFetch({ url: privacyUrl, method: 'GET', mode: 'navigate', destination: 'document' });
    expect(await privacy?.text()).toContain('<title>Privacy Policy</title>');
  });

  it('keeps the offline start page after an HTTP error on the start URL', async () => {
    h.seedEntry(h.CACHE_NAME, APP_URL, htmlResponse('<title>Linger</title>'));
    h.setFetch(async () => new Response('<title>Error</title>', {
      status: 503,
      headers: { 'Content-Type': 'text/html' },
    }));

    const error = await h.dispatchFetch({ url: APP_URL, method: 'GET', mode: 'navigate', destination: 'document' });
    expect(await error?.text()).toContain('<title>Linger</title>');
    await h.flush();
    h.setFetch(async () => { throw new TypeError('offline'); });

    const launch = await h.dispatchFetch({ url: APP_URL, method: 'GET', mode: 'navigate', destination: 'document' });
    expect(await launch?.text()).toContain('<title>Linger</title>');
  });

  it('bypasses the SW cache for reload/no-store/no-cache requests', async () => {
    h.seedEntry(h.CACHE_NAME, ASSET_URL, jsResponse('/* stale */'));
    h.setFetch(async () => jsResponse('/* fresh */'));

    for (const cacheMode of ['no-store', 'reload', 'no-cache']) {
      const result = await h.dispatchFetch({ url: ASSET_URL, method: 'GET', destination: 'script', cache: cacheMode });
      expect(await result?.text()).toContain('fresh');
    }
  });

  it('does not intercept /api/ requests', async () => {
    const result = h.dispatchFetch({ url: 'https://app.example.com/api/drive/list', method: 'GET' });
    expect(result).toBeUndefined();
  });

  it('does not intercept /auth/ navigations (must hit the network directly for the OAuth redirect chain)', async () => {
    const result = h.dispatchFetch({ url: 'https://app.example.com/auth/login?redirect=%2F', method: 'GET', mode: 'navigate', destination: 'document' });
    expect(result).toBeUndefined();
  });

  it('does not intercept non-GET requests', async () => {
    const result = h.dispatchFetch({ url: ASSET_URL, method: 'POST' });
    expect(result).toBeUndefined();
  });

  it('accepts a native share without posting it to the server or storing it in cache', async () => {
    const fetchSpy = vi.fn();
    h.setFetch(fetchSpy);
    const url = APP_URL + 'share-target';
    const share = new Request(url, {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'none' },
      body: new URLSearchParams({ title: 'Private title', text: '秘密 & <text>', url: 'https://example.org/secret' }),
    });
    const response = await h.dispatchFetch({ url, method: 'POST', mode: 'navigate', headers: share.headers, body: share.body });
    expect(response?.status).toBe(303);
    const location = response!.headers.get('Location')!;
    expect(location).toMatch(/^https:\/\/app\.example\.com\/#linger-share=[0-9a-f-]{36}$/);
    h.seedEntry(h.CACHE_NAME, APP_URL, htmlResponse('<title>Offline Linger</title>'));
    const offline = await h.dispatchFetch({ url: location, method: 'GET', mode: 'navigate', cache: 'no-cache' });
    expect(await offline?.text()).toContain('Offline Linger');
    expect(h.takeShare(location)).toBe('Private title\n秘密 & <text>\nhttps://example.org/secret');
    expect(h.takeShare(location)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(h.entriesFor(h.CACHE_NAME, url)).toBeUndefined();
  });

  it('keeps legacy installed share-target query strings off the network as well', async () => {
    const fetchSpy = vi.fn();
    h.setFetch(fetchSpy);
    const response = await h.dispatchFetch({ url: APP_URL + '?text=legacy+private+share', mode: 'navigate', method: 'GET' });
    expect(response?.status).toBe(303);
    const location = response!.headers.get('Location')!;
    expect(new URL(location).search).toBe('');
    expect(h.takeShare(location)).toBe('legacy private share');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects cross-site and same-site legacy GET share navigations', async () => {
    const fetchSpy = vi.fn();
    h.setFetch(fetchSpy);
    for (const site of ['cross-site', 'same-site']) {
      const response = await h.dispatchFetch({
        url: APP_URL + '?text=third-party+share',
        mode: 'navigate',
        method: 'GET',
        headers: new Headers({ 'Sec-Fetch-Site': site }),
      });
      expect(response?.status).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects cross-site form submissions and oversized shares locally', async () => {
    const url = APP_URL + 'share-target';
    const handle = (body: string, headers?: HeadersInit) => {
      const share = new Request(url, { method: 'POST', body: new URLSearchParams({ text: body }), headers });
      return h.dispatchFetch({ url, method: 'POST', mode: 'navigate', headers: share.headers, body: share.body });
    };
    const spy = vi.fn();
    h.setFetch(spy);
    expect((await handle('missing both headers'))?.status).toBe(403);
    expect((await handle('third-party value', { 'Sec-Fetch-Site': 'cross-site' }))?.status).toBe(403);
    expect((await handle('opaque origin without fetch site', { Origin: 'null' }))?.status).toBe(403);
    expect((await handle('direct share sheet', { Origin: 'null', 'Sec-Fetch-Site': 'none' }))?.status).toBe(303);
    expect((await handle('x'.repeat(64 * 1024), { 'Sec-Fetch-Site': 'same-origin' }))?.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not intercept cross-origin requests', async () => {
    const result = h.dispatchFetch({ url: 'https://fonts.example.com/x.js', method: 'GET' });
    expect(result).toBeUndefined();
  });

  it('replies to linger-get-version with deployVersion and cacheName', () => {
    expect(h.getVersion()).toEqual({
      deployVersion: '__DEPLOY_VERSION__',
      cacheName: '__CACHE_VERSION__',
    });
  });
});
