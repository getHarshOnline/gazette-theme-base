import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const worker = readFileSync(new URL('../scripts/publication-worker.js', import.meta.url), 'utf8');
const origin = 'https://example.test';
const manifest = origin + '/page-cache.json';
const digest = text => createHash('sha256').update(text).digest('hex');
const entry = text => ({ sha256: digest(text), bytes: Buffer.byteLength(text) });
const retained = (path, text) => origin + path + '?gazette-content=' + digest(text);

function fixture(files) {
  let time = 0;
  let cached = new Map(), release, delivered, held, heldManifest, failedMatch, failedDelete;
  let manifestOnline = true, failManifestWrites = false, failManifestDeletes = false;
  let unregistered = false, cacheOpens = 0, failCacheDeletion = false;
  const listeners = new Map();
  const warmRequests = [], warmHolds = new Map();
  const latch = () => {
    let started, resume;
    const waiting = new Promise(resolve => { started = resolve; });
    const done = new Promise(resolve => { resume = resolve; });
    return { waiting, done, started, resume };
  };
  const cache = {
    async match(url) {
      if (failedMatch === url) throw new Error('Cache match unavailable');
      if (held?.url === url) {
        held.started();
        await held.done;
      }
      return cached?.get(url)?.clone();
    },
    async put(url, response) {
      if (url === manifest && failManifestWrites) throw new Error('Manifest write unavailable');
      cached?.set(url, response.clone());
    },
    async keys() { return [...(cached?.keys() ?? [])].map(url => ({ url })); },
    async delete(request) {
      const url = request.url ?? request;
      if (url === failedDelete || url === manifest && failManifestDeletes) throw new Error('Cache entry delete unavailable');
      return cached?.delete(url);
    },
  };
  const globals = {
    self: {
      addEventListener(type, action) { listeners.set(type, action); },
      registration: { scope: origin + '/', async unregister() { unregistered = true; } },
    },
    URL, Response, Headers, AbortController, crypto,
    Date: { now: () => time },
    caches: {
      async open() { cacheOpens++; cached ??= new Map(); return cache; },
      async match(url) { return cache.match(url); },
      async delete() {
        if (failCacheDeletion) throw new Error('Whole-cache deletion unavailable');
        cached = null;
      },
    },
    async fetch(input, options) {
      const url = input.url ?? String(input);
      const path = new URL(url).pathname;
      if (url === manifest) {
        if (!manifestOnline) throw new Error('Network unavailable');
        if (heldManifest) { heldManifest.started(); await heldManifest.done; }
        const data = release;
        const response = Response.json(data);
        const clone = response.clone.bind(response);
        response.clone = () => {
          const copy = clone();
          copy.json = async () => {
            const notify = delivered;
            delivered = undefined;
            notify?.();
            return data;
          };
          return copy;
        };
        return response;
      }
      if (options.priority === 'low') {
        warmRequests.push(path);
        const hold = warmHolds.get(path);
        if (hold) { hold.started(); await hold.done; }
      }
      const text = files[path];
      if (!text) throw new Error('Network unavailable');
      const response = typeof text === 'string'
        ? new Response(text, { headers: { 'Content-Type': 'text/html' } })
        : new Response(text.body, { status: text.status, headers: { 'Content-Type': text.type ?? 'text/html' } });
      Object.defineProperty(response, 'url', { value: url });
      if (text.redirected) Object.defineProperty(response, 'redirected', { value: true });
      const clone = response.clone.bind(response);
      response.clone = () => {
        const copy = clone();
        Object.defineProperty(copy, 'url', { value: url });
        return copy;
      };
      return response;
    },
  };
  const restart = () => vm.runInNewContext(worker, { ...globals });
  restart();
  return {
    navigate(path) {
      let response, settled;
      listeners.get('fetch')({
        request: { url: origin + path, mode: 'navigate', method: 'GET', headers: new Headers() },
        respondWith(result) { response = result; },
        waitUntil(result) { settled = result; },
      });
      return { response, settled };
    },
    warm(paths = []) {
      let settled;
      listeners.get('message')({
        source: { id: 'tab', url: origin + '/kept/' },
        data: { type: 'warm-reading-cache', candidates: paths.map(url => ({ url })) },
        waitUntil(result) { settled = result; },
      });
      return settled;
    },
    update(paths, storageBytes, warmPages = 1, elapsed = 15_001) {
      const pages = Object.fromEntries(paths.map(path => [path, entry(files[path])]));
      const maxPage = Math.max(...Object.values(pages).map(page => page.bytes));
      release = { version: 1, release: digest(JSON.stringify(pages)), pages, policy: {
        page_bytes: maxPage, warm_bytes: Math.min(storageBytes, maxPage * warmPages), storage_bytes: storageBytes, warm_pages: warmPages,
      } };
      time += elapsed;
      return new Promise(resolve => { delivered = resolve; });
    },
    retire() {
      release = { version: 1, retire: true };
      time += 15_001;
      return new Promise(resolve => { delivered = resolve; });
    },
    holdMatch(url) {
      held = { url, ...latch() };
      return held;
    },
    holdDescriptor() { heldManifest = latch(); return heldManifest; },
    rejectMatch(url) { failedMatch = url; },
    rejectDelete(url) { failedDelete = url; },
    rejectCacheDeletion() { failCacheDeletion = true; },
    rejectManifestDeletion() { failManifestDeletes = true; },
    holdWarm(path) { const hold = latch(); warmHolds.set(path, hold); return hold; },
    rejectManifestWrites({ deletion = false } = {}) {
      failManifestWrites = true;
      failManifestDeletes = deletion;
    },
    manifestOffline() { manifestOnline = false; },
    restart, warmRequests,
    keys: () => cached && [...cached.keys()],
    cacheOpens: () => cacheOpens,
    unregistered: () => unregistered,
  };
}

