import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { readEnquiryContext } from '../scripts/enquiry-context.js';

const source = readFileSync(new URL('../scripts/analytics-consent.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').replace('export function mountAnalyticsConsent', 'function mountAnalyticsConsent');
const key = 'gazette:analytics:site%3Aexample:G-EXAMPLE';
const version = 'initial';
const grantId = '00000000-0000-4000-8000-000000000001';
const savedValue = (value, storedVersion = version) => value === 'allow'
  ? `allow:${storedVersion}:${grantId}` : value === 'decline' ? `decline:${storedVersion}` : value;
const cookieName = 'gazette_analytics_choice_example';
const cookieValue = record => `G-EXAMPLE:${record}`;
test('only the precisely declared arrival campaign crosses the analytics boundary', () => {
  const campaigns = 'video/social/summer/other, video/social/summer/own-channel';
  const query = '?utm_source=video&utm_medium=social&utm_campaign=summer&utm_content=own-channel';
  const allowed = fixture({ campaigns, search: query + '&private=unrelated' });
  assert.deepEqual(allowed.campaign, { source: 'video', medium: 'social', name: 'summer', content: 'own-channel' });
  assert.deepEqual(allowed.events, []);
  assert.equal(fixture({ campaigns, search: query.replace('own-channel', 'other-channel') }).campaign, undefined);
  assert.equal(fixture({ campaigns, search: query + '&utm_source=video' }).campaign, undefined);
});

test('referrers are limited to the public outside hostname and off-origin copies cannot mount', () => {
  const sites = 'site:writer=writer.example.com';
  const referrers = 'example.com, search.example.com';
  assert.equal(fixture({ sites, referrers, referrer: 'https://private.search.example.com/results?q=private#fragment' }).referrerDomain, 'search.example.com');
  assert.equal(fixture({ sites, referrers, referrer: 'https://other.example.com/' }).referrerDomain, 'example.com');
  for (const referrer of ['https://writer.example.com/deep/', 'http://127.0.0.1/a', 'http://localhost/',
    'https://private.test/', 'https://unknown.example.net/', 'https://search.example.com.example.net/',
    'https://someone@search.example.com/a', 'https://search.example.com:8000/a']) {
    assert.equal(fixture({ sites, referrers, referrer }).referrerDomain, undefined);
  }
  const copy = fixture({ origin: 'http://127.0.0.1:8000', saved: 'allow' });
  assert.equal(copy.controller, null);
  assert.deepEqual(copy.events, []);
});
const cookiesByStorage = new WeakMap();
class Element {
  constructor() { this.listeners = new Map(); this.hidden = true; this.textContent = ''; }
  addEventListener(name, action) { const group = this.listeners.get(name) || new Set(); group.add(action); this.listeners.set(name, group); }
  removeEventListener(name, action) { this.listeners.get(name)?.delete(action); }
  emit(type, detail = {}) { for (const action of this.listeners.get(type) || []) action({ type, target: this, currentTarget: this, ...detail }); }
}
function channelBus() {
  const peers = new Set(), messages = [];
  return { messages, BroadcastChannel: class extends Element {
    constructor(name) { super(); this.name = name; peers.add(this); }
    postMessage(data) {
      const message = structuredClone(data);
      messages.push({ name: this.name, data: message });
      for (const peer of peers) {
        if (peer !== this && peer.name === this.name) queueMicrotask(() => {
          if (peers.has(peer)) peer.emit('message', { data: message });
        });
      }
    }
    close() { peers.delete(this); }
  } };
}
function fixture({ saved, storage = new Map(saved === undefined ? [] : [[key, savedValue(saved)]]),
  blocked = false, readOnly = false, absent = false, invalid = false, consentVersion = version,
  bootstrap = false, usable = true, visibleTracking = false, bus, session = new Map(),
  compact = false, savedReadingCopy = false, cookies, cookiesBlocked = false, cookieReadOnly = false,
  sessionBlocked = false, search = '', campaigns = '', manualClock = false, mountingDelay = 0,
  depth = [], videos = [], baseTarget, origin = 'https://example.test', referrer = '', referrers = '', sites = '', docs = '', socials = '', enquiryOrigins } = {}) {
  cookies ??= cookiesByStorage.get(storage) ?? new Map(saved === undefined ? [] : [[cookieName, cookieValue(savedValue(saved))]]);
  cookiesByStorage.set(storage, cookies);
  const cookieHeaders = [];
  const browser = new Element(), status = new Element(), warning = new Element(), reload = new Element();
  const timers = new Map();
  let now = 0, nextTimer = 0;
  browser.performance = {
    getEntriesByType: () => [{ domInteractive: 10 }],
    now: () => now + 10 + mountingDelay,
  };
  browser.setTimeout = (callback, delay) => {
    const id = ++nextTimer;
    timers.set(id, { callback, due: now + delay });
    return id;
  };
  browser.clearTimeout = id => timers.delete(id);
  const advance = duration => {
    now += duration;
    for (const [id, { callback, due }] of timers) {
      if (due > now) continue;
      timers.delete(id);
      callback();
    }
  };
  browser.crypto = { randomUUID };
  if (bus) browser.BroadcastChannel = bus.BroadcastChannel;
  let inaccessible = blocked, writesBlocked = readOnly, removalsBlocked = readOnly;
  let reloads = 0, creates = 0, grants = 0, withdrawals = 0;
  const localStorage = {
    getItem(name) { if (inaccessible) throw new Error('storage blocked'); return storage.get(name) ?? null; },
    setItem(name, value) { if (inaccessible || writesBlocked) throw new Error('storage write blocked'); storage.set(name, value); },
    removeItem(name) { if (inaccessible || removalsBlocked) throw new Error('storage removal blocked'); storage.delete(name); }
  };
  Object.defineProperty(browser, 'localStorage', { get() { if (inaccessible) throw new Error('storage blocked'); return localStorage; } });
  if (!sessionBlocked) browser.sessionStorage = {
    getItem: name => session.get(name) ?? null,
    setItem: (name, value) => session.set(name, value),
    removeItem: name => session.delete(name),
  };
  browser.location = { origin, hostname: new URL(origin).hostname, protocol: 'https:', search, reload() { reloads++; } };
  const inputs = ['allow', 'decline'].map(value => Object.assign(new Element(), { value, checked: false }));
  const field = new Element();
  const binding = { textContent: JSON.stringify({ binding: { contract: invalid ? 'wrong' : 'publication-analytics-v1', measurement_id: 'G-EXAMPLE' }, consentVersion, publicPageUrl: 'https://example.test/article/', contentGroup: 'article', release: 'fixture-2026', campaigns, sites, referrers, docs, socials, enquiryOrigins, coordinates: { site: 'site:example', content_id: 'article:example' } }) };
  const children = { '[data-analytics-status]': status, '[data-analytics-storage]': warning, '[data-analytics-reload]': reload, '[data-analytics-binding]': binding };
  field.querySelector = selector => children[selector] || null;
  field.querySelectorAll = () => inputs;
  field.getAttribute = name => name.replace('data-status-', '');
  const tenant = { ownerDocument: { defaultView: browser }, querySelector: selector =>
    absent ? null : selector === '[data-analytics-banner]' ? banner : field };
  let state = { consent: 'withheld', tag: 'not-requested' }, settle, fail, pending;
  const events = [], submissions = [], callbacks = [], navigations = [];
  const sdk = {
    status: () => ({ ...state }),
    event(name, coordinates, transport) {
      const fields = {
        content_view: [], cta_click: ['button'], intake_start: ['button'], cross_site_navigate: ['button'],
        cta_view: ['button'], subscribe_start: ['button'], read_depth: ['percent'], video_open: ['video'],
        video_start: ['video'], video_progress: ['percent', 'video'], video_complete: ['video'], link_open: ['button'],
      };
      const optional = { cta_view: ['placement'], intake_start: ['placement', 'origin_site', 'origin_content_id', 'origin_button'],
        link_open: ['placement', 'destination_host'] };
      assert.ok(Object.hasOwn(fields, name));
      assert.equal(coordinates.site, 'site:example'); assert.equal(coordinates.content_id, 'article:example');
      const required = ['content_id', 'site', ...fields[name]];
      assert.deepEqual(Object.keys(coordinates).filter(key => !optional[name]?.includes(key)).sort(), required.sort());
      if (state.consent !== 'granted' || state.tag !== 'loaded') return { submitted: false };
      events.push(name);
      submissions.push({ name, coordinates: JSON.parse(JSON.stringify(coordinates)) });
      if (transport) {
        assert.equal(typeof transport.onProcessed, 'function');
        callbacks.push(transport.onProcessed);
      }
      return { submitted: true };
    },
    grant(stillAllowed) {
      grants++;
      assert.notEqual(state.consent, 'withdrawn', 'the UI must never regrant a withdrawn document');
      state.consent = 'granted';
      if (!pending) {
        state.tag = 'loading';
        pending = new Promise((resolve, reject) => {
          settle = () => {
            if (state.consent === 'granted') {
              if (stillAllowed()) state.tag = 'loaded';
              else sdk.withdraw();
            }
            resolve(sdk.status());
          };
          fail = () => { state.tag = 'failed'; reject(new Error('load failed')); };
        });
      }
      return pending;
    },
    withdraw() { withdrawals++; state.consent = 'withdrawn'; return sdk.status(); }
  };
  const document = new Element();
  document.readyState = 'loading';
  document.defaultView = browser;
  document.referrer = referrer;
  document.createElement = tag => {
    assert.equal(tag, 'a');
    const attributes = {};
    return {
      setAttribute(name, value) { attributes[name] = value; },
      click() { navigations.push({ href: this.href, target: this.target, ...attributes }); },
    };
  };
  Object.defineProperty(document, 'cookie', {
    get() {
      if (cookiesBlocked) throw new Error('cookies blocked');
      return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    },
    set(header) {
      if (cookiesBlocked || cookieReadOnly) return;
      cookieHeaders.push(header);
      const entry = header.split(';', 1)[0];
      const boundary = entry.indexOf('=');
      cookies.set(entry.slice(0, boundary), entry.slice(boundary + 1));
    },
  });
  document.visibilityState = 'visible';
  document.body = { insertBefore() {} };
  tenant.ownerDocument = document;
  const anchors = [], observers = [];
  const marks = depth.map(value => ({
    top: 1200,
    getAttribute: () => value.toString(),
    getBoundingClientRect() { return { top: this.top }; },
  }));
  const players = videos.map(identifier => Object.assign(new Element(), {
    getAttribute: () => identifier, duration: 100, currentTime: 0, seeking: false, ended: false,
    played: { length: 0 },
    playback(ranges, { ended = false, seeking = false } = {}) {
      this.ended = ended;
      this.seeking = seeking;
      this.played = { length: ranges.length, start: index => ranges[index][0], end: index => ranges[index][1] };
      this.emit(ended ? 'ended' : 'timeupdate');
    },
  }));
  document.documentElement = { clientHeight: 800 };
  document.querySelectorAll = selector => selector.startsWith('main[data-family') ? marks
    : selector.startsWith('video') ? players : anchors;
  const banner = new Element(), bannerWarning = new Element();
  banner.parentElement = new Element();
  const bannerChoices = ['allow', 'decline'].map(value => Object.assign(new Element(), {
    getAttribute: name => name === 'data-analytics-choice' ? value : null
  }));
  banner.querySelectorAll = () => bannerChoices;
  banner.querySelector = () => bannerWarning;
  banner.contains = element => bannerChoices.includes(element);
  const trigger = { getClientRects: () => compact ? [] : [{}], focus() { document.activeElement = trigger; } };
  const menu = { getClientRects: () => compact ? [{}] : [], focus() { document.activeElement = menu; } };
  if (visibleTracking) {
    browser.IntersectionObserverEntry = class {};
    browser.IntersectionObserverEntry.prototype.isVisible = false;
    browser.IntersectionObserver = class {
      constructor(callback, options) { this.callback = callback; this.options = options; this.observed = new Set(); observers.push(this); }
      observe(anchor) { this.observed.add(anchor); }
      unobserve(anchor) { this.observed.delete(anchor); }
      disconnect() { this.observed.clear(); }
    };
  }
  let settingsReady = !bootstrap;
  document.querySelector = selector => {
    if (selector === '[data-reading-cache-status]:not([hidden])') return savedReadingCopy ? {} : null;
    if (selector === 'body > footer') return null;
    if (selector === 'base[target]') return baseTarget ? { getAttribute: () => baseTarget } : null;
    if (selector === '[data-command-trigger="settings"]') return trigger;
    if (selector === '.frame__menu') return menu;
    trigger.hidden = !usable || !settingsReady;
    return { querySelector: query => ({
      'dialog': { showModal() {} }, '[data-command-trigger="settings"]': trigger,
      '[data-tenant="settings"]': tenant
    })[query] };
  };
  let campaign, referrerDomain;
  const context = vm.createContext({ URL, URLSearchParams, readEnquiryContext, ...(bootstrap ? { document } : {}), createAnalytics(configuration, window) {
    creates++; assert.equal(window, browser);
    const { campaign: selected, referrerDomain: domain, ...bindingConfig } = JSON.parse(JSON.stringify(configuration));
    assert.deepEqual(bindingConfig, { measurementId: 'G-EXAMPLE', publicPageUrl: 'https://example.test/article/', contentGroup: 'article', release: 'fixture-2026' });
    campaign = selected;
    referrerDomain = domain;
    return sdk;
  } });
  vm.runInContext(source, context);
  const controller = bootstrap ? null : context.mountAnalyticsConsent(tenant);
  if (!manualClock) advance(3000);
  return {
    browser, document, field, status, warning, reload, storage, cookies, cookieHeaders, session, controller, events, submissions, observers, banner, bannerWarning, trigger, menu, campaign, referrerDomain, advance, callbacks, navigations,
    openSettings() {
      settingsReady = true;
      document.emit('publication-shell-ready');
      if (!manualClock) advance(3000);
    },
    anchor(button, kind = 'internal-native', { href = true, anchor = true, action, links = 0, target, writing = false, attributes = {} } = {}) {
      attributes = { 'data-enquiry-button': button, 'data-gazette-destination-kind': kind, 'data-analytics-action': action, ...attributes };
      const wrapper = {
        getAttribute: name => ({ 'data-analytics-action': action, 'data-analytics-target': target })[name] ?? null,
        querySelectorAll: () => Array(links),
      };
      const link = {
        href: typeof href === 'string' ? href : undefined,
        hasAttribute: name => name === 'href' ? Boolean(href) : attributes[name] != null,
        getAttribute: name => {
          if (name !== 'href') return attributes[name] ?? null;
          return href === true ? null : href;
        },
        closest: selector => {
          if (selector === '[data-analytics-action]') return action ? (links ? wrapper : link) : null;
          if (selector.startsWith('.publication-body')) return writing ? link : null;
          assert.equal(selector, 'a');
          return anchor ? link : null;
        } };
      Object.defineProperty(link, 'textContent', { get() { assert.fail('link copy must not be read for event data'); } });
      anchors.push(link); return link;
    },
    click(anchor, detail = {}) {
      const event = {
        type: 'click', target: anchor, button: 0, defaultPrevented: false, cancelable: true,
        preventDefault() { this.defaultPrevented = true; }, ...detail,
      };
      for (const surface of [document, browser]) {
        for (const listener of surface.listeners.get('click') ?? []) listener(event);
      }
      return event;
    },
    auxiliary(anchor, detail = {}) { document.emit('auxclick', { type: 'auxclick', target: anchor, button: 1, defaultPrevented: false, ...detail }); },
    visibility(anchor, detail = {}) { observers.at(-1).callback([{ target: anchor, isIntersecting: true, intersectionRatio: 1, isVisible: true, ...detail }]); },
    markers: marks, players,
    depth(percent, detail = {}) {
      const mark = marks.find(item => Number(item.getAttribute('data-reading-depth')) === percent);
      observers[0].callback([{ target: mark, time: browser.performance.now(), isIntersecting: true,
        intersectionRatio: 1, isVisible: true, ...detail }]);
    },
    get grants() { return grants; }, get creates() { return creates; }, get withdrawals() { return withdrawals; }, get reloads() { return reloads; },
    get selected() { return inputs.find(input => input.checked)?.value; },
    choose(value) { inputs.forEach(input => { input.checked = input.value === value; }); inputs.find(input => input.value === value).emit('change'); },
    chooseInBanner(value) {
      const button = bannerChoices.find(item => item.getAttribute('data-analytics-choice') === value);
      document.activeElement = button;
      button.emit('click');
    },
    async loaded() { settle(); await new Promise(resolve => setImmediate(resolve)); }, async failed() { fail(); await new Promise(resolve => setImmediate(resolve)); },
    block() { inaccessible = true; },
    blockWrites() { writesBlocked = true; },
    blockRemovals() { removalsBlocked = true; },
    blockCookieWrites() { cookieReadOnly = true; },
    blockCookies() { cookiesBlocked = true; },
    restoreAccess() {
      inaccessible = false; writesBlocked = false; removalsBlocked = false;
      cookiesBlocked = false; cookieReadOnly = false;
    },
    storageEvent(detail = {}) { browser.emit('storage', { key, newValue: storage.get(key) ?? null, storageArea: localStorage, ...detail }); }
  };
}

test('absent or invalid bindings create no active analytics controls', () => {
  for (const options of [{ absent: true }, { invalid: true }, { consentVersion: '' }, { consentVersion: 'unsafe version' }]) {
    const f = fixture(options);
    assert.equal(f.controller, null); assert.equal(f.creates, 0); assert.equal(f.field.hidden, true);
    assert.equal(f.banner.hidden, true);
    assert.equal(f.browser.listeners.size, 0);
  }
});
test('a marked reading copy never creates a provider client, even with a saved Allow', () => {
  const f = fixture({ saved: 'allow', savedReadingCopy: true });
  assert.equal(f.controller, null);
  assert.equal(f.creates, 0);
  assert.equal(f.field.hidden, true);
  assert.equal(f.banner.hidden, true);
  assert.equal(f.storage.get(key), savedValue('allow'));
});

test('unknown, corrupt, declined and inaccessible storage withhold analytics', () => {
  for (const options of [{}, { saved: 'garbage' }, { saved: 'decline' }, { saved: 'allow', blocked: true }]) {
    const f = fixture(options);
    assert.equal(f.grants, 0); assert.equal(f.selected, 'decline'); assert.equal(f.status.textContent, 'off');
    assert.equal(f.field.hidden, false); assert.equal(f.events.length, 0);
  }
});
test('Allow saves its scoped choice and sends one content view only after loading', async () => {
  const f = fixture(); f.choose('allow'); f.choose('allow');
  assert.match(f.storage.get(key), /^allow:initial:[0-9a-f-]{36}$/); assert.equal(f.status.textContent, 'loading'); assert.equal(f.events.length, 0);
  await f.loaded(); assert.equal(f.events.length, 1); assert.equal(f.status.textContent, 'on');
  f.browser.emit('pageshow'); assert.equal(f.events.length, 1);
});
test('a saved Allow starts a fresh document without opening the notice', async () => {
  const first = fixture(); first.chooseInBanner('allow'); await first.loaded();
  const f = fixture({ storage: first.storage });
  assert.equal(f.grants, 1); assert.equal(f.banner.hidden, true);
  assert.equal(f.selected, 'allow');
  assert.equal(first.cookies.get(cookieName), cookieValue(first.storage.get(key)));
  assert.match(first.cookieHeaders.at(-1), /; Path=\/; Max-Age=31536000; SameSite=Lax; Secure$/);
  await f.loaded();
  assert.deepEqual(f.events, ['content_view']);
});
test('missing, unreadable, foreign and mismatched cookie records cannot restore Allow', () => {
  for (const options of [
    { cookies: new Map() }, { cookiesBlocked: true },
    { cookies: new Map([[cookieName, savedValue('allow')]]) },
    { cookies: new Map([[cookieName, cookieValue(savedValue('allow', 'old'))]]) },
    { cookies: new Map([[cookieName, cookieValue(savedValue('allow').replace(/1$/, '2'))]]) },
  ]) {
    const f = fixture({ saved: 'allow', ...options });
    assert.equal(f.grants, 0);
    assert.equal(f.selected, 'decline');
  }
});

test('Decline before any grant can be changed without reloading', async () => {
  const f = fixture(); f.choose('decline'); assert.equal(f.withdrawals, 0);
  f.choose('allow'); await f.loaded(); assert.equal(f.status.textContent, 'on');
});
test('withdrawing during loading prevents a late content view', async () => {
  const f = fixture(); f.choose('allow'); f.choose('decline'); await f.loaded();
  assert.equal(f.withdrawals, 1); assert.equal(f.events.length, 0); assert.equal(f.status.textContent, 'off');
  assert.equal(f.storage.get(key), savedValue('decline'));
});
test('re-Allow in Settings saves the new choice and reloads once without asking again', async () => {
  const f = fixture(); f.choose('allow'); await f.loaded(); f.choose('decline'); f.choose('allow');
  assert.equal(f.grants, 1); assert.equal(f.reloads, 1);
  assert.equal(f.selected, 'allow');
  const next = fixture({ storage: f.storage });
  assert.equal(next.grants, 1);
  await next.loaded();
  assert.deepEqual(next.events, ['content_view']);
});

test('unavailable storage cannot grant; withdrawing still works after storage fails', async () => {
  const f = fixture({ blocked: true }); f.choose('allow');
  assert.equal(f.grants, 0); assert.equal(f.warning.hidden, false); assert.equal(f.selected, 'decline');
  const active = fixture(); active.choose('allow'); await active.loaded(); active.block(); active.choose('decline');
  assert.equal(active.withdrawals, 1); assert.equal(active.status.textContent, 'off'); assert.equal(active.warning.hidden, true);
});
test('a failed local write falls back to the cookie and clears the local grant when possible', async () => {
  const active = fixture(); active.choose('allow'); await active.loaded();
  active.blockWrites();
  active.choose('decline');
  assert.equal(active.withdrawals, 1);
  assert.equal(active.storage.has(key), false);
  assert.equal(active.cookies.get(cookieName), cookieValue(savedValue('decline')));
  const next = fixture({ storage: active.storage });
  assert.equal(next.grants, 0);
  assert.equal(next.banner.hidden, true);
});

test('Off survives restart if either of its two durable records can be written', async () => {
  for (const failure of ['local', 'cookie']) {
    const active = fixture(); active.choose('allow'); await active.loaded();
    const grant = active.storage.get(key);
    if (failure === 'local') { active.blockWrites(); active.blockRemovals(); }
    else active.blockCookieWrites();
    active.choose('decline');
    assert.equal(active.withdrawals, 1);
    assert.equal(active.warning.hidden, true);
    assert.equal(active.storage.get(key), failure === 'local' ? grant : savedValue('decline'));
    assert.equal(active.cookies.get(cookieName), cookieValue(failure === 'cookie' ? grant : savedValue('decline')));
    active.controller.dispose();
    const next = fixture({ storage: active.storage });
    assert.equal(next.grants, 0);
    assert.equal(next.banner.hidden, true);
  }
});

test('a healthy live tab records exact withdrawal when its peer cannot write either store', async () => {
  const bus = channelBus();
  const active = fixture({ bus });
  active.choose('allow'); await active.loaded();
  const sibling = fixture({ storage: active.storage, bus });
  const otherVersion = fixture({ consentVersion: 'other', bus });
  otherVersion.choose('allow');
  await Promise.all([sibling.loaded(), otherVersion.loaded()]);
  const grant = active.storage.get(key);
  bus.messages.length = 0;
  active.blockWrites(); active.blockRemovals(); active.blockCookieWrites();
  active.choose('decline');
  assert.equal(active.storage.get(key), grant);
  assert.equal(active.withdrawals, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sibling.withdrawals, 1);
  assert.equal(otherVersion.withdrawals, 0);
  assert.deepEqual(bus.messages, [{ name: `${key}:${version}`, data: grant }]);
  assert.equal(active.storage.get(key), savedValue('decline'));
  assert.equal(active.cookies.get(cookieName), cookieValue(savedValue('decline')));
  assert.equal(fixture({ storage: active.storage }).banner.hidden, true);
  active.restoreAccess();
  active.browser.emit('focus');
  assert.equal(active.warning.hidden, true);
});

test('a delayed withdrawal receipt leaves a newer deliberate grant intact', async () => {
  const bus = channelBus();
  const active = fixture({ bus });
  const sibling = fixture({ storage: active.storage, bus });
  active.choose('allow'); await active.loaded();
  const grant = active.storage.get(key);
  active.block(); active.blockCookieWrites();
  active.choose('decline');
  sibling.choose('allow'); await sibling.loaded();
  const newer = active.storage.get(key);
  assert.notEqual(newer, grant);
  assert.equal(sibling.withdrawals, 0);
  assert.equal(active.cookies.get(cookieName), cookieValue(newer));
  active.restoreAccess(); active.browser.emit('focus');
  assert.equal(active.storage.get(key), newer);
  assert.equal(fixture({ storage: active.storage }).grants, 1);
});
test('an unreadable receiving tab remembers which grant it must revoke when storage recovers', async () => {
  const bus = channelBus();
  const source = fixture({ bus }); source.choose('allow'); await source.loaded();
  const peer = fixture({ storage: source.storage, bus }); await peer.loaded();
  for (const tab of [source, peer]) { tab.block(); tab.blockCookies(); }
  source.choose('decline');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peer.withdrawals, 1);
  peer.restoreAccess();
  peer.browser.emit('focus');
  assert.equal(peer.storage.get(key), savedValue('decline'));
  assert.equal(peer.cookies.get(cookieName), cookieValue(savedValue('decline')));
  assert.equal(fixture({ storage: peer.storage }).grants, 0);
});

