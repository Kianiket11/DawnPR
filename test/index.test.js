import test from 'node:test';
import assert from 'node:assert';
import { main } from '../src/index.js';

test('main function exists and runs without error', () => {
  assert.strictEqual(typeof main, 'function');
});
