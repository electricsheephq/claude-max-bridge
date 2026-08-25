import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolMapping, toClientToolName } from './toolmap.js';
import { ToolMappingError } from './errors.js';

test('known MCP tool names map exactly, including normalized hyphens', () => {
  const mapping = buildToolMapping([
    { function: { name: 'read-file' } },
    { function: { name: 'read_file' } },
  ]);

  assert.equal(toClientToolName('mcp__client__read_file', 'client', mapping.reverse), 'read-file');
  assert.equal(toClientToolName('mcp__client__read-file_2', 'client', mapping.reverse), 'read_file');
});

test('unknown or prefix-spoofed MCP names fail closed with a typed bridge error', () => {
  const mapping = buildToolMapping([{ function: { name: 'known' } }]);
  for (const name of [
    'mcp__client__unknown',
    'mcp__client__known_suffix',
    'mcp__client__known__extra',
    'mcp__client_evil__known',
  ]) {
    assert.throws(
      () => toClientToolName(name, 'client', mapping.reverse),
      (error: unknown) =>
        error instanceof ToolMappingError &&
        error.status === 502 &&
        error.claudeToolName === name,
    );
  }
});

test('collision-ish sanitized names remain distinct and undeclared variants do not alias', () => {
  const mapping = buildToolMapping([
    { function: { name: 'a-b' } },
    { function: { name: 'a_b' } },
  ]);
  assert.deepEqual(mapping.exposed.map((tool) => tool.name), ['a_b', 'a_b_2']);
  assert.equal(toClientToolName('mcp__client__a_b', 'client', mapping.reverse), 'a-b');
  assert.equal(toClientToolName('mcp__client__a_b_2', 'client', mapping.reverse), 'a_b');
  assert.throws(() => toClientToolName('mcp__client__a_b_3', 'client', mapping.reverse), ToolMappingError);
});