test('a navigation refreshes the saved page and prunes removed routes within the warming interval', async () => {
  const files = { '/kept/': '<main>First release</main>', '/removed/': '<main>Removed page</main>' };
  const f = fixture(files);
  f.update(Object.keys(files), 1024);
  await f.navigate('/kept/').settled;
  await f.navigate('/removed/').settled;
  const previous = files['/kept/'];
  files['/kept/'] = '<main>New release</main>';
  delete files['/removed/'];
  f.update(['/kept/'], 1024, 1, 1);
  const online = f.navigate('/kept/');
  assert.equal(await (await online.response).text(), files['/kept/']);
  await online.settled;
  assert.ok(f.keys().includes(retained('/kept/', files['/kept/'])));
  assert.ok(!f.keys().includes(retained('/kept/', previous)));

  const removed = f.navigate('/removed/');
  await assert.rejects(removed.response, /Network unavailable/);
  await removed.settled;
  delete files['/kept/'];
  const offline = f.navigate('/kept/');
  assert.match(await (await offline.response).text(), /Showing a saved copy.*New release/);
  await offline.settled;
});

test('a changed or withdrawn online page cannot reopen its older copy during a mixed release', async () => {
  for (const live of ['Revised page', { status: 410, body: 'Withdrawn' }]) {
    const files = { '/kept/': 'Earlier page' };
    const f = fixture(files);
    f.update(['/kept/'], 1024);
    await f.navigate('/kept/').settled;
    files['/kept/'] = live;
    const online = f.navigate('/kept/');
    assert.equal(await (await online.response).text(), live.body ?? live);
    await online.settled;
    assert.ok(!f.keys().includes(retained('/kept/', 'Earlier page')));
    delete files['/kept/'];
    for (const restart of [false, true]) {
      if (restart) f.restart();
      const offline = f.navigate('/kept/');
      await assert.rejects(offline.response, /Network unavailable/);
      await offline.settled;
    }
  }
});