test('the source retries exact withdrawal after both stores recover', async () => {
  const active = fixture(); active.choose('allow'); await active.loaded();
  active.block(); active.blockCookieWrites();
  active.choose('decline');
  active.restoreAccess();
  assert.equal(fixture({ storage: active.storage, session: active.session }).grants, 0);
  active.browser.emit('focus');
  assert.equal(active.storage.get(key), savedValue('decline'));
  assert.equal(active.cookies.get(cookieName), cookieValue(savedValue('decline')));
  assert.equal(fixture({ storage: active.storage }).grants, 0);
});

test('a pending Decline does not override consent under a newer notice version', async () => {
  const active = fixture();
  active.choose('allow'); await active.loaded();
  active.blockWrites(); active.blockRemovals(); active.blockCookieWrites();
  active.choose('decline');
  active.restoreAccess();
  active.storage.set(key, savedValue('allow', 'revised'));
  active.browser.emit('pagehide');
  assert.equal(active.storage.get(key), savedValue('allow', 'revised'));
});
test('an old scope or version must ask again and can replace an old grant with Decline', () => {
  const storage = new Map([['gazette:analytics:G-EXAMPLE', 'allow'], [key, savedValue('allow')]]);
  const f = fixture({ storage, consentVersion: 'new-version' });
  assert.equal(f.grants, 0);
  assert.equal(f.banner.hidden, false);
  f.chooseInBanner('decline');
  assert.equal(storage.get(key), 'decline:new-version');
  assert.equal(fixture({ storage }).grants, 0);
  assert.equal(fixture({ storage, session: f.session, consentVersion: 'new-version' }).banner.hidden, true);
});
test('an unreadable store stops a restored active page', async () => {
  const active = fixture(); active.choose('allow'); await active.loaded();
  active.block();
  active.browser.emit('pageshow', { persisted: true });
  assert.equal(active.withdrawals, 1);
});

