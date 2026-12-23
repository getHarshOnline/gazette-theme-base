import test from 'node:test';
import assert from 'node:assert/strict';
import { folderGeometry, mountFolderCards } from '../scripts/folder-card.js';

const tokens = { tab: .62, notch: .1, closed: .2, open: .54 };

test('folder has a continuous two-arc step at responsive sizes', () => {
  for (const width of [240, 360, 520]) {
    const height = width / .75;
    const shape = folderGeometry(width, height, 100, tokens);
    const r = width * .05, x = width * .62;
    assert.equal(shape.edge, `M0 0H${x-r}A${r} ${r} 0 0 1 ${x} ${r}A${r} ${r} 0 0 0 ${x+r} ${width*.1}H${width}`);
    assert.equal(shape.face, `${shape.edge}V${height}H0Z`);
  }
});

test('opening never exposes artwork beneath long copy', () => {
  for (const copyHeight of [80, 260, 480, 600]) {
    const shape = folderGeometry(360, 480, copyHeight, tokens);
    assert.ok(shape.open >= shape.closed);
    assert.ok(shape.open <= tokens.open);
    assert.ok(shape.open * 480 + 36 <= Math.max(36, 480-copyHeight));
  }
});

test('hidden or invalid geometry does not emit a broken mask', () => {
  for (const [w,h] of [[0,480],[360,0],[NaN,480],[360,Infinity]]) {
    assert.equal(folderGeometry(w,h,100,tokens), null);
  }
  assert.equal(folderGeometry(360,480,100,{...tokens,tab:1}),null);
  assert.equal(folderGeometry(360,480,100,{...tokens,open:.1}),null);
});

test('each resized folder is measured once and all reads precede the mask writes', async t => {
  const events = [], fonts = Promise.withResolvers();
  let resized;
  const globals = {
    ResizeObserver: class { constructor(callback) { resized = callback; } observe() {} disconnect() {} },
    document: { fonts: { ready: fonts.promise } },
    getComputedStyle: () => ({ getPropertyValue: name => tokens[name.replace('--layout-folder-', '')] }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (prior) Object.defineProperty(globalThis, key, prior); else delete globalThis[key]; });
    globalThis[key] = value;
  }
  const cards = [0, 1].map(i => {
    const card = { dataset: {}, style: { setProperty(name, value) { this[name] = value; } } };
    const inner = { clientWidth: 360, clientHeight: 480, closest: () => card };
    const copy = { get offsetHeight() { events.push('read' + i); return card.height; }, closest: () => card };
    const face = { style: {} };
    const edge = { setAttribute() { events.push('write' + i); }, querySelector: () => ({ setAttribute() {} }) };
    card.height = 80;
    card.querySelector = name => ({ inner, copy, face, edge })[name.replace('.folder-card__', '')];
    card.querySelectorAll = () => [inner, copy];
    return card;
  });
  const dispose = mountFolderCards({ querySelectorAll: () => cards });
  assert.deepEqual(events.splice(0), ['read0', 'read1', 'write0', 'write1']);
  cards[0].height = 480;
  resized(cards.flatMap(card => card.querySelectorAll().map(target => ({ target }))));
  assert.deepEqual(events.splice(0), ['read0', 'read1', 'write0', 'write1']);
  assert.equal(cards[0].style['--folder-open'], '0%');
  assert.equal(cards[1].style['--folder-open'], '54%');
  dispose();
  fonts.resolve();
  await fonts.promise;
  assert.deepEqual(events, [], 'a late font load cannot repaint a disposed deck');
});