test('refreshing the index cannot restore an older copy after an entry deletion fails', async () => {
  for (const unrelatedUpdate of [false, true]) {
    const prior = 'Earlier page';
    const files = { '/kept/': prior, '/other/': 'Other page' };
    const f = fixture(files);
    f.update(Object.keys(files), 1024);
    await f.navigate('/kept/').settled;
    f.rejectDelete(retained('/kept/', prior));
    files['/kept/'] = 'Revised page';
    await f.navigate('/kept/').settled;
    if (unrelatedUpdate) {
      files['/kept/'] = prior;
      files['/other/'] = 'Updated other page';
      f.update(Object.keys(files), 1024, 1, 1);
    }
    await f.navigate('/other/').settled;
    delete files['/kept/'];
    f.restart();
    const offline = f.navigate('/kept/');
    await assert.rejects(offline.response, /Network unavailable/);
    await offline.settled;
  }
});

test('a change elsewhere in the index does not let speculative warming revive an older copy', async () => {
  const files = { '/kept/': 'Earlier page', '/other/': 'Other page' };
  const f = fixture(files);
  f.update(Object.keys(files), 1024);
  await f.navigate('/kept/').settled;
  files['/kept/'] = 'Revised page';
  await f.navigate('/kept/').settled;
  files['/kept/'] = 'Earlier page';
  files['/other/'] = 'Updated other page';
  f.update(Object.keys(files), 1024);
  await f.warm(['/kept/']);
  assert.ok(!f.keys().includes(retained('/kept/', 'Earlier page')));
});

test('a restarted worker keeps a withdrawn hash unavailable until a verified foreground visit', async () => {
  const prior = 'Earlier page';
  const files = { '/kept/': prior, '/other/': 'Other page' };
  const f = fixture(files);
  f.update(Object.keys(files), 1024);
  await f.navigate('/kept/').settled;
  files['/kept/'] = 'Revised page';
  await f.navigate('/kept/').settled;

  // An older edge still supplies the previous bytes after the worker restarts.
  f.restart();
  files['/kept/'] = prior;
  files['/other/'] = 'Updated other page';
  f.update(Object.keys(files), 1024);
  await f.warm(['/kept/']);
  delete files['/kept/'];
  assert.ok(!f.warmRequests.includes('/kept/'), 'the withdrawn page should not consume a prefetch');
  await assert.rejects(f.navigate('/kept/').response, /Network unavailable/);

  // A direct, verified visit can save those bytes again.
  files['/kept/'] = prior;
  await f.navigate('/kept/').settled;
  delete files['/kept/'];
  assert.equal(await (await f.navigate('/kept/').response).text(), prior);
});

test('release eviction orders against a write paused after validating the previous descriptor', async () => {
  const files = { '/kept/': 'kept', '/obsolete/': 'obsolete' };
  const f = fixture(files);
  f.update(Object.keys(files), 12);
  await f.navigate('/kept/').settled;
  const hold = f.holdMatch(retained('/obsolete/', files['/obsolete/']));
  const obsolete = f.navigate('/obsolete/');
  assert.equal(await (await obsolete.response).text(), 'obsolete');
  await hold.waiting;

  const delivered = f.update(['/kept/'], 4);
  const updated = f.warm();
  await delivered;
  await new Promise(resolve => setImmediate(resolve));
  hold.resume();
  await Promise.all([obsolete.settled, updated]);

  assert.deepEqual(f.keys(), [manifest, retained('/kept/', 'kept')]);
  delete files['/obsolete/'];
  await assert.rejects(f.navigate('/obsolete/').response, /Network unavailable/);
});