test('first visit and Settings share one choice, with a focus return when the notice closes', async () => {
  const f = fixture();
  assert.equal(f.banner.hidden, false);
  assert.equal(f.grants, 0);
  f.chooseInBanner('allow');
  assert.equal(f.banner.hidden, true);
  assert.equal(f.selected, 'allow');
  assert.equal(f.document.activeElement, f.trigger);
  await f.loaded();
  f.choose('decline');
  assert.equal(f.withdrawals, 1);
  assert.equal(f.banner.hidden, true);
});
test('a decline from the notice persists across new tabs and visits', () => {
  const f = fixture();
  f.chooseInBanner('decline');
  assert.equal(f.banner.hidden, true);
  assert.equal(f.storage.get(key), savedValue('decline'));
  const later = fixture({ storage: f.storage });
  assert.equal(later.banner.hidden, true);
  assert.equal(later.grants, 0);
  f.storage.clear(); f.cookies.clear();
  assert.equal(fixture({ storage: f.storage, session: f.session }).banner.hidden, false);
});
test('an unanswered open tab or restored page dismisses the notice after another tab answers', () => {
  for (const value of ['allow', 'decline']) {
    for (const restored of [false, true]) {
      const f = fixture();
      assert.equal(f.banner.hidden, false);
      f.storage.set(key, savedValue(value));
      f.cookies.set(cookieName, cookieValue(savedValue(value)));
      if (restored) f.browser.emit('pageshow', { persisted: true });
      else f.storageEvent();
      assert.equal(f.banner.hidden, true);
      assert.equal(f.grants, value === 'allow' ? 1 : 0);
    }
  }
});
test('the notice waits three seconds while measurement stays off', () => {
  const f = fixture({ manualClock: true });
  assert.equal(f.banner.hidden, true);
  f.advance(2999);
  assert.equal(f.banner.hidden, true);
  f.advance(1);
  assert.equal(f.banner.hidden, false);
  assert.equal(f.grants, 0);
  assert.deepEqual(f.events, []);
});

