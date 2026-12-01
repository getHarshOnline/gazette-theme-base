const scope = new URL(self.registration.scope);
const manifest = new URL('page-cache.json', scope).href;
const namespace = 'gazette-reading/';
const storage = namespace + scope.pathname;
const sha = /^[a-f0-9]{64}$/;
let warming;
let descriptor;
let persisted = false;
let retired = false;
let lastCheck = 0;
let check;
let writes = Promise.resolve();
const superseded = new Set();

function route(input) {
  const url = new URL(input, scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)
      || url.search || url.hash || url.username || url.password) return null;
  return '/' + url.pathname.slice(scope.pathname.length);
}

function key(path, page) {
  const url = new URL(path.slice(1), scope);
  url.searchParams.set('gazette-content', page.sha256);
  return url.href;
}

function withdrawal(url) {
  return url.replace('?gazette-content=', '?gazette-withdrawn=');
}

function valid(data) {
  const policy = data?.policy;
  return data?.version === 1 && sha.test(data.release) && policy
    && Number.isInteger(policy.page_bytes) && policy.page_bytes > 0
    && Number.isInteger(policy.warm_bytes) && policy.warm_bytes >= policy.page_bytes
    && Number.isInteger(policy.storage_bytes) && policy.storage_bytes >= policy.warm_bytes
    && Number.isInteger(policy.warm_pages) && policy.warm_pages > 0
    && data.pages && Object.entries(data.pages).every(([path, page]) =>
      path.startsWith('/') && route(new URL(path.slice(1), scope)) === path
      && Number.isInteger(page.bytes) && page.bytes > 0 && page.bytes <= policy.page_bytes
      && sha.test(page.sha256));
}

function mutateCache(action) {
  const write = writes.then(action);
  writes = write.catch(() => {});
  return write;
}

function cached(url) {
  return caches.match(url, { cacheName: storage });
}

async function discardManifest(cache) {
  persisted = false;
  try { await cache.delete(manifest); }
  catch {
    if (await cache.match(manifest).catch(() => true)) await caches.delete(storage).catch(() => {});
  }
}

async function loadDescriptor() {
  try {
    const response = await fetch(manifest, { cache: 'no-cache', credentials: 'omit', redirect: 'error' });
    if (!response.ok) throw new Error('Reading cache descriptor unavailable');
    const next = await response.clone().json();
    if (next?.version === 1 && next.retire === true) {
      retired = true;
      descriptor = undefined;
      warming?.controller.abort();
      await mutateCache(async () => {
        try { await caches.delete(storage); }
        catch {
          const cache = await caches.open(storage);
          try { await cache.delete(manifest); }
          catch { await cache.put(manifest, response); }
        } finally { await self.registration.unregister(); }
      });
      return undefined;
    }
    if (!valid(next)) return descriptor;
    if (next.release !== descriptor?.release || !persisted) {
      // Activate the new budget in the same order as page writes.
      await mutateCache(async () => {
        descriptor = next;
        persisted = false;
        let cache;
        try {
          cache = await caches.open(storage);
          await trim(cache, next);
        } catch {
          // Discard a partially trimmed cache. If that fails, remove its offline authority.
          try { await caches.delete(storage); }
          catch { await cache?.delete(manifest).catch(() => {}); }
          return;
        }
        try {
          await cache.put(manifest, response);
          persisted = true;
        } catch {
          // A restart must not pair verified bytes with a superseded manifest.
          await discardManifest(cache);
        }
      });
    }
    return descriptor;
  } catch {
    if (!retired && !descriptor) {
      const retained = await cached(manifest);
      const previous = await retained?.json();
      if (valid(previous)) {
        descriptor = previous;
        persisted = true;
      }
    }
    return descriptor;
  }
}

function current({ revalidate = false } = {}) {
  if (retired) return Promise.resolve(undefined);
  if (check) return check;
  if (!revalidate && descriptor && Date.now() - lastCheck < 15_000) return Promise.resolve(descriptor);
  lastCheck = Date.now();
  check = loadDescriptor().catch(() => descriptor).finally(() => { check = null; });
  return check;
}