test('retirement drains pending writes and later navigations leave the cache deleted', async () => {
  const files = { '/kept/': 'kept', '/obsolete/': 'obsolete' };
  const f = fixture(files);
  f.update(Object.keys(files), 12);
  await f.navigate('/kept/').settled;
  const hold = f.holdMatch(retained('/obsolete/', files['/obsolete/']));
  const obsolete = f.navigate('/obsolete/');
  await hold.waiting;

  const delivered = f.retire();
  const kept = f.navigate('/kept/');
  assert.equal(await (await kept.response).text(), 'kept');
  await delivered;
  await new Promise(resolve => setImmediate(resolve));
  hold.resume();
  await Promise.all([obsolete.settled, kept.settled]);
  assert.equal(f.unregistered(), true);
  assert.equal(f.keys(), null);

  // An unregistered worker may still control an open document.
  const opens = f.cacheOpens();
  await f.navigate('/kept/').settled;
  assert.equal(f.cacheOpens(), opens);
  assert.equal(f.keys(), null);
});

test('an offline restart cannot read a retired cache after whole-cache deletion fails', async () => {
  for (const rejectManifestDeletion of [false, true]) {
    const files = { '/kept/': 'kept' };
    const f = fixture(files);
    f.update(['/kept/'], 4);
    await f.navigate('/kept/').settled;
    f.rejectCacheDeletion();
    if (rejectManifestDeletion) f.rejectManifestDeletion();
    f.retire();
    await f.navigate('/kept/').settled;
    assert.equal(f.unregistered(), true);
    f.manifestOffline();
    delete files['/kept/'];
    f.restart();
    const next = f.navigate('/kept/');
    await assert.rejects(next.response, /Network unavailable/);
    await next.settled;
  }
});

test('a validated release excludes predecessor pages even when its manifest cannot be persisted', async () => {
  for (const deletion of [false, true]) {
    const files = { '/kept/': 'kept', '/obsolete/': 'obsolete' };
    const f = fixture(files);
    f.update(Object.keys(files), 12);
    await f.navigate('/obsolete/').settled;
    assert.ok(f.keys().includes(retained('/obsolete/', 'obsolete')));

    f.rejectManifestWrites({ deletion });
    f.update(['/kept/'], 4);
    await f.warm();
    assert.ok(!f.keys()?.includes(manifest), 'a restarted worker must have no stale manifest');
    const live = f.navigate('/obsolete/');
    assert.equal(await (await live.response).text(), 'obsolete');
    await live.settled;
    assert.ok(!f.keys()?.includes(retained('/obsolete/', 'obsolete')));
    await f.navigate('/kept/').settled;

    delete files['/kept/'];
    delete files['/obsolete/'];
    assert.equal(await (await f.navigate('/kept/').response).text(), 'kept');
    await assert.rejects(f.navigate('/obsolete/').response, /Network unavailable/);
    f.manifestOffline();
    f.restart();
    await assert.rejects(f.navigate('/obsolete/').response, /Network unavailable/);
  }
});

test('a restarted worker can use the current verified page when the manifest and page are offline', async () => {
  const files = { '/kept/': 'kept' };
  const f = fixture(files);
  f.update(['/kept/'], 4);
  await f.navigate('/kept/').settled;
  f.restart();
  f.manifestOffline();
  delete files['/kept/'];
  assert.equal(await (await f.navigate('/kept/').response).text(), 'kept');
});

test('only an offline fallback reveals the saved-copy message without mutating stored HTML', async () => {
  const original = '<main><p hidden data-reading-cache-status>Showing a saved copy.</p>Current</main>';
  const files = { '/kept/': original };
  const f = fixture(files);
  f.update(['/kept/'], 1024);
  const online = f.navigate('/kept/');
  assert.equal(await (await online.response).text(), original);
  await online.settled;
  delete files['/kept/'];
  const fallback = f.navigate('/kept/');
  const response = await fallback.response;
  assert.equal(await response.text(), original.replace('<p hidden ', '<p '));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  await fallback.settled;
  files['/kept/'] = original;
  const recovered = f.navigate('/kept/');
  assert.equal(await (await recovered.response).text(), original);
  await recovered.settled;
});