test('a late analytics module counts the time the page has already been ready', () => {
  const f = fixture({ manualClock: true, mountingDelay: 2300 });
  f.advance(699);
  assert.equal(f.banner.hidden, true);
  f.advance(1);
  assert.equal(f.banner.hidden, false);
});

test('a saved choice or disposal cancels a pending notice', () => {
  const settings = fixture({ manualClock: true });
  settings.choose('decline');
  const anotherTab = fixture({ manualClock: true });
  anotherTab.storage.set(key, savedValue('decline'));
  const disposed = fixture({ manualClock: true });
  disposed.controller.dispose();
  for (const page of [settings, anotherTab, disposed]) {
    page.advance(5000);
    assert.equal(page.banner.hidden, true);
    assert.equal(page.grants, 0);
  }
});

test('compact focus returns to Menu when a banner answer hides the notice', () => {
  const f = fixture({ compact: true });
  f.chooseInBanner('decline');
  assert.equal(f.banner.hidden, true);
  assert.equal(f.document.activeElement, f.menu);
});
test('withdrawal leaves the notice hidden during a storage failure and through retry', async () => {
  const f = fixture();
  f.chooseInBanner('allow'); await f.loaded();
  f.blockWrites(); f.blockRemovals(); f.blockCookieWrites();
  f.choose('decline');
  assert.equal(f.banner.hidden, true);
  assert.equal(f.bannerWarning.hidden, false);
  assert.equal(f.withdrawals, 1);
  f.restoreAccess();
  f.browser.emit('focus');
  assert.equal(f.bannerWarning.hidden, true);
  assert.equal(f.banner.hidden, true);
});
test('an unsaved first Decline dismisses the current tab and retry records it for later visits', () => {
  const f = fixture({ readOnly: true, cookieReadOnly: true });
  f.chooseInBanner('decline');
  assert.equal(f.banner.hidden, true);
  assert.equal(f.warning.hidden, false);
  assert.equal(fixture({ storage: f.storage, session: f.session }).banner.hidden, true);
  assert.equal(fixture({ storage: f.storage }).banner.hidden, false);
  f.restoreAccess();
  f.browser.emit('focus');
  assert.equal(f.storage.get(key), savedValue('decline'));
  assert.equal(fixture({ storage: f.storage }).banner.hidden, true);
});
test('a decline made while both copies are unreadable stays off when an old Allow reappears', () => {
  for (const sessionBlocked of [false, true]) {
    const f = fixture({ saved: 'allow', blocked: true, cookiesBlocked: true, sessionBlocked });
    assert.equal(f.banner.hidden, false);
    f.chooseInBanner('decline');
    f.restoreAccess();
    f.browser.emit('focus');
    assert.equal(f.grants, 0);
    assert.equal(f.selected, 'decline');
    assert.equal(f.warning.hidden, false);
    assert.equal(f.banner.hidden, true);
    f.choose('decline');
    assert.equal(f.storage.get(key), savedValue('decline'));
    assert.equal(fixture({ storage: f.storage }).grants, 0);
  }
});
test('a peer message cannot replace an explicit decline made while both stores are unreadable', async () => {
  const bus = channelBus();
  const stale = fixture({ bus }); stale.choose('allow'); await stale.loaded();
  const newer = fixture({ storage: stale.storage }); newer.choose('allow'); await newer.loaded();
  const current = fixture({ storage: stale.storage, blocked: true, cookiesBlocked: true, bus });
  current.chooseInBanner('decline');
  stale.block(); stale.blockCookies();
  stale.choose('decline');
  await new Promise(resolve => setImmediate(resolve));
  current.restoreAccess();
  current.browser.emit('focus');
  assert.equal(current.selected, 'decline');
  assert.equal(current.warning.hidden, false);
  assert.equal(current.grants, 0);
});
test('an unreadable tab keeps its exact local decline when a peer sends a different old grant', async () => {
  const bus = channelBus();
  const stale = fixture({ bus }); stale.choose('allow'); await stale.loaded();
  const setting = fixture({ storage: stale.storage }); setting.choose('allow'); await setting.loaded();
  const current = fixture({ storage: stale.storage, bus }); await current.loaded();
  current.block(); current.blockCookies(); current.choose('decline');
  stale.block(); stale.blockCookies(); stale.choose('decline');
  await new Promise(resolve => setImmediate(resolve));
  current.restoreAccess();
  current.browser.emit('focus');
  assert.equal(current.storage.get(key), savedValue('decline'));
  assert.equal(fixture({ storage: current.storage, session: current.session }).grants, 0);
});
test('same-origin storage withdrawal, deletion and clearing stop active documents', async () => {
  for (const value of ['decline', undefined]) {
    const f = fixture(); f.choose('allow'); await f.loaded();
    value ? f.storage.set(key, savedValue(value)) : f.storage.clear();
    f.storageEvent({ key: value ? key : null });
    assert.equal(f.withdrawals, 1); assert.equal(f.selected, 'decline'); assert.equal(f.status.textContent, 'off');
  }
});
test('unrelated storage events are ignored; returning from page cache rechecks consent', async () => {
  const f = fixture(); f.choose('allow'); await f.loaded(); f.storage.clear();
  f.storageEvent({ key: 'other-setting' }); f.storageEvent({ storageArea: {} }); assert.equal(f.withdrawals, 0);
  f.browser.emit('pageshow'); assert.equal(f.withdrawals, 1);
});
test('tag failure reports that analytics stays off', async () => {
  const f = fixture(); f.choose('allow'); await f.failed();
  assert.equal(f.events.length, 0); assert.equal(f.status.textContent, 'failed');
});
test('disposing removes controls and listeners and stops an active controller', async () => {
  const f = fixture(); f.choose('allow'); await f.loaded(); f.controller.dispose();
  assert.equal(f.withdrawals, 1); assert.equal(f.field.hidden, true);
  assert.equal([...f.browser.listeners.values()].reduce((count, group) => count + group.size, 0), 0);
  f.choose('allow'); assert.equal(f.grants, 1);
});