async function trim(cache, release, room = 0) {
  const eligible = new Map(Object.entries(release.pages).map(([path, page]) => [key(path, page), page.bytes]));
  const withdrawals = new Set(Array.from(eligible.keys(), withdrawal));
  for (const url of superseded) if (!eligible.has(url)) superseded.delete(url);
  const kept = [];
  let total = room;
  for (const request of await cache.keys()) {
    if (request.url === manifest || withdrawals.has(request.url)) continue;
    if (!eligible.has(request.url)) {
      await cache.delete(request);
      continue;
    }
    const bytes = eligible.get(request.url);
    total += bytes;
    kept.push([request, bytes]);
  }
  for (const [request, bytes] of kept) {
    if (total <= release.policy.storage_bytes) break;
    await cache.delete(request);
    total -= bytes;
  }
}

async function retain(path, page, response, { signal, foreground = false } = {}) {
  if (retired || signal?.aborted || !response.ok || response.redirected || route(response.url) !== path
      || !response.headers.get('content-type')?.toLowerCase().startsWith('text/html')
      || /(?:^|,)\s*(?:private|no-store)\b/i.test(response.headers.get('cache-control') || '')
      || response.headers.has('vary') && response.headers.get('vary').trim().toLowerCase() !== 'accept-encoding') return;
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(page.bytes);
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (received + value.byteLength > bytes.length) {
      void reader.cancel();
      return false;
    }
    bytes.set(value, received);
    received += value.byteLength;
  }
  if (received !== bytes.length) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hash = Array.from(digest, octet => octet.toString(16).padStart(2, '0')).join('');
  if (hash !== page.sha256) return false;
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  const retained = new Response(bytes, { headers, status: 200 });
  const url = key(path, page);
  await mutateCache(async () => {
    const release = descriptor;
    const eligible = release?.pages[path];
    if (retired || signal?.aborted || (!foreground && superseded.has(url))
        || eligible?.sha256 !== page.sha256 || eligible.bytes !== page.bytes) return;
    const cache = await caches.open(storage);
    const marker = withdrawal(url);
    const withdrawn = await cache.match(marker);
    if (withdrawn && !foreground) return;
    if (!await cache.match(url)) {
      if (retired || signal?.aborted) return;
      await trim(cache, release, page.bytes);
      if (retired || signal?.aborted) return;
      await cache.put(url, retained);
    }
    if (foreground) {
      if (withdrawn) await cache.delete(marker);
      superseded.delete(url);
    }
  });
}

function forget(path, page) {
  const url = key(path, page);
  return mutateCache(async () => {
    if (retired || descriptor?.pages[path]?.sha256 !== page.sha256) return;
    superseded.add(url);
    const cache = await caches.open(storage);
    try {
      // Keep the hash rejected across worker restarts and speculative writes.
      await cache.put(withdrawal(url), new Response(null, { status: 410 }));
      await cache.delete(url);
    }
    catch {
      if (await cache.match(withdrawal(url)).catch(() => false)) return;
      // Remove the old bytes before a restarted worker can reload the same index.
      persisted = false;
      try { await caches.delete(storage); }
      catch { await discardManifest(cache); }
    }
  });
}

