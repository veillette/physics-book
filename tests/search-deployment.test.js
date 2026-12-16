import { afterEach, describe, expect, it, vi } from 'vitest';
import MiniSearch from '../assets/js/minisearch.js';

// Exercise the serialized index with the same self-hosted library used by the browser.
describe('search deployments', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it.each(['', '/physics-book', '/physics-book/'])(
    'loads and resolves search results under root %j',
    async rootUrl => {
      const index = new MiniSearch({
        fields: ['title', 'content'],
        storeFields: ['title', 'url', 'preview'],
      });
      const documents = [
        {
          id: 1,
          title: 'Velocity',
          content: 'Velocity and motion',
          url: 'contents/ch2Velocity.html',
          preview: 'Velocity and motion',
        },
      ];
      index.addAll(documents);
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ index: index.toJSON() }),
      });
      vi.stubGlobal('window', { Book: { rootUrl } });
      vi.stubGlobal('document', { readyState: 'loading', addEventListener: vi.fn() });
      vi.stubGlobal('fetch', fetchMock);
      const { default: search } = await import('../assets/js/search.js');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await Promise.all([search.init(), search.init()])).toEqual([true, true]);
      expect(await search.init()).toBe(true);
      expect(fetchMock).toHaveBeenCalledOnce();
      const prefix = rootUrl.replace(/\/+$/, '');
      expect(fetchMock).toHaveBeenCalledWith(`${prefix}/search_index.json`);
      expect(search.search('velocity')[0].url).toBe(`${prefix}/contents/ch2Velocity.html`);
    }
  );

  it('reports a failure and completes the next query after retrying', async () => {
    vi.stubGlobal('window', {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const index = new MiniSearch({
      fields: ['title', 'content'],
      storeFields: ['title', 'url', 'preview'],
    });
    index.add({ id: 1, title: 'Velocity', url: 'lesson.html', preview: 'Motion' });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        ok: true,
        json: async () => ({ index: index.toJSON() }),
      });
    vi.stubGlobal('fetch', fetchMock);
    const { default: ui } = await import('../assets/js/search-ui.js');
    ui.searchInput = { value: 'velocity' };
    ui.resultsContainer = { style: {} };
    await ui.performSearch('velocity');
    expect(ui.resultsContainer.innerHTML).toContain('Search could not load');
    await ui.performSearch('velocity');
    expect(ui.resultsContainer.innerHTML).toContain('/lesson.html');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
