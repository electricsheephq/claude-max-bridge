import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from './config.js';

function configWith(maxConcurrentRequests?: unknown): Record<string, unknown> {
  return {
    server: { host: '127.0.0.1', port: 8766, authToken: false },
    claude: { path: '/bin/false' },
    auth: { tokenFile: '/tmp/token', clearEnv: [], allowMeteredKey: false },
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
    systemPrompt: { mode: 'append', warnOverChars: 100 },
    workspace: { cwd: '/tmp/workspace' },
    session: { mode: 'stateless' },
    models: { default: 'claude-sonnet-5' },
    limits: {
      requestTimeoutMs: 1000,
      maxTurnRawBytes: 1000,
      maxTurnLines: 10,
      maxRequestBodyBytes: 1000,
      ...(maxConcurrentRequests === undefined ? {} : { maxConcurrentRequests }),
    },
    logging: { level: 'error' },
  };
}

function loadTemporary(value?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-max-bridge-config-test-'));
  const path = join(dir, 'config.json5');
  writeFileSync(path, JSON.stringify(configWith(value)), 'utf8');
  try {
    return loadConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('config defaults maxConcurrentRequests to the Hermes-compatible bound', () => {
  assert.equal(loadTemporary().limits.maxConcurrentRequests, 2);
});

test('config validates maxConcurrentRequests', () => {
  assert.equal(loadTemporary(3).limits.maxConcurrentRequests, 3);
  assert.throws(() => loadTemporary(0), /maxConcurrentRequests/);
  assert.throws(() => loadTemporary(1), /maxConcurrentRequests/);
  assert.throws(() => loadTemporary(1.5), /maxConcurrentRequests/);
});
