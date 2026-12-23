import test from 'node:test';
import assert from 'node:assert/strict';
import {mountCinematicFilm} from '../scripts/cinematic-film.js';
import { environment, choreographyTokens } from './lib/film-environment.mjs';

test('ordinary scrolling follows the playhead and a direct seek requests its exact frame', async () => {
  const env = environment({ defer: true, frameCount: 31 });
  const url = index => `https://example.test/landscape/${index}`;
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(url(0));
    await env.drain();
    assert.deepEqual(env.requests, [url(0), url(1)]);

    for (const [position, now] of [[1200, 10], [1500, 11], [1060, 12]]) {
      scrollY = position;
      window.dispatchEvent(new Event('scroll'));
      env.tick(now);
      await env.drain();
    }
    assert.deepEqual(env.requests, [url(0), url(1)], 'moving scroll positions must not compete with the current decode');

    location.hash = '#beat-2';
    window.dispatchEvent(new Event('hashchange'));
    env.tick(20);
    await env.drain();
    assert.ok(env.requests.includes(url(30)));
    env.resolve(url(30));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(30));
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('a slow request can advance scrolling once and an explicit seek supersedes it', async () => {
  const env = environment({ defer: true, frameCount: 31 });
  const url = index => `https://example.test/landscape/${index}`;
  const signals = new Map();
  const request = fetch;
  let dispose;
  try {
    globalThis.fetch = (address, options) => {
      signals.set(address, options.signal);
      return request(address, options);
    };
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(url(0));
    await env.drain();

    scrollY = 1300;
    window.dispatchEvent(new Event('scroll'));
    env.tick(20);
    env.tick(70);
    await env.drain();
    assert.equal(signals.get(url(1)).aborted, false);
    assert.ok(signals.has(url(3)), 'the current request gets the other slot');
    assert.equal([...signals.values()].filter(signal => !signal.aborted).length, 3, 'includes completed frame zero');
    env.resolve(url(1));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(1));
    assert.equal(env.paintOperations.at(-1).alpha, 1, 'a late bridge frame may leave the next window immediately');

    location.hash = '#beat-2';
    window.dispatchEvent(new Event('hashchange'));
    env.tick(90);
    await env.drain();
    assert.equal(signals.get(url(3)).aborted, true);
    env.resolve(url(30));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(30));
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('slow scrolling keeps useful pictures in flight, even when the second one arrives first', async () => {
  const env = environment({ defer: true, frameCount: 31 });
  const url = index => `https://example.test/landscape/${index}`;
  const move = (top, now) => {
    scrollY = top;
    window.dispatchEvent(new Event('scroll'));
    env.tick(now);
  };
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(url(0));
    await env.drain();

    move(1200, 20);
    move(1300, 70);
    move(1400, 120);
    move(1500, 170);
    await env.drain();
    assert.deepEqual(env.requests, [url(0), url(1), url(3)], 'both requests still advance the scene');
    env.resolve(url(3));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(3));
    assert.equal(env.paintOperations.at(-1).alpha, 1);
    env.resolve(url(1));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(3), 'late completion must not step backwards');

    move(0, 220);
    for (let now = 270; now < 2500; now += 50) env.tick(now);
    await env.drain();
    env.resolve();
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(0), 'reverse travel recovers the exact opening');
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('a resting scroll can fetch its destination before it arrives without showing it early', async () => {
  const env = environment({ defer: true, frameCount: 31 });
  const url = index => `https://example.test/landscape/${index}`;
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(url(0));
    await env.drain();
    scrollY = 1200;
    window.dispatchEvent(new Event('scroll'));
    for (const now of [20, 70, 120]) env.tick(now);
    await env.drain();
    assert.ok(env.requests.includes(url(20)), 'reserve a slot once movement stops');
    env.resolve(url(20));
    await env.drain();
    assert.deepEqual(env.drawnURLs, [url(0)]);
    for (let now = 170; now < 3000; now += 50) env.tick(now);
    assert.equal(env.drawnURLs.at(-1), url(20));
    assert.equal(env.requests.filter(address => address === url(20)).length, 1);
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('a missing intermediate frame cannot promote a distant destination to the fallback', async () => {
  const url = index => `https://example.test/landscape/${index}`;
  const env = environment({ defer: true, frameCount: 31, failed: [url(6)] });
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(url(0));
    await env.drain();
    scrollY = 1200;
    window.dispatchEvent(new Event('scroll'));
    for (const now of [20, 70, 120]) env.tick(now);
    await env.drain();
    env.resolve(url(20));
    await env.drain();
    env.resolve(url(1));
    env.resolve(url(3));
    await env.drain();
    assert.ok(env.requests.includes(url(6)));
    env.tick(121);
    await env.drain();
    assert.ok(env.requests.includes(url(7)), 'recover through the neighbouring frame');
    assert.ok(!env.drawnURLs.includes(url(20)), 'a distant picture cannot fill the gap');
    env.resolve(url(7));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(7));
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('a wider window cannot promote the warmed destination past a pending neighbour', async () => {
  const url = index => `https://example.test/landscape/${index}`;
  const env = environment({ defer: true, frameCount: 31, failed: [url(12)] });
  env.film.decodedByteLimit = 6800;
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(url(0));
    await env.drain();
    scrollY = 1200;
    window.dispatchEvent(new Event('scroll'));
    for (const now of [20, 70, 120, 170, 220, 270, 320]) env.tick(now);
    await env.drain();
    assert.ok(env.requests.includes(url(20)));
    env.resolve(url(20));
    await env.drain();
    env.tick(321);
    await env.drain();
    assert.ok(env.requests.includes(url(12)));
    assert.ok(env.requests.includes(url(13)));
    assert.ok(!env.drawnURLs.includes(url(20)), 'the nearest frame is still loading');
    env.resolve(url(13));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(13));
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('decoding an upcoming frame leaves the visible picture and copy alone', async () => {
  const env = environment({ defer: true, frameCount: 9 });
  Object.assign(env.film, {decodedByteLimit: 1200, concurrency: 1});
  const url = index => `https://example.test/landscape/${index}`;
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(url(0));
    await env.drain();
    assert.deepEqual(env.drawnURLs, [url(0)]);
    env.tick(10);
    assert.equal(env.rafs.size, 0);
    let writes = 0;
    Object.defineProperty(env.lines[0].style, 'opacity', {set() { writes++; }});
    env.resolve(url(1));
    await env.drain();
    assert.equal(writes, 0, 'a preload leaves the visible caption alone');
    assert.ok(env.requests.includes(url(2)), 'decoding continues before another scroll');
    assert.equal(env.rafs.size, 0);
    assert.deepEqual(env.drawnURLs, [url(0)], 'nearby decode will be painted when the playhead moves');
    window.scrollTo({top: 225});
    window.dispatchEvent(new Event('scroll'));
    for (let now = 20; now <= 520; now += 50) env.tick(now);
    assert.equal(env.drawnURLs.at(-1), url(1));
    assert.equal(env.requests.filter(value => value === url(1)).length, 1);
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('an authored transparent hold advances without redrawing the same picture', async () => {
  const env = environment({ frameCount: 9 });
  const url = index => `https://example.test/landscape/${index}`;
  let dispose;
  try {
    const frameData = env.story.querySelector('script[data-cinematic-frames="landscape"]');
    const frames = JSON.parse(frameData.textContent);
    frames[4] = frames[0];
    frameData.textContent = JSON.stringify(frames);
    env.film.transparent = true;
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    location.hash = '#beat-1';
    window.dispatchEvent(new Event('hashchange'));
    env.tick(10);
    await env.drain();
    assert.equal(scrollY, 900);
    assert.deepEqual(env.drawnURLs, [url(0)]);

    location.hash = '#beat-2';
    window.dispatchEvent(new Event('hashchange'));
    env.tick(20);
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(8));
  } finally {
    dispose?.();
    env.restore();
  }
});

test('a pending transparent hold serves later positions and returns without losing its clock', async () => {
  const env = environment({defer: true, frameCount: 9, tokens: choreographyTokens});
  const url = index => `https://example.test/landscape/${index}`;
  const seek = async index => {
    location.hash = '#beat-' + index;
    window.dispatchEvent(new Event('hashchange'));
    env.tick(10);
    await env.drain();
  };
  let dispose;
  try {
    const data = env.story.querySelector('script[data-cinematic-frames="landscape"]');
    const frames = JSON.parse(data.textContent);
    frames.fill(frames[1], 1, 6);
    data.textContent = JSON.stringify(frames);
    Object.assign(env.film, {transparent: true, copyClock: 'painted', choreography: {departure: [0, 1]}});
    dispose = mountCinematicFilm({element: env.stage, film: env.film});
    await env.drain();
    env.resolve(url(0));
    await env.drain();
    await seek(1);
    assert.deepEqual(env.requests, [url(0), url(1)]);
    env.resolve(url(1));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(1));
    assert.equal(Number(env.wrapper.style.getPropertyValue('--film-copy-opacity')), .5);
    await seek(0);
    env.resolve(url(0));
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(0));
    await seek(1);
    assert.equal(env.drawnURLs.at(-1), url(1));
    assert.equal(env.requests.filter(value => value === url(1)).length, 1);
    await seek(2);
    env.resolve();
    await env.drain();
    assert.equal(env.drawnURLs.at(-1), url(8));
    await seek(1);
    env.resolve();
    await env.drain();
    assert.equal(env.requests.filter(value => value === url(1)).length, 2, 'the picture can be fetched after eviction');
    assert.equal(env.drawnURLs.at(-1), url(1));
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
  assert.equal(env.closes, env.bitmaps.length);
});

for (const failure of ['compact', 'original']) {
  test(`a transparent hold crosses departure both ways after a failed ${failure} request`, async () => {
    const compact = failure === 'compact';
    const env = environment({frameCount: 9, compact, connection: {saveData: true}});
    const data = env.story.querySelector('script[data-cinematic-frames="landscape"]');
    const frames = JSON.parse(data.textContent);
    frames.fill(frames[3], 3, 6);
    data.textContent = JSON.stringify(frames);
    Object.assign(env.film, {transparent: true, departureAt: .5, copyClock: 'painted'});
    const fetchFrame = globalThis.fetch;
    const failedURL = compact ? frames[3].replace('.webp', '.compact.avif') : frames[3];
    let failed = false, dispose, now = 0;
    try {
      globalThis.fetch = async url => {
        if (failed || url !== failedURL) return fetchFrame(url);
        failed = true;
        return {ok: false};
      };
      dispose = mountCinematicFilm({element: env.stage, film: env.film});
      await env.drain();
      for (const top of [1350, 1800, 1950, 1350]) {
        window.scrollTo({top});
        window.dispatchEvent(new Event('scroll'));
        for (let n = 0; n < 80 && env.rafs.size; n++) { env.tick(now += 50); await env.drain(); }
        await env.drain();
        assert.equal(env.stage.children[0].style.visibility, 'visible');
        assert.equal(env.drawnURLs.at(-1), frames[3]);
      }
      assert.ok(failed);
      assert.equal(env.requests.filter(url => url === frames[3]).length, 1);
      assert.equal(env.drawnURLs.filter(url => url === frames[3]).length, 1);
    } finally {
      dispose?.();
      env.restore();
    }
    assert.equal(env.closes, env.bitmaps.length);
  });
}

test('an adjacent opaque frame completes its blend and then stops painting', async () => {
  const env = environment({ frameCount: 3 });
  const adjacent = 'https://example.test/landscape/1';
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    scrollY = 900;
    window.dispatchEvent(new Event('scroll'));
    for (let now = 50; now <= 1000; now += 50) {
      env.tick(now);
      await env.drain();
    }
    assert.deepEqual(env.paintOperations.filter(operation => operation.url === adjacent)
      .map(operation => operation.alpha), [0.72, 1]);
    assert.equal(env.rafs.size, 0);

    window.dispatchEvent(new Event('scroll'));
    env.tick(1050);
    await env.drain();
    assert.equal(env.drawnURLs.filter(url => url === adjacent).length, 2);
  } finally {
    dispose?.();
    env.restore();
  }
});

test('departure waits for its picture without scheduling a hidden blend', async () => {
  const env = environment({ defer: true, frameCount: 9 });
  const source = index => `https://example.test/landscape/${index}`;
  Object.assign(env.film, { departureAt: 0.7, decodedByteLimit: 3600 });
  let dispose;
  try {
    dispose = mountCinematicFilm({ element: env.stage, film: env.film });
    await env.drain();
    env.resolve(source(0));
    await env.drain();
    scrollY = 322;
    window.dispatchEvent(new Event('scroll'));
    env.tick(50);
    for (let now = 100; now <= 1000; now += 50) env.tick(now);
    await env.drain();
    env.resolve(source(1));
    await env.drain();
    assert.equal(env.paintOperations.at(-1).alpha, 0.72);

    scrollY = 1980;
    window.dispatchEvent(new Event('scroll'));
    env.tick(1050);
    await env.drain();
    assert.equal(env.stage.children[0].style.visibility, 'hidden');
    assert.equal(env.rafs.size, 0);
  } finally {
    dispose?.();
    env.resolve();
    await env.drain();
    env.restore();
  }
});

test('obsolete decode cannot evict the current frame or backstep a completed forward seek',async()=>{
 const env=environment({defer:true,frameCount:9});
 const url=index=>`https://example.test/landscape/${index}`;
 let dispose;
 try{
  dispose=mountCinematicFilm({element:env.stage,film:env.film});await env.drain();
  env.resolve(url(0));await env.drain();
  assert.ok(env.requests.includes(url(1)),'old neighbour is still decoding');
  location.hash='#beat-2';window.dispatchEvent(new Event('hashchange'));env.tick(10);await env.drain();
  env.resolve(url(8));await env.drain();env.resolve(url(7));await env.drain();
  assert.equal(env.drawnURLs.at(-1),url(8));
  const before=env.drawnURLs.length;
  env.resolve(url(1));await env.drain();
  assert.ok(env.drawnURLs.slice(before).every(value=>value===url(8)),'late old decode must not repaint frame7');
  assert.ok(env.bitmaps.find(bitmap=>bitmap.url===url(8)&&!bitmap.closed),'current frame remains resident');
  assert.equal(env.bitmaps.filter(bitmap=>!bitmap.closed).length,2);
  location.hash='#beat-0';window.dispatchEvent(new Event('hashchange'));env.tick(20);await env.drain();
  env.resolve(url(1));await env.drain();env.resolve(url(0));await env.drain();
  assert.equal(env.drawnURLs.at(-1),url(0),'reverse seek still reaches its exact frame');
 }finally{dispose?.();env.resolve();await env.drain();assert.ok(env.bitmaps.every(bitmap=>bitmap.closed));env.restore();}
});

test('out-of-order adjacent decode cannot overshoot a requested frame then step backward',async()=>{
 const env=environment({defer:true,frameCount:9});
 const url=index=>`https://example.test/landscape/${index}`;
 let dispose;
 try{
  dispose=mountCinematicFilm({element:env.stage,film:env.film});await env.drain();
  env.resolve(url(0));await env.drain();env.resolve(url(1));await env.drain();
  location.hash='#beat-1';window.dispatchEvent(new Event('hashchange'));env.tick(10);await env.drain();
  const before=env.drawnURLs.length;
  env.resolve(url(5));await env.drain();
  assert.ok(!env.drawnURLs.slice(before).includes(url(5)),'a future neighbour must not replace the retained canvas while frame4 is pending');
  env.resolve(url(4));await env.drain();assert.equal(env.drawnURLs.at(-1),url(4));
  location.hash='#beat-2';window.dispatchEvent(new Event('hashchange'));env.tick(20);await env.drain();
  env.resolve(url(8));await env.drain();env.resolve(url(7));await env.drain();
  location.hash='#beat-1';window.dispatchEvent(new Event('hashchange'));env.tick(30);await env.drain();
  const reverse=env.drawnURLs.length;
  env.resolve(url(5));await env.drain();env.resolve(url(4));await env.drain();
  assert.deepEqual(env.drawnURLs.slice(reverse).map(value=>Number(value.split('/').at(-1))),[5,4],'the same neighbour is a valid intermediate during reverse travel');
 }finally{dispose?.();env.resolve();await env.drain();assert.ok(env.bitmaps.every(bitmap=>bitmap.closed));env.restore();}
});

test('a failed requested frame wakes nearest-frame fallback after a future neighbour was held',async()=>{
 const env=environment({defer:true,frameCount:9,tokens:choreographyTokens});
 const url=index=>`https://example.test/landscape/${index}`;
 const originalFetch=globalThis.fetch;
 let dispose,fail;
 try{
  env.film.copyClock='painted';env.film.choreography={departure:[0,1]};
  globalThis.fetch=async address=>address===url(4)?new Promise(resolve=>{fail=()=>resolve({ok:false});}):originalFetch(address);
  dispose=mountCinematicFilm({element:env.stage,film:env.film});await env.drain();
  env.resolve(url(0));await env.drain();env.resolve(url(1));await env.drain();
  location.hash='#beat-1';window.dispatchEvent(new Event('hashchange'));env.tick(10);await env.drain();
  env.resolve(url(5));await env.drain();assert.notEqual(env.drawnURLs.at(-1),url(5));
  fail();await env.drain();env.tick(20);await env.drain();
  assert.equal(env.drawnURLs.at(-1),url(5),'a confirmed missing target permits nearest fallback without another gesture');
  assert.ok(Math.abs(Number(env.wrapper.style.getPropertyValue('--film-copy-opacity'))-.4375)<1e-8,'copy follows the displayed fallback bin, not the failed target');
 }finally{dispose?.();env.resolve();await env.drain();assert.ok(env.bitmaps.every(bitmap=>bitmap.closed));env.restore();}
});
