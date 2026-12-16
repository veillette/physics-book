import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const template = readFileSync(new URL('../sw.njk', import.meta.url), 'utf8');
const origin = 'https://example.org';
const base = '/physics-book/';

function worker() {
  const handlers = {};
  const self = {
    location: { origin },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn() },
    addEventListener: (type, handler) => {
      handlers[type] = handler;
    },
  };
  const entries = new Map();
  const key = request => request.url || new URL(request, origin).href;
  const cache = {
    addAll: vi.fn(),
    match: async request => entries.get(key(request)),
    put: async (request, response) => entries.set(key(request), response),
  };
  const caches = {
    open: vi.fn(async () => cache),
    keys: async () => [
      'other-site',
      'physics-book-old',
      'physics-book-current',
      'physics-book-pages',
    ],
    delete: vi.fn(),
  };
  const fetch = vi.fn();
  class Request {
    constructor(path) {
      this.url = new URL(path, origin).href;
    }
  }
  runInNewContext(
    template
      .slice(template.indexOf('// Service Worker'))
      .replace('{{ cacheVersion }}', 'current')
      .replace('{{ "/" | url }}', base),
    { self, caches, fetch, URL, Request, Response: global.Response, console }
  );
  function dispatch(type, request) {
    let promise;
    const capture = value => {
      promise = value;
    };
    handlers[type]({ request, waitUntil: capture, respondWith: capture });
    return promise;
  }
  function get(path, accept = '', mode = 'cors') {
    return dispatch('fetch', {
      url: new URL(path, origin + base).href,
      method: 'GET',
      mode,
      headers: { get: () => accept },
    });
  }
  return { self, cache, caches, fetch, dispatch, get };
}

it('keeps the previous worker active if a core file fails', async () => {
  const { cache, dispatch, self } = worker();
  cache.addAll.mockRejectedValue(new Error('missing'));
  await expect(dispatch('install')).rejects.toThrow('missing');
  expect(self.skipWaiting).not.toHaveBeenCalled();
});

it('installs without downloading the index and deletes only obsolete book caches', async () => {
  const { cache, caches, dispatch, self } = worker();
  await dispatch('install');
  const urls = cache.addAll.mock.calls[0][0].map(request => request.url);
  expect(urls).toContain(`${origin + base}assets/pwa/offline.html`);
  expect(urls).not.toContain(`${origin + base}search_index.json`);
  expect(self.skipWaiting).toHaveBeenCalledOnce();
  await dispatch('activate');
  expect(caches.delete.mock.calls).toEqual([['physics-book-old']]);
  expect(self.clients.claim).toHaveBeenCalledOnce();
});

it('refreshes visited lessons and falls back offline for both navigation modes', async () => {
  const { cache, fetch, get } = worker();
  await cache.put(`${base}lesson`, 'old');
  await cache.put(`${base}assets/pwa/offline.html`, 'offline');
  const fresh = { status: 200, type: 'basic', clone: () => 'updated' };
  fetch.mockResolvedValueOnce(fresh).mockRejectedValue(new Error('offline'));
  expect(await get('lesson', 'application/xhtml+xml')).toBe(fresh);
  expect(await get('lesson', '', 'navigate')).toBe('updated');
  expect(await get('missing', 'application/xhtml+xml')).toBe('offline');
  expect((await get('missing.js')).status).toBe(503);
});

it('reuses a requested index and ignores requests outside the site', async () => {
  const { fetch, get } = worker();
  fetch.mockResolvedValue({ status: 200, type: 'basic', clone: () => 'index' });
  await get('search_index.json');
  expect(await get('search_index.json')).toBe('index');
  expect(get('/other-site/')).toBeUndefined();
  expect(get('https://example.org.other.net/physics-book/')).toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
});
