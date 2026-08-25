import test from 'node:test';
import assert from 'node:assert/strict';

import {
  contextWindowsFromEvent,
  RunCancellation,
  subscriptionEvidenceError,
  terminalResultError,
  terminateProcessTree,
  terminationTarget,
  type RunResult,
} from './run.js';
import { BridgeRunError } from './errors.js';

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

  const warning = result();
  warning.rateLimit = { status: 'allowed_warning', isUsingOverage: false };
  assert.equal(subscriptionEvidenceError(warning), null);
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

test('structured terminal auth and quota errors win over partial text', () => {
  const auth = terminalResultError({
    type: 'result',
    result: 'A partial answer was observed first.',
    is_error: true,
    api_error_status: 401,
    terminal_reason: 'authentication_failed',
  });
  assert.ok(auth);
  assert.equal(auth?.name, 'AuthError');

  const quota = terminalResultError({
    type: 'result',
    result: 'Partial answer before quota failure.',
    is_error: true,
    api_error_status: 429,
  });
  assert.ok(quota instanceof BridgeRunError);
  assert.equal((quota as BridgeRunError).status, 429);
});

test('is_error without an HTTP status still fails after partial output', () => {
  const error = terminalResultError({
    type: 'result',
    result: 'partial',
    is_error: true,
    terminal_reason: 'provider_failed',
  });
  assert.ok(error instanceof BridgeRunError);
  assert.equal((error as BridgeRunError).status, 502);
});

test('api_error_status alone is terminal even when partial text exists', () => {
  const error = terminalResultError({
    type: 'result',
    result: 'partial',
    api_error_status: 500,
  });
  assert.ok(error instanceof BridgeRunError);
  assert.equal((error as BridgeRunError).status, 502);
});

test('process termination targets the detached POSIX group and Windows child', () => {
  assert.equal(terminationTarget(321, 'darwin'), -321);
  assert.equal(terminationTarget(321, 'linux'), -321);
  assert.equal(terminationTarget(321, 'win32'), 321);
});

test('process termination sends TERM then bounded KILL through the injectable seam', async () => {
  const signals: Array<[number, NodeJS.Signals]> = [];
  let exists = true;
  await terminateProcessTree(321, {
    platform: 'darwin',
    graceMs: 0,
    killWaitMs: 0,
    pollMs: 1,
    kill: (pid, signal) => {
      if (signal === 0) {
        if (!exists) {
          const error = new Error('gone') as NodeJS.ErrnoException;
          error.code = 'ESRCH';
          throw error;
        }
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGKILL') exists = false;
    },
  });
  assert.deepEqual(signals, [[-321, 'SIGTERM'], [-321, 'SIGKILL']]);
});

test('process termination skips a delayed KILL after the group disappears', async () => {
  const signals: NodeJS.Signals[] = [];
  let exists = true;
  await terminateProcessTree(321, {
    platform: 'darwin',
    graceMs: 0,
    killWaitMs: 0,
    pollMs: 1,
    kill: (_pid, signal) => {
      if (signal === 0) {
        if (!exists) {
          const error = new Error('gone') as NodeJS.ErrnoException;
          error.code = 'ESRCH';
          throw error;
        }
        return;
      }
      signals.push(signal);
      if (signal === 'SIGTERM') exists = false;
    },
  });
  assert.deepEqual(signals, ['SIGTERM']);
});

test('run cancellation transitions are idempotent', () => {
  const cancellation = new RunCancellation();
  assert.equal(cancellation.state, 'running');
  assert.equal(cancellation.requestAbort(), true);
  assert.equal(cancellation.state, 'aborting');
  assert.equal(cancellation.requestAbort(), false);
  assert.equal(cancellation.settle(), true);
  assert.equal(cancellation.state, 'settled');
  assert.equal(cancellation.settle(), false);
});