test('the standalone module waits for deferred Settings and then asks an unanswered visitor', async () => {
  const f = fixture({ bootstrap: true });
  assert.equal(f.creates, 0); f.openSettings();
  assert.equal(f.grants, 0);
  assert.equal(f.banner.hidden, false);
  f.chooseInBanner('allow'); await f.loaded();
  assert.equal(f.events.length, 1);
});
test('an unavailable Settings trigger prevents any grant', () => {
  const f = fixture({ saved: 'allow', bootstrap: true, usable: false });
  f.openSettings(); assert.equal(f.creates, 0); assert.equal(f.field.hidden, true);
});

test('marked links emit nothing before consent or while loading, and never replay those clicks', async () => {
  const f = fixture(), link = f.anchor('services-link', 'cross-site');
  f.click(link); f.choose('allow'); f.click(link); assert.equal(f.events.length, 0);
  await f.loaded(); assert.deepEqual(f.events, ['content_view']);
  f.click(link);
  assert.deepEqual(f.events, ['content_view', 'cta_click', 'cross_site_navigate']);
  assert.deepEqual(f.submissions.slice(1), ['cta_click', 'cross_site_navigate'].map(name => ({ name,
    coordinates: { site: 'site:example', content_id: 'article:example', button: 'services-link' } })));
});
test('nested and keyboard clicks keep native navigation and send only fixed marker coordinates', async () => {
  const f = fixture(); f.choose('allow'); await f.loaded();
  const link = f.anchor('services-footer');
  f.click({ closest: selector => link.closest(selector) }, { detail: 0 });
  f.click({ parentElement: link });
  assert.deepEqual(f.events, ['content_view', 'cta_click', 'cta_click']);
  assert.deepEqual(f.submissions[1].coordinates, { site: 'site:example', content_id: 'article:example', button: 'services-footer' });
});
test('the marked email action emits intake_start without an address or cross-site event', async () => {
  const f = fixture(); f.choose('allow'); await f.loaded(); f.click(f.anchor('enquiry-email', 'cross-site'));
  assert.deepEqual(f.events, ['content_view', 'intake_start']);
  assert.equal(f.submissions[1].coordinates.button, 'enquiry-email');
});
test('newsletter impressions and handoffs stay distinct by placement', async () => {
  const f = fixture({ visibleTracking: true });
  const placements = ['newsletter-about', 'newsletter-menu', 'newsletter-footer', 'newsletter-blog', 'newsletter-collection'];
  const newsletter = placements.map((action, index) => f.anchor(undefined, 'cross-site', { action, links: index === 0 ? 1 : 0 }));
  const duplicate = f.anchor(undefined, 'cross-site', { action: 'newsletter-about' });
  f.click(newsletter[0]);
  f.choose('allow');
  await f.loaded();
  assert.deepEqual(f.events, ['content_view']);
  for (const link of [...newsletter, duplicate]) f.visibility(link);
  for (const link of newsletter) f.click(link);
  assert.deepEqual(f.events, ['content_view', ...placements.map(() => 'cta_view'), ...placements.map(() => 'subscribe_start')]);
  assert.deepEqual(f.submissions.slice(1).map(({ coordinates }) => coordinates.button), [...placements, ...placements]);
});
test('opening the newsletter with the middle button observes the native handoff only after consent', async () => {
  const f = fixture();
  const newsletter = f.anchor(undefined, 'external', { action: 'newsletter-footer' });
  const services = f.anchor('services-footer');
  f.auxiliary(newsletter);
  f.choose('allow');
  f.auxiliary(newsletter);
  await f.loaded();
  f.auxiliary(newsletter, { button: 2 });
  f.auxiliary(newsletter, { defaultPrevented: true });
  f.auxiliary(services);
  f.auxiliary(newsletter);
  assert.deepEqual(f.events, ['content_view', 'subscribe_start']);
  assert.equal(f.submissions[1].coordinates.button, 'newsletter-footer');
  f.choose('decline');
  f.auxiliary(newsletter);
  assert.deepEqual(f.events, ['content_view', 'subscribe_start']);
  assert.equal(f.document.listeners.get('auxclick')?.size ?? 0, 0);
});
test('publication actions exclude ambiguous wrappers, old markers and plain prose links', async () => {
  const f = fixture({ visibleTracking: true });
  const resume = f.anchor(undefined, 'internal-native', { action: 'resume' });
  const ambiguous = f.anchor(undefined, 'internal-native', { action: 'newsletter-about', links: 2 });
  const unknown = f.anchor(undefined, 'internal-native', { action: 'newsletter' });
  const wrongAttribute = f.anchor('newsletter-menu');
  const ordinary = f.anchor(undefined, 'cross-site');
  f.choose('allow');
  await f.loaded();
  for (const link of [resume, ambiguous, unknown, wrongAttribute, ordinary]) f.click(link);
  assert.deepEqual(f.events, ['content_view', 'intake_start']);
  assert.equal(f.submissions[1].coordinates.button, 'resume');
  assert.deepEqual([...f.observers[0].observed], [resume]);
});
test('Contact and the exact résumé link measure distinct consented actions', async () => {
  const f = fixture({ visibleTracking: true });
  const booking = 'https://meet.example.test/';
  const contact = f.anchor(undefined, 'external', { action: 'contact-menu', href: booking });
  const ordinary = 'mailto:owner@example.test';
  const target = ordinary + '?subject=R%C3%A9sum%C3%A9%20request';
  const resume = f.anchor(undefined, 'external', { action: 'resume', links: 4, target, href: target });
  const other = f.anchor(undefined, 'external', { action: 'resume', links: 4, target, href: ordinary });
  f.click(contact);
  f.click(resume);
  assert.deepEqual(f.events, []);
  f.choose('allow');
  await f.loaded();
  f.visibility(contact);
  f.visibility(resume);
  assert.equal(f.click(contact, { isTrusted: true }).defaultPrevented, true);
  assert.equal(f.callbacks.length, 1);
  f.callbacks[0](); f.callbacks[0]();
  assert.deepEqual(f.navigations, [{ href: booking, target: '_self' }]);
  f.auxiliary(contact);
  f.click(resume);
  f.click(other);
  assert.deepEqual(f.events, ['content_view', 'cta_view', 'cta_view', 'cta_click', 'cta_click', 'intake_start', 'link_open']);
  assert.deepEqual(f.submissions.slice(1).map(({ coordinates }) => coordinates.button),
    ['contact-menu', 'resume', 'contact-menu', 'contact-menu', 'resume', 'email-link']);
});
test('bylines count one consented crossing and never count a view', async () => {
  const f = fixture({ visibleTracking: true });
  const crossing = f.anchor(undefined, 'cross-site', { action: 'byline' });
  const internal = f.anchor(undefined, 'internal-native', { action: 'byline' });
  f.click(crossing);
  assert.deepEqual(f.events, []);
  f.choose('allow');
  await f.loaded();
  assert.equal(f.observers[0].observed.size, 0);
  f.visibility(crossing);
  f.visibility(internal);
  f.auxiliary(crossing);
  f.click(internal);
  f.click(crossing);
  assert.deepEqual(f.events, ['content_view', 'cross_site_navigate']);
  assert.equal(f.submissions[1].coordinates.button, 'byline');
});
test('prevented, nonprimary, unmarked, unknown and non-anchor interactions are ignored', async () => {
  const f = fixture(); f.choose('allow'); await f.loaded();
  const link = f.anchor('services-invitation');
  f.click(link, { defaultPrevented: true }); f.click(link, { button: 1 }); f.click(link, { button: 2 });
  f.click(f.anchor(undefined)); f.click(f.anchor('private-secret')); f.click(f.anchor('services-link', 'internal-native', { href: false }));
  f.click(f.anchor('services-link', 'internal-native', { anchor: false }));
  assert.deepEqual(f.events, ['content_view']);
});
test('tag failure, withdrawal and disposal prevent every marked-link submission', async () => {
  const failed = fixture(); failed.choose('allow'); await failed.failed(); failed.click(failed.anchor('services-link'));
  assert.deepEqual(failed.events, []);
  for (const stop of [f => f.choose('decline'), f => f.controller.dispose(), f => { f.storage.set(key, savedValue('decline')); f.storageEvent(); }]) {
    const f = fixture(); f.choose('allow'); await f.loaded(); stop(f); f.click(f.anchor('services-link', 'cross-site'));
    assert.deepEqual(f.events, ['content_view']); assert.equal(f.document.listeners.get('click')?.size ?? 0, 0);
  }
});
test('views require native visibility tracking; ordinary IntersectionObserver support is insufficient', async () => {
  const f = fixture(); f.anchor('services-footer'); f.choose('allow'); await f.loaded();
  assert.equal(f.observers.length, 0); assert.deepEqual(f.events, ['content_view']);
});
test('views start after consent and require an actually visible intersecting link', async () => {
  const f = fixture({ visibleTracking: true }), link = f.anchor('services-invitation');
  assert.equal(f.observers.length, 0); f.choose('allow'); assert.equal(f.observers.length, 0); await f.loaded();
  assert.equal(f.observers.length, 1); assert.equal(f.observers[0].options.trackVisibility, true);
  assert.equal(f.observers[0].options.threshold, 0.5); assert.equal(f.observers[0].options.delay, 100);
  f.visibility(link, { isVisible: false }); f.visibility(link, { isIntersecting: false }); f.visibility(link, { intersectionRatio: 0.49 });
  f.document.visibilityState = 'hidden'; f.visibility(link); assert.deepEqual(f.events, ['content_view']);
  f.document.visibilityState = 'visible'; f.document.emit('visibilitychange'); f.visibility(link);
  assert.deepEqual(f.events, ['content_view', 'cta_view']); assert.equal(f.submissions[1].coordinates.button, 'services-invitation');
});
test('each marker receives at most one view per page, including duplicate links and tab return', async () => {
  const f = fixture({ visibleTracking: true }), first = f.anchor('services-link'), second = f.anchor('services-link');
  f.choose('allow'); await f.loaded(); f.visibility(first); f.visibility(second); f.visibility(first);
  f.browser.emit('pageshow'); f.document.emit('visibilitychange'); f.visibility(first);
  assert.deepEqual(f.events, ['content_view', 'cta_view']); assert.equal(f.observers[0].observed.size, 0);
});
test('withdrawal disconnects visibility observation and ignores already queued observations', async () => {
  const f = fixture({ visibleTracking: true }), link = f.anchor('services-footer');
  f.choose('allow'); await f.loaded(); const observer = f.observers[0]; f.choose('decline');
  assert.equal(observer.observed.size, 0); assert.equal(f.document.listeners.get('visibilitychange').size, 0);
  observer.callback([{ target: link, isIntersecting: true, intersectionRatio: 1, isVisible: true }]);
  assert.deepEqual(f.events, ['content_view']);
});
test('a browser refusing visibility tracking still keeps the consent state and clicks working', async () => {
  const f = fixture({ visibleTracking: true }); f.browser.IntersectionObserver = class { constructor() { throw new Error('not supported'); } };
  f.choose('allow'); await f.loaded(); f.click(f.anchor('services-link'));
  assert.equal(f.status.textContent, 'on'); assert.deepEqual(f.events, ['content_view', 'cta_click']);
});

