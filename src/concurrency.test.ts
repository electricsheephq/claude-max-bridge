import test from 'node:test';
import assert from 'node:assert/strict';

import { ConcurrencyGate, normalizeMaxConcurrentRequests } from './concurrency.js';

test('concurrency admission defaults to the two-request Hermes minimum', () => {
  assert.equal(normalizeMaxConcurrentRequests(undefined), 2);
});

test('concurrency admission releases idempotently', () => {
  const gate = new ConcurrencyGate(2);
  const first = gate.tryAcquire();
  assert.ok(first);
  const second = gate.tryAcquire();
  assert.ok(second);
  assert.equal(gate.active, 2);
  assert.equal(gate.tryAcquire(), null);
  assert.equal(gate.rejected, 1);
  first.release();
  first.release();
  assert.equal(gate.active, 1);
  second.release();
  assert.equal(gate.active, 0);
  assert.ok(gate.tryAcquire());
});

test('concurrency admission permits the configured bound and rejects excess work', () => {
  const gate = new ConcurrencyGate(2);
  const a = gate.tryAcquire();
  const b = gate.tryAcquire();
  assert.ok(a);
  assert.ok(b);
  assert.equal(gate.tryAcquire(), null);
  assert.equal(gate.active, 2);
  a.release();
  assert.equal(gate.active, 1);
  assert.ok(gate.tryAcquire());
});

test('concurrency limit validation rejects unsafe values', () => {
  for (const value of [0, 1, -1, 1.5, Infinity, 1025, '2', null]) {
    assert.throws(() => normalizeMaxConcurrentRequests(value), /maxConcurrentRequests/);
  }
  assert.equal(normalizeMaxConcurrentRequests(1024), 1024);
});
