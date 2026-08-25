import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  contextWindowsFromEvent,
  rateLimitEvidenceError,
  RunCancellation,
  runClaude,
  type RunDeps,
  subscriptionEvidenceError,
  terminalResultError,
  terminateProcessTree,
  terminationTarget,
  type RunResult,
} from './run.js';
import { BridgeRunError } from './errors.js';
import type { BridgeConfig } from './config.js';

class EarlyCloseStdin extends Writable {
  override _write(
    _chunk: any,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const error = new Error('stdin closed early') as NodeJS.ErrnoException;
    error.code = 'EPIPE';
    callback(error);
  }
}

class DelayedErrorStdin extends Writable {
  private wrote = false;

  constructor(private readonly onWrite: () => void) {
    super();
  }

  override _write(
    _chunk: any,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    callback(null);
    if (this.wrote) return;
    this.wrote = true;
    this.onWrite();
    setTimeout(() => {
      const error = new Error('late stdin error') as NodeJS.ErrnoException;
      error.code = 'EPIPE';
      this.emit('error', error);
    }, 200);
  }
}

function earlyClosingChild() {
  const child = new EventEmitter() as any;
  Object.assign(child, {
    stdin: new EarlyCloseStdin(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: undefined,
  });
  child.kill = () => {
    child.emit('close', null, 'SIGKILL');
    return true;
  };
  return child;
}

function successfulChildWithDelayedStdinError() {
  const child = new EventEmitter() as any;
  const stdout = new PassThrough();
  const emit = (event: Record<string, unknown>) => stdout.write(`${JSON.stringify(event)}\n`);
  Object.assign(child, {
    stdin: new DelayedErrorStdin(() => {
      emit({ type: 'system', subtype: 'init', apiKeySource: 'none', tools: [], model: 'fake-model' });
      emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: false } });
      emit({ type: 'result', result: 'ok', is_error: false, usage: {} });
      setImmediate(() => {
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
    }),
    stdout,
    stderr: new PassThrough(),
    pid: undefined,
  });
  child.kill = () => {
    child.emit('close', null, 'SIGKILL');
    return true;
  };
  return child;
}

function testConfig(root: string): BridgeConfig {
  const tokenFile = join(root, 'oauth-token');
  writeFileSync(tokenFile, 'sk-ant-oat-stdin-test', { mode: 0o600 });
  return {
    server: { host: '127.0.0.1', port: 0, authToken: false },
    claude: { path: '/fake/claude' },
    auth: { tokenFile, clearEnv: [], allowMeteredKey: false },
    toolLoop: {
      owner: 'client',
      builtinTools: [],
      mcpServerName: 'client',
      permissionMode: 'default',
      strictMcpConfig: true,
      settingSources: '',
      injectDiscoveryHint: false,
      injectToolNames: false,
    },
    systemPrompt: { mode: 'append', warnOverChars: 1000 },
    workspace: { cwd: join(root, 'workspace') },
    session: { mode: 'stateless' },
    models: { default: 'fake-model' },
    limits: {
      requestTimeoutMs: 1000,
      maxTurnRawBytes: 10000,
      maxTurnLines: 100,
      maxRequestBodyBytes: 10000,
      maxConcurrentRequests: 2,
    },
    logging: { level: 'error' },
  };
}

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

test('early child stdin close is converted to a bounded 502', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-max-bridge-stdin-test-'));
  const child = earlyClosingChild();
  const deps: RunDeps = { spawn: (() => child) as RunDeps['spawn'] };
  try {
    await assert.rejects(
      runClaude(
        testConfig(root),
        {
          model: 'fake-model',
          prompt: 'hello',
          tools: [],
          reverseToolMap: Object.create(null),
        },
        deps,
      ),
      (error: unknown) =>
        error instanceof BridgeRunError &&
        error.status === 502 &&
        /failed to write prompt to claude stdin/.test(error.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('late child stdin errors stay handled after run settlement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-max-bridge-late-stdin-test-'));
  const child = successfulChildWithDelayedStdinError();
  const deps: RunDeps = { spawn: (() => child) as RunDeps['spawn'] };
  try {
    const observed = await runClaude(
      testConfig(root),
      {
        model: 'fake-model',
        prompt: 'hello',
        tools: [],
        reverseToolMap: Object.create(null),
      },
      deps,
    );
    assert.equal(observed.text, 'ok');
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test('rejected rate-limit evidence is attached as structured error data', () => {
  const rejected = result();
  rejected.rateLimit = {
    status: 'rejected',
    isUsingOverage: true,
    overageStatus: 'rejected',
  };
  const error = subscriptionEvidenceError(rejected);
  assert.ok(error instanceof BridgeRunError);
  assert.deepEqual((error as BridgeRunError).rateLimit, rejected.rateLimit);
  assert.equal((error as BridgeRunError).isUsingOverage, true);
});

test('each unsafe rate-limit event is independently terminal', () => {
  const unsafe = rateLimitEvidenceError({ status: 'allowed', isUsingOverage: true });
  assert.ok(unsafe instanceof BridgeRunError);
  assert.equal(unsafe.status, 429);
  assert.equal(unsafe.isUsingOverage, true);
  assert.equal(rateLimitEvidenceError({ status: 'allowed', isUsingOverage: false }), null);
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
    identity: { sentinelPid: 321, isAlive: () => true },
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
    identity: { sentinelPid: 321, isAlive: () => true },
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

test('process termination treats an unexpected group-probe errno as present', async () => {
  const signals: NodeJS.Signals[] = [];
  await assert.rejects(
    terminateProcessTree(321, {
      platform: 'darwin',
      graceMs: 0,
      killWaitMs: 0,
      pollMs: 1,
      identity: { sentinelPid: 321, isAlive: () => true },
      kill: (_pid, signal) => {
        if (signal === 0) {
          const error = new Error('permission state unavailable') as NodeJS.ErrnoException;
          error.code = 'EIO';
          throw error;
        }
        signals.push(signal);
      },
    }),
    (error: unknown) =>
      error instanceof BridgeRunError &&
      error.status === 503 &&
      error.residency?.reason === 'group_survived',
  );
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('process termination refuses an unverified POSIX group without signalling it', async () => {
  const signals: NodeJS.Signals[] = [];
  await assert.rejects(
    terminateProcessTree(321, {
      platform: 'darwin',
      graceMs: 0,
      killWaitMs: 0,
      pollMs: 1,
      kill: (_pid, signal) => {
        if (signal === 0) return;
        signals.push(signal);
      },
    }),
    (error: unknown) =>
      error instanceof BridgeRunError &&
      error.status === 503 &&
      error.residency?.reason === 'identity_unproven',
  );
  assert.deepEqual(signals, []);
});

test('process termination never KILLs after sentinel identity is lost', async () => {
  const signals: NodeJS.Signals[] = [];
  let identityAlive = true;
  await assert.rejects(
    terminateProcessTree(321, {
      platform: 'darwin',
      graceMs: 0,
      killWaitMs: 0,
      pollMs: 1,
      identity: { sentinelPid: 321, isAlive: () => identityAlive },
      kill: (_pid, signal) => {
        if (signal === 0) return;
        signals.push(signal);
        if (signal === 'SIGTERM') identityAlive = false;
      },
    }),
    (error: unknown) =>
      error instanceof BridgeRunError &&
      error.status === 503 &&
      error.residency?.reason === 'identity_lost',
  );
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