test('article depth uses visibility, starts at Allow and never replays levels', async () => {
  const f = fixture({ visibleTracking: true, depth: [25, 50, 75, 100] });
  f.depth(25);
  f.choose('allow'); await f.loaded();
  f.depth(25);
  f.depth(50, { time: f.browser.performance.now() - 1 });
  f.depth(50);
  f.depth(75, { isVisible: false });
  f.depth(75, { intersectionRatio: 0.49 });
  f.document.visibilityState = 'hidden';
  f.depth(75);
  f.document.visibilityState = 'visible';
  assert.deepEqual(f.events, ['content_view']);
  f.depth(75); f.depth(75);
  f.depth(100); f.depth(100);
  assert.deepEqual(f.submissions.slice(1).map(({ name, coordinates }) => [name, coordinates.percent]), [
    ['read_depth', 75], ['read_depth', 100],
  ]);
  f.choose('decline');
  f.depth(100);
  assert.equal(f.events.length, 3);
});

test('a newly allowed article skips current and earlier levels but a saved Allow counts from the first view', async () => {
  const fresh = fixture({ visibleTracking: true, depth: [25, 50] });
  fresh.markers[0].top = 400;
  fresh.choose('allow'); await fresh.loaded();
  fresh.depth(25); fresh.depth(50);
  assert.deepEqual(fresh.submissions.slice(1).map(({ coordinates }) => coordinates.percent), [50]);

  const returning = fixture({ saved: 'allow', visibleTracking: true, depth: [25] });
  returning.markers[0].top = 400;
  await returning.loaded();
  returning.depth(25);
  assert.deepEqual(returning.submissions.slice(1).map(({ coordinates }) => coordinates.percent), [25]);
});

