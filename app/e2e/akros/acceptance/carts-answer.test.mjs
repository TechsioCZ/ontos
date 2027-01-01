import assert from 'node:assert/strict';
import test from 'node:test';
import { cartsOf } from '../lib/carts-answer.ts';

const LINES = 'application/x-ndjson; charset=utf-8';
const carts = { collection: { activeCartId: 'b', carts: [{ id: 'a' }, { id: 'b' }] }, revision: 3 };
/** @param {unknown} value */
const line = (value) => `${JSON.stringify(value)}\n`;

test('reads the carts of a cart page with and without a verdict behind them', () => {
  assert.deepEqual(cartsOf(LINES, line(carts) + line({ totalMinor: 1 })), carts);
  assert.deepEqual(cartsOf(LINES, line(carts)), carts);
});

test('reads a plain answer as exactly one JSON document', () => {
  assert.deepEqual(cartsOf('application/json', JSON.stringify(carts)), carts);
  assert.throws(() => cartsOf('application/json', line(carts) + line({})), SyntaxError);
});

test('refuses a cut, malformed, overlong or unnamed answer', () => {
  assert.throws(() => cartsOf(LINES, ''), /cut off/u);
  assert.throws(() => cartsOf(LINES, `${line(carts)}{"totalMinor"`), /cut off/u);
  assert.throws(() => cartsOf(LINES, `${line(carts)}{"totalMinor"\n`), SyntaxError);
  assert.throws(() => cartsOf(LINES, `${line(carts)}\n`), SyntaxError);
  assert.throws(() => cartsOf(LINES, line(carts) + line({}) + line({})), /2 verdicts/u);
  assert.throws(() => cartsOf('text/html', JSON.stringify(carts)), /text\/html/u);
  assert.throws(() => cartsOf(undefined, JSON.stringify(carts)), /unnamed/u);
});
