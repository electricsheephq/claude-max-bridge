import test from 'node:test';
import assert from 'node:assert/strict';

import {
  contextWindowsFromEvent,
  subscriptionEvidenceError,
  type RunResult,
} from './run.js';

function result(): RunResult {
  return {
    kind: 'text',
    text: 'ok',
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1 },
    apiKeySource: 'none',
    exposedBuiltinTools: ['ToolSearch'],
    sessionId: 'session',
    initModel: 'claude-fable-5',
    resolvedModel: 'claude-opus-4-8',
    contextWindow: 1_000_000,
    contextWindows: { 'claude-opus-4-8': 1_000_000 },
    modelRefusalFallback: true,
    rateLimit: { status: 'allowed', isUsingOverage: false },
  };
}

test('subscription evidence accepts only explicit included quota', () => {
  assert.equal(subscriptionEvidenceError(result()), null);
});

test('subscription evidence rejects missing or unsafe signals', () => {
  const cases: RunResult[] = [];
  for (const mutate of [
    (r: RunResult) => { r.apiKeySource = null; },
    (r: RunResult) => { r.apiKeySource = 'env'; },
    (r: RunResult) => { r.rateLimit = null; },
    (r: RunResult) => { r.rateLimit = { status: 'rejected', isUsingOverage: false }; },
    (r: RunResult) => { r.rateLimit = { status: 'allowed', isUsingOverage: true }; },
    (r: RunResult) => { r.rateLimit = { status: 'allowed' }; },
  ]) {
    const r = result();
    mutate(r);
    cases.push(r);
  }
  for (const r of cases) assert.notEqual(subscriptionEvidenceError(r), null);
});

test('context window extraction supports observed result shape', () => {
  assert.deepEqual(
    contextWindowsFromEvent({
      modelUsage: {
        'claude-opus-4-8': { contextWindow: 1_000_000, costUSD: 123 },
        'claude-haiku-4-5': { contextWindow: 200_000 },
      },
    }),
    { 'claude-opus-4-8': 1_000_000, 'claude-haiku-4-5': 200_000 },
  );
  assert.deepEqual(contextWindowsFromEvent({}), {});
});