test('YouTube activations submit a public video ID once for each native click', async () => {
  const f = fixture();
  const valid = [
    'https://www.youtube.com/watch?v=example_-01&utm_source=sentinel',
    'https://youtu.be/example_-02?t=4',
    'https://m.youtube.com/shorts/example_-03',
    'https://youtube.com/live/example_-04',
  ].map(href => f.anchor(undefined, 'external', { href, writing: true }));
  for (const link of valid) f.click(link);
  f.choose('allow'); await f.loaded();
  f.click(valid[0]);
  f.click(valid[1], { metaKey: true });
  f.auxiliary(valid[2]);
  f.click(valid[3], { detail: 0 });
  for (const href of [
    'https://www.youtube.com/@a-channel', 'https://youtu.be/example_-02/more',
    'https://youtube.com.evil.example/watch?v=example_-01',
    'https://youtube.com/watch?v=example_-01&v=example_-02',
    'https://example.test/watch?v=example_-01', 'https://other@youtube.com/watch?v=example_-01',
  ]) f.click(f.anchor(undefined, 'external', { href, writing: true }));
  f.click(f.anchor(undefined, 'external', { href: 'https://youtu.be/example_-05' }));
  f.click(valid[0], { defaultPrevented: true });
  f.auxiliary(valid[1], { button: 2 });
  f.choose('decline');
  for (const link of valid) f.click(link);
  assert.deepEqual(f.submissions.slice(1).map(({ name, coordinates }) => [name, coordinates.video]), [
    ['video_open', 'example_-01'], ['video_open', 'example_-02'], ['video_open', 'example_-03'],
    ['video_open', 'example_-04'],
  ]);
});

test('native playback counts one start, each played milestone and one natural finish per video', async () => {
  const f = fixture({ videos: ['article:example#component-1', 'article:example#component-2'] });
  f.choose('allow'); await f.loaded();
  const [video, second] = f.players;
  video.emit('playing'); video.emit('playing');
  video.playback([[0, 10], [51, 70]], { seeking: true });
  video.playback([[0, 10], [51, 70]]);
  assert.deepEqual(f.events, ['content_view', 'video_start']);
  video.playback([[0, 26], [51, 70]]);
  video.playback([[0, 51], [61, 70]]);
  video.playback([[0, 51], [61, 88]]);
  video.playback([[0, 100]], { ended: true });
  video.playback([[0, 100]], { ended: true });
  video.emit('playing');
  second.emit('playing');
  assert.deepEqual(f.submissions.slice(1).map(({ name, coordinates }) => [name, coordinates.percent ?? coordinates.video]), [
    ['video_start', 'article:example#component-1'],
    ['video_progress', 25], ['video_progress', 50], ['video_progress', 75],
    ['video_complete', 'article:example#component-1'],
    ['video_start', 'article:example#component-2'],
  ]);
  f.choose('decline');
  second.playback([[0, 100]], { ended: true });
  assert.equal(f.events.length, 7);
});

