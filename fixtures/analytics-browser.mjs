import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';

const [outputDirectory, clipPath] = process.argv.slice(2);
assert.ok(outputDirectory && clipPath, 'Pass the enabled output from analytics.py --keep and a neutral MP4.');
const specimen = resolve(outputDirectory);
const movie = await readFile(clipPath);
const origin = 'https://example.test';
const types = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html' };
const provider = `
  const layer = window.gazetteAnalyticsData;
  const push = layer.push.bind(layer);
  layer.push = (...commands) => {
    for (const [type, name, fields] of commands) {
      if (type === 'event') {
        const { event_callback: processed, event_timeout, ...payload } = fields;
        const query = new URLSearchParams({ name, ...payload });
        fetch('https://www.google-analytics.com/g/collect?' + query, { mode: 'no-cors', keepalive: true })
          .then(() => processed?.(), () => {});
      }
    }
    return push(...commands);
  };
`;

for (const [engine, type] of Object.entries({ chromium, webkit })) {
  const browser = await type.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 850 } });
    const collected = [], wire = new EventEmitter();
    let tagRequests = 0, tagGate, writerReferrer;
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === 'https://www.googletagmanager.com') {
        tagRequests++;
        await tagGate;
        return route.fulfill({ contentType: 'text/javascript', body: provider });
      }
      if (url.origin === 'https://www.google-analytics.com') {
        const event = Object.fromEntries(url.searchParams);
        collected.push(event);
        wire.emit('collect', event);
        return route.fulfill({ status: 204 });
      }
      if (['www.youtube.com', 'youtu.be', 'writer.example'].includes(url.hostname)) {
        if (url.hostname === 'writer.example') writerReferrer = route.request().headers().referer;
        return route.fulfill({ contentType: 'text/html', body: '<title>Link destination</title>' });
      }
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/media/specimen.mp4') {
        const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
        const start = range ? Number(range[1]) : 0;
        const end = range && range[2] ? Math.min(Number(range[2]), movie.length - 1) : movie.length - 1;
        return route.fulfill({
          status: range ? 206 : 200, contentType: 'video/mp4', body: movie.subarray(start, end + 1),
          headers: { 'accept-ranges': 'bytes', ...(range && { 'content-range': `bytes ${start}-${end}/${movie.length}` }) },
        });
      }
      const path = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname;
      try {
        return route.fulfill({ contentType: types[extname(path)], body: await readFile(join(specimen, path)) });
      } catch { return route.fulfill({ status: 404 }); }
    });

    const page = await context.newPage();
    const received = async (name, action, field = {}) => {
      let listener, deadline;
      const receipt = new Promise((resolve, reject) => {
        listener = event => {
          if (event.name === name && Object.entries(field).every(([key, value]) => event[key] === value)) resolve();
        };
        wire.on('collect', listener);
        deadline = setTimeout(() => reject(new Error(`${engine} did not collect ${name} ${JSON.stringify(field)}`)), 30_000);
      });
      try { await Promise.all([receipt, action()]); }
      finally { clearTimeout(deadline); wire.off('collect', listener); }
    };
    const center = percent => page.locator(`[data-reading-depth="${percent}"]`).evaluate(
      mark => mark.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    const banner = page.locator('[data-analytics-banner]');
    const depthEvents = () => collected.filter(event => event.name === 'read_depth').map(event => event.percent);
    const allow = () => banner.locator('[data-analytics-choice="allow"]').click();
    await page.goto(origin);
    await banner.waitFor();
    await center(25);
    assert.equal(tagRequests, 0, engine);
    assert.deepEqual(collected, []);
    let releaseTag;
    tagGate = new Promise(resolve => { releaseTag = resolve; });
    await allow();
    await banner.waitFor({ state: 'hidden' });
    await center(50);
    // Native visibility entries can be delayed by IntersectionObserver.
    await page.waitForTimeout(250);
    assert.deepEqual(collected, []);
    await received('read_depth', async () => releaseTag(), { percent: '50' });
    assert.deepEqual(collected.map(event => event.name), ['content_view', 'read_depth']);
    await page.locator('[data-shell] [data-command-trigger="settings"]').first().click();
    await page.locator('dialog[open]').waitFor();
    await center(75);
    await page.waitForTimeout(200);
    assert.deepEqual(depthEvents(), ['50'], 'a mark concealed by Settings must not count');
    await received('read_depth', () => page.keyboard.press('Escape'), { percent: '75' });
    await received('read_depth', () => center(100), { percent: '100' });
    await center(25);
    await center(50);
    assert.deepEqual(depthEvents(), ['50', '75', '100']);

    const articleVideo = page.getByRole('link', { name: 'A video in this article' });
    await articleVideo.focus();
    await received('video_open', () => page.keyboard.press('Enter'), { video: 'demoVideo01' });
    await page.waitForURL('https://www.youtube.com/**');
    await received('content_view', () => page.goto(origin + '/screening/'));
    assert.equal(await page.locator('[data-reading-depth]').count(), 0, engine);
    const landingLink = page.getByRole('link', { name: 'A video on the landing' });
    await landingLink.evaluate(link => { link.target = '_blank'; });
    const opened = context.waitForEvent('page');
    await received('video_open', () => landingLink.click(), { video: 'demoVideo02' });
    await (await opened).close();
    const middle = context.waitForEvent('page');
    await received('video_open', () => landingLink.click({ button: 'middle' }), { video: 'demoVideo02' });
    await (await middle).close();

    const player = page.locator('video[data-analytics-video]');
    const play = () => player.evaluate(async video => {
      video.muted = true;
      await video.play();
    });
    await received('video_complete', play);
    await player.evaluate(video => { video.currentTime = 0; });
    await play();
    await page.waitForFunction(() => document.querySelector('video').ended);

    await received('content_view', () => page.goto(origin));
    for (const percent of [25, 50, 75, 100]) await received('read_depth', () => center(percent), { percent: String(percent) });
    await center(25);
    const events = collected.filter(event => /^(read_depth|video_)/.test(event.name))
      .map(event => [event.name, event.content, event.percent ?? '', event.video ?? '']);
    assert.deepEqual(events, [
      ['read_depth', 'page:home', '50', ''],
      ['read_depth', 'page:home', '75', ''],
      ['read_depth', 'page:home', '100', ''],
      ['video_open', 'page:home', '', 'demoVideo01'],
      ['video_open', 'page:screening', '', 'demoVideo02'],
      ['video_open', 'page:screening', '', 'demoVideo02'],
      ['video_start', 'page:screening', '', 'page:screening#component-1'],
      ['video_progress', 'page:screening', '25', 'page:screening#component-1'],
      ['video_progress', 'page:screening', '50', 'page:screening#component-1'],
      ['video_progress', 'page:screening', '75', 'page:screening#component-1'],
      ['video_complete', 'page:screening', '', 'page:screening#component-1'],
      ...['25', '50', '75', '100'].map(percent => ['read_depth', 'page:home', percent, '']),
    ], engine);

    await page.evaluate(() => {
      const byline = document.createElement('a');
      byline.href = 'https://writer.example/about/?utm_content=source#about';
      byline.rel = 'noreferrer';
      byline.textContent = 'About the writer';
      byline.dataset.analyticsAction = 'byline';
      byline.dataset.gazetteDestinationKind = 'cross-site';
      document.querySelector('.publication-body').prepend(byline);
    });
    await received('cross_site_navigate', () => page.getByRole('link', { name: 'About the writer' }).click(), { button: 'byline' });
    await page.waitForURL('https://writer.example/about/?utm_content=source#about');
    assert.equal(writerReferrer, undefined);
    assert.equal(collected.filter(event => event.name === 'cross_site_navigate').length, 1);
    await received('content_view', () => page.goto(origin));

    const prior = [tagRequests, collected.length];
    await page.locator('[data-shell] [data-command-trigger="settings"]').first().click();
    await page.locator('input[name="analytics-consent"][value="decline"]').check();
    await page.keyboard.press('Escape');
    await page.getByRole('link', { name: 'A video in this article' }).click();
    await page.goto(origin);
    await center(100);
    assert.deepEqual([tagRequests, collected.length], prior, engine);

    await page.evaluate(() => localStorage.clear());
    await context.clearCookies();
    await page.goto(origin);
    await banner.locator('[data-analytics-choice="decline"]').click();
    await center(75);
    await page.getByRole('link', { name: 'A video in this article' }).click();
    await page.waitForURL('https://www.youtube.com/**');
    await page.goto(origin + '/screening/');
    await play();
    await page.waitForFunction(() => document.querySelector('video').ended);
    assert.deepEqual([tagRequests, collected.length], prior, engine);
    console.log(`PASS ${engine}: ${events.length} reading/video requests, one same-tab byline and zero before Allow, after fresh Off or after withdrawal.`);
  } finally {
    await browser.close();
  }
}
