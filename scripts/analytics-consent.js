import { createAnalytics } from '@base/analytics';

function arrivalCampaign(search, declared) {
  if (typeof declared !== 'string' || !declared || !search) return undefined;
  const query = new URLSearchParams(search);
  const campaign = {};
  for (const [key, parameter] of [
    ['source', 'utm_source'], ['medium', 'utm_medium'],
    ['name', 'utm_campaign'], ['content', 'utm_content'],
  ]) {
    const values = query.getAll(parameter);
    if (values.length !== 1 || !values[0]) return undefined;
    campaign[key] = values[0];
  }
  return declared.split(/,\s*/).includes(Object.values(campaign).join('/'))
    ? campaign : undefined;
}

const viewportIntersection = entry => entry.isIntersecting && entry.intersectionRatio >= 0.5;
const canTrackVisibility = browser => browser.IntersectionObserverEntry?.prototype
  && 'isVisible' in browser.IntersectionObserverEntry.prototype;
const visibleOptions = { trackVisibility: true, delay: 100, threshold: 0.5 };

function youtubeVideo(anchor) {
  if (!anchor?.closest('.publication-body, .reading-notes__body')) return null;
  try {
    const url = new URL(anchor.getAttribute('href'));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    let video;
    if (url.hostname === 'youtu.be') {
      video = url.pathname.match(/^\/([\w-]+)\/?$/)?.[1];
    } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)) {
      const watch = url.searchParams.getAll('v');
      video = url.pathname === '/watch' && watch.length === 1 ? watch[0]
        : url.pathname.match(/^\/(?:live|shorts|embed)\/([\w-]+)\/?$/)?.[1];
    }
    return /^[\w-]{11}$/.test(video ?? '') ? video : null;
  } catch { return null; }
}

function sameTabDestination(event, anchor, document) {
  if (event.type !== 'click' || !event.isTrusted || !event.cancelable || event.button !== 0
      || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || anchor.hasAttribute('download')) return null;
  const target = anchor.getAttribute('target') ?? document.querySelector('base[target]')?.getAttribute('target') ?? '';
  if (target && target.toLowerCase() !== '_self') return null;
  try {
    const destination = new URL(anchor.href);
    return ['http:', 'https:'].includes(destination.protocol) ? destination.href : null;
  } catch { return null; }
}

function pauseNavigation(anchor, href, document, browser) {
  let pending = true, deadline;
  const finish = follow => {
    if (!pending) return;
    pending = false;
    browser.clearTimeout(deadline);
    browser.removeEventListener('pagehide', cancel);
    if (!follow) return;
    // The original activation already ran its handlers. Follow a fresh native link
    // so the resolved URL and referrer policy still apply.
    const continuation = document.createElement('a');
    continuation.href = href;
    continuation.target = '_self';
    if (anchor.hasAttribute('rel')) continuation.setAttribute('rel', anchor.getAttribute('rel'));
    if (anchor.hasAttribute('referrerpolicy')) continuation.setAttribute('referrerpolicy', anchor.getAttribute('referrerpolicy'));
    continuation.click();
  };
  const follow = () => finish(true);
  const cancel = () => finish(false);
  browser.addEventListener('pagehide', cancel);
  deadline = browser.setTimeout(follow, 500);
  return { follow, cancel, get pending() { return pending; } };
}

// WebKit reports geometry only. Require the article to be exposed at the marker.
function exposedReadingMark(entry, document) {
  const { left, top, width, height } = entry.intersectionRect;
  const body = entry.target.closest('.publication-body');
  const hit = document.elementFromPoint(left + width / 2, top + height / 2);
  if (!body?.contains(hit)) return false;
  for (let node = hit; node; node = node.parentElement) {
    const style = document.defaultView.getComputedStyle(node);
    if (style.visibility !== 'visible' || style.opacity !== '1' || style.filter !== 'none') return false;
  }
  return true;
}