test('a saved copy from before the notice was added still identifies itself offline', async () => {
  const files = { '/kept/': '<main id="main">Previously published page</main>' };
  const f = fixture(files);
  f.update(['/kept/'], 1024);
  const online = f.navigate('/kept/');
  assert.equal(await (await online.response).text(), files['/kept/']);
  await online.settled;
  delete files['/kept/'];
  f.restart();
  f.manifestOffline();
  const response = f.navigate('/kept/');
  const html = await (await response.response).text();
  assert.match(html, /<main id="main"><p data-reading-cache-status>Showing a saved copy\./);
  assert.match(html, /Previously published page<\/main>/);
  await response.settled;
});

test('a failed partial eviction discards the whole cache before later writes', async () => {
  const files = { '/kept/': 'kept', '/first/': 'first', '/second/': 'second' };
  const f = fixture(files);
  f.update(Object.keys(files), 15);
  for (const path of Object.keys(files)) await f.navigate(path).settled;

  f.rejectDelete(retained('/second/', 'second'));
  f.update(['/kept/'], 4);
  await f.warm();
  assert.equal(f.keys(), null);
  await f.navigate('/kept/').settled;
  assert.deepEqual(f.keys(), [manifest, retained('/kept/', 'kept')]);
});

test('a failed whole-cache discard clears the old manifest when individual pages cannot be deleted', async () => {
  const files = { '/kept/': 'kept', '/obsolete/': 'obsolete' };
  const f = fixture(files);
  f.update(Object.keys(files), 12);
  await f.navigate('/obsolete/').settled;
  assert.deepEqual(f.keys(), [manifest, retained('/obsolete/', 'obsolete')]);

  f.rejectDelete(retained('/obsolete/', 'obsolete'));
  f.rejectCacheDeletion();
  f.update(['/kept/'], 4);
  await f.warm();
  assert.deepEqual(f.keys(), [retained('/obsolete/', 'obsolete')]);

  f.manifestOffline();
  f.restart();
  delete files['/obsolete/'];
  await assert.rejects(f.navigate('/obsolete/').response, /Network unavailable/);
});

test('a non-retainable navigation answers online and keeps retirement alive in the background', async () => {
  for (const outcome of [
    { status: 404 }, { status: 200, type: 'application/json' }, { status: 200, redirected: true },
  ]) {
    const f = fixture({ '/kept/': 'kept', '/other/': { ...outcome, body: 'Latest origin response' } });
    f.update(['/kept/'], 4);
    await f.navigate('/kept/').settled;
    f.retire();
    const hold = f.holdDescriptor();
    const other = f.navigate('/other/');
    await hold.waiting;
    const result = await other.response;
    assert.equal(result.status, outcome.status);
    assert.equal(await result.text(), 'Latest origin response');
    let complete = false;
    void other.settled.then(() => { complete = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(complete, false);
    hold.resume();
    await other.settled;
    assert.equal(f.unregistered(), true);
    assert.equal(f.keys(), null);
  }
});

test('another tab waits for both warming loops after one loop loses cache access', async () => {
  const files = { '/kept/': 'kept', '/held/': 'old', '/fail/': 'bad', '/next-a/': 'new', '/next-b/': 'new' };
  const f = fixture(files);
  f.update(Object.keys(files), 20, 4);
  await f.navigate('/kept/').settled;
  const held = f.holdWarm('/held/');
  f.rejectMatch(retained('/fail/', 'bad'));
  const first = f.warm(['/held/', '/fail/']);
  await held.waiting;
  await new Promise(resolve => setImmediate(resolve));
  const second = f.warm(['/next-a/', '/next-b/']);
  await new Promise(resolve => setImmediate(resolve));
  try { assert.deepEqual(f.warmRequests, ['/held/']); }
  finally { held.resume(); }
  await Promise.all([first, second]);
  assert.deepEqual(f.warmRequests, ['/held/', '/next-a/', '/next-b/']);
});