async function savedPage(response) {
  const html = await response.clone().text();
  const marker = '<p hidden data-reading-cache-status>';
  const marked = html.includes(marker)
    ? html.replace(marker, '<p data-reading-cache-status>')
    : html.replace(/<main\b[^>]*>/i, '$&<p data-reading-cache-status>Showing a saved copy. Reload when you’re back online.</p>');
  if (marked === html) return response;
  // The cache keeps the exact verified bytes. Only the fallback shown to the reader is marked.
  const headers = new Headers(response.headers);
  for (const header of ['etag', 'last-modified', 'content-digest', 'content-md5']) headers.delete(header);
  headers.set('Cache-Control', 'no-store');
  return new Response(marked, { headers });
}

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const path = route(request.url);
  if (request.mode !== 'navigate' || request.method !== 'GET' || !path || request.headers.has('range')) return;
  // Revalidate independently of the descriptor, including routes a release just removed.
  const network = fetch(request, { cache: 'no-cache' });
  // Only speculative warming can reuse a descriptor from the last few seconds.
  const report = current({ revalidate: true });
  event.respondWith(network.catch(async error => {
    await report;
    await writes;
    const page = descriptor?.pages[path];
    const url = page && key(path, page);
    const saved = url && !superseded.has(url) && await cached(withdrawal(url))
      .then(withdrawn => withdrawn ? undefined : cached(url)).catch(() => undefined);
    if (saved) {
      const marked = await savedPage(saved);
      if (!retired && !superseded.has(url) && descriptor?.pages[path]?.sha256 === page.sha256) return marked;
    }
    throw error;
  }));
  const retainNavigation = network.then(async response => {
    if (response.redirected || route(response.url) !== path) return;
    if (response.status === 404 || response.status === 410) {
      const removed = (await report)?.pages[path];
      if (removed) await forget(path, removed);
      return;
    }
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) return;
    const copy = response.clone();
    const page = (await report)?.pages[path];
    if (page && await retain(path, page, copy, { foreground: true }) === false) await forget(path, page);
    void copy.body?.cancel().catch(() => {});
  }).catch(() => {});
  event.waitUntil(Promise.all([report, retainNavigation]));
});

async function warm(source, candidates, signal) {
  const release = await current();
  if (!release || signal.aborted) return;
  const mayWarm = () => !signal.aborted && descriptor === release;
  const needsPage = async (path, page) => {
    const url = key(path, page);
    return !superseded.has(url) && !await cached(withdrawal(url)) && !await cached(url);
  };
  const paths = [...new Map(candidates.slice(0, 48).filter(input => typeof input?.url === 'string').map(input => [
    route(input.url), Number.isInteger(input.priority) ? input.priority : 3
  ])).entries()].filter(([path]) => path && release.pages[path]);
  paths.sort(([a, ap], [b, bp]) => ap - bp || release.pages[a].bytes - release.pages[b].bytes);
  let pages = 0;
  let remaining = release.policy.warm_bytes;
  const fetchPage = async (path, page) => {
    try {
      const address = new URL(path.slice(1), scope);
      const response = await fetch(address, {
        cache: 'no-cache', credentials: 'omit', redirect: 'error', priority: 'low', signal,
      });
      await retain(path, page, response, { signal });
    } catch {
      // Missing entries remain available through ordinary navigation.
    }
  };
  const take = async () => {
    for (;;) {
      const next = paths.shift();
      if (!next || !mayWarm()) return;
      const [path] = next;
      const page = release.pages[path];
      if (!await needsPage(path, page)) continue;
      if (pages >= release.policy.warm_pages || page.bytes > remaining) continue;
      if (!mayWarm()) return;
      pages += 1;
      remaining -= page.bytes;
      await fetchPage(path, page);
    }
  };
  // Store the landed page before beginning a bounded, direct-neighbour pass.
  if (paths[0]?.[0] === source) {
    const [path] = paths.shift();
    const page = release.pages[path];
    if (await needsPage(path, page) && mayWarm()) {
      remaining -= page.bytes;
      pages += 1;
      await fetchPage(path, page);
    }
  }
  await Promise.allSettled([take(), take()]);
}

self.addEventListener('message', event => {
  const source = event.source;
  if (!source?.id || !source.url || !route(source.url)) return;
  const { type, candidates, ticket } = event.data ?? {};
  if (type !== 'pause-reading-cache' && (type !== 'warm-reading-cache' || !Array.isArray(candidates))) return;
  if (type === 'pause-reading-cache') {
    if (warming?.client === source.id) warming.controller.abort();
    return;
  }
  const previous = warming;
  previous?.controller.abort();
  const controller = new AbortController();
  // Keep the two-request limit for the origin even when a second tab starts warming.
  const done = Promise.resolve(previous?.done).then(() =>
    warm(route(source.url), candidates, controller.signal)
  ).catch(() => {}).finally(() => {
    if (warming?.done === done) warming = null;
    if (Number.isSafeInteger(ticket)) {
      source.postMessage({ type: 'reading-cache-settled', ticket, complete: !controller.signal.aborted });
    }
  });
  warming = { client: source.id, controller, done };
  event.waitUntil(done);
});