function watchReadingDepth(document, browser, submit) {
  const marks = new Map([...document.querySelectorAll('main[data-family="article"] .publication-depth > [data-reading-depth]')]
    .map(mark => [mark, Number(mark.getAttribute('data-reading-depth'))]));
  if (!marks.size || typeof browser.IntersectionObserver !== 'function') return null;
  let measuringSince = Infinity, beforeChoice = true;
  const trackVisibility = canTrackVisibility(browser);
  const onEntries = entries => {
    if (document.visibilityState !== 'visible') return;
    for (const entry of entries) {
      const percent = marks.get(entry.target);
      if (!percent || !viewportIntersection(entry)
          || !(trackVisibility ? entry.isVisible === true : exposedReadingMark(entry, document))) continue;
      if (!beforeChoice && entry.time < measuringSince) continue;
      // Pre-consent intersections are forgotten here, with no storage or send.
      marks.delete(entry.target);
      observer.unobserve(entry.target);
      if (entry.time >= measuringSince) submit('read_depth', { percent });
    }
  };
  let observer;
  try { observer = new browser.IntersectionObserver(onEntries, trackVisibility ? visibleOptions : { threshold: 0.5 }); }
  catch { return null; }
  const refresh = () => {
    observer.disconnect();
    if (document.visibilityState === 'visible') for (const mark of marks.keys()) observer.observe(mark);
  };
  refresh();
  document.addEventListener('visibilitychange', refresh);
  // Geometry-only observers need a fresh intersection when a dialog uncovers a stationary mark.
  const dialogClosed = event => { if (event.target?.localName === 'dialog') refresh(); };
  if (!trackVisibility) document.addEventListener('close', dialogClosed, true);
  return {
    restore() { beforeChoice = false; },
    start() {
      measuringSince = browser.performance.now();
      refresh();
    },
    skipPast() {
      // An initial notification can arrive after the reader chooses Allow.
      // Exclude levels that were already within or above the viewport.
      for (const mark of marks.keys()) {
        if (mark.getBoundingClientRect().top >= document.documentElement.clientHeight) continue;
        marks.delete(mark);
        observer.unobserve(mark);
      }
    },
    dispose() {
      observer.disconnect();
      document.removeEventListener('visibilitychange', refresh);
      if (!trackVisibility) document.removeEventListener('close', dialogClosed, true);
    }
  };
}

function watchProjectMedia(video, submit) {
  const identifier = video.getAttribute('data-analytics-video');
  const reported = new Set();
  const report = (event, percent) => {
    const stage = percent ?? event;
    if (reported.has(stage)) return;
    reported.add(stage);
    submit(event, { video: identifier, ...(percent === undefined ? {} : { percent }) });
  };
  const playing = () => report('video_start');
  const progress = () => {
    if (!Number.isFinite(video.duration) || video.duration <= 0 || video.seeking) return;
    const { played } = video;
    for (const percent of [25, 50, 75]) {
      const mark = video.duration * percent / 100;
      for (let index = 0; index < played.length; index++) {
        if (played.start(index) <= mark && played.end(index) >= mark) {
          report('video_progress', percent);
          break;
        }
      }
    }
  };
  const ended = () => {
    progress();
    if (video.ended && video.played.length && video.played.end(video.played.length - 1) >= video.duration) {
      report('video_complete');
    }
  };
  const listeners = [['playing', playing], ['timeupdate', progress], ['ended', ended]];
  for (const [type, listener] of listeners) video.addEventListener(type, listener);
  return {
    skipPast() {
      if (video.played.length) playing();
      if (video.ended) ended();
      else progress();
    },
    dispose() {
      for (const [type, listener] of listeners) video.removeEventListener(type, listener);
    },
  };
}