test('email, documentation, social and assistant actions send bounded details only after Allow', async () => {
  const f = fixture({ docs: 'docs.example.com', socials: 'social-profile=people.example.com' });
  const links = [
    f.anchor(undefined, 'external', { href: 'mailto:owner@example.com?body=private', attributes: { 'data-analytics-link': 'email-footer' } }),
    f.anchor(undefined, 'external', { href: 'mailto:owner@example.com?subject=private' }),
    f.anchor(undefined, 'external', { href: 'https://docs.example.com/reference?private=value' }),
    f.anchor(undefined, 'external', { href: 'https://people.example.com/profile?private=value' }),
    f.anchor(undefined, 'external', { href: 'https://assistant.example.com/?q=private', attributes: { 'data-selection-provider': 'assistant:reader' } }),
  ];
  for (const link of links) f.click(link);
  f.choose('allow'); await f.loaded();
  links.forEach((link, index) => index % 2 ? f.auxiliary(link) : f.click(link));
  f.click(f.anchor(undefined, 'external', { href: 'https://docs.example.com.unrelated.org/reference' }));
  f.click(f.anchor(undefined, 'external', { href: 'https://private.example/internal-route' }));
  f.choose('decline');
  for (const link of links) f.click(link);
  assert.deepEqual(f.submissions.slice(1).map(({ name, coordinates }) => [name, coordinates.button, coordinates.placement, coordinates.destination_host]), [
    ['link_open', 'email-link', 'email-footer', undefined],
    ['link_open', 'email-link', 'email-inline', undefined],
    ['link_open', 'docs-link', undefined, 'docs.example.com'],
    ['link_open', 'social-profile', undefined, 'people.example.com'],
    ['link_open', 'assistant-reader', undefined, undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(f.submissions), /mailto|private|reference|assistant\.example\.com/);
});

test('services email keeps the conversion button and records both placements and the originating page', async () => {
  const published = { site: 'site:writer', content: 'article:origin', url: 'https://writer.example.com/writing/' };
  for (const [enquiryOrigins, override] of [
    [[published], {}], [undefined, {}], [[published], { g_from_site: 'site:invented' }],
    [[published], { g_from_content: 'article:arbitrary-value' }], [[published], { g_from_page: 'https://writer.example.com/private/' }],
    [[published], { g_from_page: published.url + '?private=value' }], [[published], { g_from_button: 'arbitrary-value' }],
  ]) {
    const search = '?' + new URLSearchParams({ g_from_site: published.site, g_from_content: published.content,
      g_from_page: published.url, g_from_button: 'services-invitation', ...override });
    const fromPublication = enquiryOrigins && !Object.keys(override).length;
    const f = fixture({ enquiryOrigins, search, visibleTracking: true });
    const href = 'mailto:owner@example.com?body=private';
    const placements = ['enquiry-email-primary', 'enquiry-email-secondary'];
    const links = placements.map(action => f.anchor('enquiry-email', 'external', { href, action, links: 1 }));
    f.choose('allow'); await f.loaded();
    for (const link of links) { f.visibility(link); f.click(link); }
    assert.deepEqual(f.events, ['content_view', 'cta_view', 'intake_start', 'cta_view', 'intake_start']);
    assert.deepEqual(f.submissions.slice(1).map(({ coordinates }) => coordinates.button), Array(4).fill('enquiry-email'));
    assert.deepEqual(f.submissions.slice(1).map(({ coordinates }) => coordinates.placement), placements.flatMap(placement => [placement, placement]));
    assert.deepEqual(f.submissions.filter(item => item.name === 'intake_start').map(({ coordinates }) => [coordinates.origin_site, coordinates.origin_content_id, coordinates.origin_button]),
      placements.map(placement => fromPublication ? ['site:writer', 'article:origin', 'services-invitation'] : ['site:example', 'article:example', placement]));
    assert.doesNotMatch(JSON.stringify(f.submissions), /mailto|private|writer\.example\.com|arbitrary-value|invented/);
  }
});

test('native playback does not replay stages reached before consent or count a seek to the end', async () => {
  const f = fixture({ videos: ['article:example#component-1'] });
  const [video] = f.players;
  video.emit('playing');
  video.playback([[0, 20]]);
  // Playback reached 25 before Allow, between native timeupdate events.
  video.played.end = () => 49;
  f.choose('allow'); await f.loaded();
  video.emit('playing');
  video.playback([[0, 51]]);
  video.playback([[0, 73]], { ended: true });
  assert.deepEqual(f.events, ['content_view', 'video_progress']);
  assert.equal(f.submissions[1].coordinates.percent, 50);
});

test('the current Allow keeps reading and video in observation order while the provider loads', async () => {
  const f = fixture({ visibleTracking: true, depth: [25, 50, 75], videos: ['article:example#component-1'] });
  const [video] = f.players;
  const youtube = f.anchor(undefined, 'external', { href: 'https://youtu.be/demoVideo01', writing: true });
  f.depth(25);
  f.click(youtube);

  f.choose('allow');
  f.depth(50, { time: f.browser.performance.now() - 1 });
  f.depth(75);
  f.auxiliary(youtube);
  video.emit('playing');
  video.playback([[0, 51]]);
  assert.deepEqual(f.events, []);

  await f.loaded();
  assert.deepEqual(f.submissions.map(({ name, coordinates }) => [name, coordinates.percent]), [
    ['content_view', undefined], ['read_depth', 75], ['video_open', undefined], ['video_start', undefined],
    ['video_progress', 25], ['video_progress', 50],
  ]);
  f.depth(75);
  video.playback([[0, 76]]);
  assert.equal(f.submissions.at(-1).coordinates.percent, 75);
  assert.equal(f.events.length, 7);
});

test('pending reading and video are discarded after withdrawal or tag failure', async () => {
  for (const end of [f => { f.choose('decline'); return f.loaded(); }, f => f.failed()]) {
    const f = fixture({ visibleTracking: true, depth: [25], videos: ['article:example#component-1'] });
    const youtube = f.anchor(undefined, 'external', { href: 'https://youtu.be/demoVideo01', writing: true });
    f.choose('allow');
    f.depth(25);
    f.click(youtube);
    f.players[0].emit('playing');
    await end(f);
    f.click(youtube);
    assert.deepEqual(f.events, []);
  }
});

test('a replacement Allow never inherits pending observations from the earlier grant', async () => {
  const f = fixture({ visibleTracking: true, depth: [25, 50] });
  f.choose('allow');
  f.depth(25);

  const replacement = `allow:${version}:00000000-0000-4000-8000-000000000002`;
  f.storage.set(key, replacement);
  f.cookies.set(cookieName, cookieValue(replacement));
  f.storageEvent();
  f.depth(50);
  await f.loaded();

  assert.deepEqual(f.events, ['content_view', 'read_depth']);
  assert.equal(f.submissions[1].coordinates.percent, 50);
});

test('same-tab video and byline preserve one native continuation after vendor processing', async () => {
  for (const byline of [false, true]) {
    const f = fixture();
    const href = byline ? 'https://writer.example/about/?utm_content=source#about' : 'https://youtu.be/demoVideo01?t=3';
    const link = f.anchor(undefined, byline ? 'cross-site' : 'external', {
      href, action: byline ? 'byline' : undefined, writing: !byline,
      attributes: { rel: 'noreferrer', referrerpolicy: 'no-referrer' },
    });
    f.choose('allow'); await f.loaded();
    assert.equal(f.click(link, { isTrusted: true, detail: 0 }).defaultPrevented, true);
    assert.deepEqual(f.events, ['content_view', byline ? 'cross_site_navigate' : 'video_open']);
    assert.equal(f.callbacks.length, 1);
    assert.equal(f.navigations.length, 0);
    f.callbacks[0](); f.callbacks[0]();
    f.advance(500);
    assert.deepEqual(f.navigations, [{ href, target: '_self', rel: 'noreferrer', referrerpolicy: 'no-referrer' }]);
  }
});

test('without acknowledgment the original destination continues exactly once after 500 ms', async () => {
  const f = fixture();
  const href = 'https://youtu.be/demoVideo01';
  const link = f.anchor(undefined, 'external', { href, writing: true });
  f.choose('allow'); await f.loaded();
  assert.equal(f.click(link, { isTrusted: true }).defaultPrevented, true);
  f.advance(499); assert.equal(f.navigations.length, 0);
  f.advance(1); assert.deepEqual(f.navigations, [{ href, target: '_self' }]);
  f.callbacks[0]();
  assert.deepEqual(f.events, ['content_view', 'video_open']);
  assert.equal(f.navigations.length, 1);
});

test('native alternative activations and cancelled clicks never acquire a navigation hold', async () => {
  const href = 'https://youtu.be/demoVideo01';
  for (const [detail, attributes, baseTarget] of [
    [{ metaKey: true }, {}], [{ ctrlKey: true }, {}], [{ shiftKey: true }, {}], [{ altKey: true }, {}],
    [{ isTrusted: false }, {}], [{ cancelable: false }, {}], [{}, { target: '_blank' }],
    [{}, { download: '' }], [{}, {}, '_blank'], [{ defaultPrevented: true }, {}],
  ]) {
    const f = fixture({ baseTarget });
    const link = f.anchor(undefined, 'external', { href, writing: true, attributes });
    f.choose('allow'); await f.loaded();
    const event = f.click(link, { isTrusted: true, ...detail });
    assert.equal(event.defaultPrevented, detail.defaultPrevented ?? false);
    assert.deepEqual(f.callbacks, []);
    assert.deepEqual(f.navigations, []);
  }

  const f = fixture({ saved: 'decline' });
  const link = f.anchor(undefined, 'external', { href, writing: true });
  assert.equal(f.click(link, { isTrusted: true }).defaultPrevented, false);
  assert.deepEqual(f.events, []);
});

test('loading succeeds only within the same deadline and pagehide cancels stale continuations', async () => {
  const href = 'https://youtu.be/demoVideo01';
  for (const outcome of ['ready', 'timeout', 'withdrawn', 'failed', 'pagehide']) {
    const f = fixture();
    const link = f.anchor(undefined, 'external', { href, writing: true });
    f.choose('allow');
    assert.equal(f.click(link, { isTrusted: true }).defaultPrevented, true);
    assert.deepEqual(f.events, []);
    if (outcome === 'withdrawn') f.choose('decline');
    if (outcome === 'timeout') f.advance(500);
    if (outcome === 'pagehide') f.browser.emit('pagehide');
    if (outcome === 'failed') await f.failed();
    else await f.loaded();
    if (outcome === 'ready') {
      assert.deepEqual(f.events, ['content_view', 'video_open']);
      assert.equal(f.navigations.length, 0);
      f.callbacks[0]();
    } else {
      assert.ok(!f.events.includes('video_open'));
    }
    f.advance(500);
    assert.equal(f.navigations.length, outcome === 'pagehide' ? 0 : 1, outcome);
  }
});