// The compiler supplies public coordinates; the SDK owns transport and its event vocabulary.
export function mountAnalyticsConsent(tenant) {
  const field = tenant.querySelector('[data-analytics-consent]');
  if (!field) return null;
  const document = tenant.ownerDocument;
  if (document.querySelector('[data-reading-cache-status]:not([hidden])')) return null;
  const browser = document.defaultView;
  const status = field.querySelector('[data-analytics-status]');
  const warning = field.querySelector('[data-analytics-storage]');
  const reload = field.querySelector('[data-analytics-reload]');
  const choices = [...field.querySelectorAll('input[type="radio"]')];
  if (!status || !warning || !reload || choices.length !== 2) return null;
  const banner = tenant.querySelector('[data-analytics-banner]');
  const bannerChoices = banner?.querySelectorAll('[data-analytics-choice]') ?? [];
  const bannerWarning = banner?.querySelector('[data-analytics-storage]');
  let analytics, coordinates, measurementId, storageKey, consentVersion;
  try {
    const data = JSON.parse(field.querySelector('[data-analytics-binding]').textContent);
    consentVersion = data.consentVersion;
    if (data.binding.contract !== 'publication-analytics-v1' || typeof consentVersion !== 'string'
        || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(consentVersion)) return null;
    coordinates = data.coordinates;
    const config = { measurementId: data.binding.measurement_id, publicPageUrl: data.publicPageUrl };
    const campaign = arrivalCampaign(browser.location.search, data.campaigns);
    if (campaign) config.campaign = campaign;
    analytics = createAnalytics(config, browser);
    // Validate before activating the controls. Withheld events are neither sent nor queued.
    analytics.event('content_view', coordinates);
    measurementId = data.binding.measurement_id;
    storageKey = `gazette:analytics:${encodeURIComponent(coordinates.site)}:${measurementId}`;
  } catch { return null; }

  let choice = 'decline', pendingDecline, grantRecord, viewed = false, disposed = false, channel, noticeTimer;
  const enquiryActions = new Map([
    ['services-footer', 'cta_click'], ['services-invitation', 'cta_click'], ['services-link', 'cta_click'],
    ['enquiry-email', 'intake_start'],
  ]);
  const publicationActions = new Map([
    ['newsletter-about', 'subscribe_start'], ['newsletter-menu', 'subscribe_start'],
    ['newsletter-footer', 'subscribe_start'], ['newsletter-blog', 'subscribe_start'],
    ['newsletter-collection', 'subscribe_start'], ['resume', 'intake_start'],
    ['byline', 'cross_site_navigate'],
  ]);
  const links = 'a[data-enquiry-button], a[data-analytics-action], [data-analytics-action] a[href]';
  const seen = new Set();
  let observer = null, loadingContent = false, navigation;
  const pendingContent = [];
  const sameTabClicks = new WeakMap();
  const canMeasure = () => {
    if (disposed || choice !== 'allow' || analytics.status().consent !== 'granted') return false;
    if (permitsMeasurement()) return true;
    select('decline');
    stop();
    return false;
  };
  const active = () => analytics.status().tag === 'loaded' && canMeasure();
  const marker = anchor => {
    if (!anchor?.hasAttribute('href')) return null;
    const owner = anchor.closest('[data-analytics-action]');
    const action = owner?.getAttribute('data-analytics-action');
    if (action === 'byline' && (owner !== anchor || anchor.getAttribute('data-gazette-destination-kind') !== 'cross-site')) return null;
    if (publicationActions.has(action) &&
        (owner === anchor || owner.querySelectorAll('a[href]').length === 1)) return action;
    const button = anchor.getAttribute('data-enquiry-button');
    return enquiryActions.has(button) ? button : null;
  };
  const submit = (name, details, departure) => {
    if (departure && !departure.pending) return;
    if (!active()) return departure?.follow();
    try {
      const fields = { ...coordinates, ...details };
      if (!departure) { analytics.event(name, fields); return; }
      const result = analytics.event(name, fields, { onProcessed: departure.follow });
      if (result?.submitted === false) departure.follow();
    } catch { departure?.follow(); }
  };
  const recordContent = (name, details, departure) => {
    if (!loadingContent) return submit(name, details, departure);
    // This document holds only consented public coordinates until its tag is ready.
    if (canMeasure() && pendingContent.length < 1000) pendingContent.push([name, details, departure]);
    else departure?.follow();
  };
  const clearPendingContent = () => {
    loadingContent = false;
    pendingContent.length = 0;
    navigation?.follow();
  };
  const deferSameTab = (event, anchor, name, details) => {
    if (!sameTabDestination(event, anchor, document)) return false;
    sameTabClicks.set(event, { anchor, name, details });
    return true;
  };
  const followClick = event => {
    const candidate = sameTabClicks.get(event);
    if (!candidate || event.defaultPrevented || !canMeasure()) return;
    const { anchor, name, details } = candidate;
    // At the window, the document handlers and the shell's return-focus handler
    // have already had their opportunity to act on the original activation.
    const href = sameTabDestination(event, anchor, document);
    if (!href) return;
    event.preventDefault();
    navigation?.cancel();
    navigation = pauseNavigation(anchor, href, document, browser);
    recordContent(name, details, navigation);
  };
  const click = event => {
    const auxiliary = event.type === 'auxclick';
    if (event.defaultPrevented
        || (auxiliary ? event.button !== 1 : event.button !== undefined && event.button !== 0)) return;
    const target = event.target?.closest ? event.target : event.target?.parentElement;
    const anchor = target?.closest('a');
    const button = marker(anchor);
    if (!button) {
      const video = youtubeVideo(anchor);
      if (video && !deferSameTab(event, anchor, 'video_open', { video })) recordContent('video_open', { video });
      return;
    }
    const name = publicationActions.get(button) ?? enquiryActions.get(button);
    if (auxiliary && name !== 'subscribe_start') return;
    if (button === 'byline' && deferSameTab(event, anchor, name, { button })) return;
    submit(name, { button });
    if (name === 'cta_click' && anchor.getAttribute('data-gazette-destination-kind') === 'cross-site') {
      submit('cross_site_navigate', { button });
    }
  };
  const observeViews = () => {
    observer?.disconnect();
    if (!active() || document.visibilityState !== 'visible'
        || typeof browser.IntersectionObserver !== 'function'
        || !canTrackVisibility(browser)) return;
    try { observer ??= new browser.IntersectionObserver(entries => {
      if (!active() || document.visibilityState !== 'visible') return;
      for (const entry of entries) {
        const button = marker(entry.target);
        if (!button || button === 'byline' || seen.has(button) || !viewportIntersection(entry) || entry.isVisible !== true) continue;
        submit('cta_view', { button });
        seen.add(button);
        observer?.unobserve(entry.target);
      }
    }, visibleOptions); }
    catch { observer = null; return; }
    for (const anchor of document.querySelectorAll(links)) {
      const button = marker(anchor);
      if (button && button !== 'byline' && !seen.has(button)) observer.observe(anchor);
    }
  };
  const stopObserving = () => {
    observer?.disconnect();
    observer = null;
    document.removeEventListener('click', click);
    document.removeEventListener('auxclick', click);
    browser.removeEventListener('click', followClick);
    document.removeEventListener('visibilitychange', observeViews);
  };
  const say = key => { status.textContent = field.getAttribute(`data-status-${key}`) || ''; };
  const setWarning = visible => {
    warning.hidden = !visible;
    if (bannerWarning) bannerWarning.hidden = !visible;
  };
  const hideBanner = () => {
    if (noticeTimer !== undefined) {
      browser.clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
    if (!banner || banner.hidden) return;
    const focused = banner.contains(document.activeElement);
    banner.hidden = true;
    if (focused) {
      const settings = document.querySelector('[data-command-trigger="settings"]');
      const menu = document.querySelector('.frame__menu');
      [settings, menu].find(control => control?.getClientRects().length)?.focus({ preventScroll: true });
    }
  };
  const dismissedNotice = `${storageKey}:notice:${consentVersion}`;
  const tabDecline = () => {
    try { return browser.sessionStorage.getItem(dismissedNotice); }
    catch { return null; }
  };
  const setTabDecline = previous => {
    try {
      if (previous !== undefined) browser.sessionStorage.setItem(dismissedNotice, previous ?? 'declined');
      else browser.sessionStorage.removeItem(dismissedNotice);
    } catch { /* The current page can still respect the choice. */ }
  };
  const select = value => {
    choice = value;
    choices.forEach(input => { input.checked = input.value === value; });
  };
  const declineRecord = `decline:${consentVersion}`;
  const grantPrefix = `allow:${consentVersion}:`;
  const isGrant = value => typeof value === 'string' && value.startsWith(grantPrefix)
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.slice(grantPrefix.length));
  const cookieName = `gazette_analytics_choice_${encodeURIComponent(coordinates.site.slice(5))}`;
  const cookieScope = `${measurementId}:`;
  const readLocal = () => {
    try { return browser.localStorage.getItem(storageKey); }
    catch { return undefined; }
  };
  const readCookie = () => {
    try {
      const prefix = cookieName + '=';
      const entries = document.cookie.split(';').map(entry => entry.trim()).filter(entry => entry.startsWith(prefix));
      if (entries.length !== 1) return null;
      const value = entries[0].slice(prefix.length);
      return value.startsWith(cookieScope) ? value.slice(cookieScope.length) : `foreign:${value}`;
    } catch { return undefined; }
  };
  const stored = () => {
    const local = readLocal(), cookie = readCookie();
    const off = local === declineRecord || cookie === declineRecord;
    const value = off ? declineRecord : local === cookie && isGrant(local) ? local : null;
    return { local, cookie, value };
  };
  const blockedInTab = record => {
    const refusal = pendingDecline ?? tabDecline();
    return pendingDecline === null || refusal === 'declined' || refusal === record;
  };
  const permitsMeasurement = () => !blockedInTab(grantRecord) && stored().value === grantRecord;
  // Off in either store defeats an earlier Allow. A new Allow needs both writes.
  const save = (record, previous) => {
    try {
      const secure = browser.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${cookieName}=${cookieScope}${record}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    } catch { /* Local storage can still hold a withdrawal. */ }
    try { browser.localStorage.setItem(storageKey, record); }
    catch {
      if (record === declineRecord && isGrant(previous)) {
        try {
          if (readLocal() === previous) browser.localStorage.removeItem(storageKey);
        } catch { /* A blocked tab can still stop and notify its peers. */ }
      }
    }
    const saved = stored().value === record;
    setWarning(!saved);
    return saved;
  };
  const stop = () => {
    clearPendingContent();
    stopObserving();
    if (analytics.status().consent === 'granted') {
      analytics.withdraw();
      stopContentObservation();
    }
    reload.hidden = true;
    say('off');
  };
  const retryDecline = () => {
    if (pendingDecline === undefined) return;
    const { local, cookie, value } = stored();
    if (value !== declineRecord) {
      const otherChoice = [local, cookie].some(record => record && record !== pendingDecline);
      // Without the old grant, a retry cannot tell it from a newer answer in another tab.
      if (otherChoice && pendingDecline === null) return;
      if (!otherChoice && !save(declineRecord, pendingDecline)) return;
    }
    pendingDecline = undefined;
    setTabDecline();
    setWarning(false);
  };
  const start = async () => {
    say('loading');
    loadingContent = true;
    document.addEventListener('click', click);
    document.addEventListener('auxclick', click);
    browser.addEventListener('click', followClick);
    readingDepth?.start();
    try {
      const result = await analytics.grant(permitsMeasurement);
      if (disposed || choice !== 'allow') return;
      if (!permitsMeasurement() || result.consent !== 'granted') { select('decline'); stop(); return; }
      if (result.tag !== 'loaded') { clearPendingContent(); stopObserving(); say('failed'); return; }
      if (!viewed) {
        analytics.event('content_view', coordinates);
        viewed = true;
      }
      loadingContent = false;
      for (const [name, details, departure] of pendingContent.splice(0)) submit(name, details, departure);
      document.addEventListener('visibilitychange', observeViews);
      observeViews();
      say('on');
    } catch {
      clearPendingContent();
      stopObserving();
      if (!disposed && choice === 'allow') { reload.hidden = false; say('failed'); }
    }
  };
  const applyGrant = (record, restoring = false) => {
    if (record !== grantRecord) {
      pendingContent.length = 0;
      if (loadingContent) navigation?.follow();
    }
    grantRecord = record;
    select('allow');
    hideBanner();
    const { consent } = analytics.status();
    if (consent === 'withdrawn') {
      reload.hidden = false;
      say('reload');
    } else if (consent === 'withheld') {
      if (restoring) readingDepth?.restore();
      else {
        readingDepth?.skipPast();
        projectMedia.forEach(video => video.skipPast());
      }
      void start();
    }
  };
  const sync = (restoring = false) => {
    const { local, cookie, value } = stored();
    const answered = Boolean(value || isGrant(local) || isGrant(cookie) || tabDecline());
    if (answered) hideBanner();
    if (isGrant(value) && !blockedInTab(value)) {
      applyGrant(value, restoring);
      return false;
    }
    select('decline');
    stop();
    return !answered;
  };
  const announce = previous => {
    try { channel?.postMessage(previous ?? null); }
    catch { /* The reader's choice still applies in this document. */ }
  };
  const decline = () => {
    const { local, cookie } = stored();
    const previous = [local, cookie, grantRecord].find(isGrant);
    select('decline');
    stop();
    hideBanner();
    const saved = save(declineRecord, previous);
    pendingDecline = saved ? undefined : previous ?? null;
    setTabDecline(pendingDecline);
    announce(previous);
  };
  const choose = value => {
    if (disposed) return;
    if (value === 'decline') { decline(); return; }
    if (value !== 'allow') return;
    const record = grantPrefix + browser.crypto.randomUUID();
    if (!save(record)) { select('decline'); stop(); return; }
    pendingDecline = undefined;
    setTabDecline();
    applyGrant(record);
    announce(null);
    if (analytics.status().consent === 'withdrawn') browser.location.reload();
  };
  const change = event => {
    if (event.target.checked) choose(event.target.value);
  };
  const chooseDecline = () => {
    if (choice === 'decline' && stored().value !== declineRecord) choose('decline');
  };
  const chooseInBanner = event => choose(event.currentTarget.getAttribute('data-analytics-choice'));
  const reconcile = event => {
    if (disposed) return;
    if (event.type === 'storage') {
      if (event.key !== null && event.key !== storageKey) return;
      try { if (event.storageArea && event.storageArea !== browser.localStorage) return; }
      catch { /* An inaccessible store cannot confirm a grant. */ }
    }
    retryDecline();
    sync();
  };
  const sharedChoice = event => {
    if (disposed) return;
    const previous = event.data;
    const { local, cookie } = stored();
    const refusal = pendingDecline ?? tabDecline();
    // Only the same grant can be withdrawn by a delayed notice from another tab.
    const visibleGrant = local === previous || cookie === previous;
    const storesUnreadable = local === undefined && cookie === undefined;
    const remembersGrant = (!refusal || refusal === previous) && (grantRecord === previous || storesUnreadable);
    if (isGrant(previous) && pendingDecline !== null && refusal !== 'declined'
        && (visibleGrant || remembersGrant)
        && [local, cookie].every(record => !record || record === previous || record === declineRecord)) {
      pendingDecline = previous;
      setTabDecline(previous);
    }
    reconcile(event);
  };
  const refresh = () => {
    if (!disposed && !reload.hidden) browser.location.reload();
  };
  choices.forEach(input => input.addEventListener('change', change));
  const declineInput = choices.find(input => input.value === 'decline');
  declineInput?.addEventListener('click', chooseDecline);
  bannerChoices.forEach(button => button.addEventListener('click', chooseInBanner));
  reload.addEventListener('click', refresh);
  browser.addEventListener('storage', reconcile);
  browser.addEventListener('pageshow', reconcile);
  browser.addEventListener('focus', reconcile);
  browser.addEventListener('pagehide', retryDecline);
  try {
    if (typeof browser.BroadcastChannel === 'function') {
      channel = new browser.BroadcastChannel(`${storageKey}:${consentVersion}`);
      channel.addEventListener('message', sharedChoice);
    }
  } catch { /* Storage events still carry changes the browser persists. */ }
  field.hidden = false;
  select('decline');
  say('off');
  if (banner) {
    // Move the notice outside the dialog so the reader can use the page alongside it.
    document.body.insertBefore(banner.parentElement, document.querySelector('body > footer'));
  }
  const readingDepth = watchReadingDepth(document, browser, recordContent);
  const projectMedia = [...document.querySelectorAll('video[data-analytics-video]')]
    .map(video => watchProjectMedia(video, recordContent));
  const stopContentObservation = () => {
    readingDepth?.dispose();
    projectMedia.forEach(video => video.dispose());
  };
  if (sync(true) && banner) {
    const ready = browser.performance?.getEntriesByType('navigation')[0]?.domInteractive;
    const elapsed = ready > 0 ? browser.performance.now() - ready : 0;
    noticeTimer = browser.setTimeout(() => {
      noticeTimer = undefined;
      if (!disposed && sync()) banner.hidden = false;
    }, Math.max(0, 3000 - elapsed));
  }
  return {
    status: () => analytics.status(),
    dispose() {
      disposed = true;
      stop();
      stopContentObservation();
      choices.forEach(input => input.removeEventListener('change', change));
      declineInput?.removeEventListener('click', chooseDecline);
      bannerChoices.forEach(button => button.removeEventListener('click', chooseInBanner));
      reload.removeEventListener('click', refresh);
      browser.removeEventListener('storage', reconcile);
      browser.removeEventListener('pageshow', reconcile);
      browser.removeEventListener('focus', reconcile);
      browser.removeEventListener('pagehide', retryDecline);
      channel?.close();
      field.hidden = true;
      hideBanner();
    }
  };
}

// Wait for deferred modules: a saved choice needs working withdrawal controls.
if (typeof document !== 'undefined') {
  const mount = () => {
    const shell = document.querySelector('[data-shell]');
    const dialog = shell?.querySelector('dialog');
    const trigger = shell?.querySelector('[data-command-trigger="settings"]');
    const tenant = shell?.querySelector('[data-tenant="settings"]');
    if (tenant && dialog && typeof dialog.showModal === 'function' && trigger && !trigger.hidden) {
      mountAnalyticsConsent(tenant);
      return true;
    }
    return false;
  };
  if (!mount()) document.addEventListener('publication-shell-ready', mount, { once: true });
}
