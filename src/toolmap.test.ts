import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolMapping, toClientToolName } from './toolmap.js';
import { ToolMappingError } from './errors.js';

function claude(name: string): string {
  return `mcp__client__${name}`;
}

test('declared hyphenated originals round-trip through their sanitized exact names', () => {
  const mapping = buildToolMapping([{ function: { name: 'read-file' } }]);
  assert.deepEqual(mapping.exposed.map((tool) => tool.name), ['read_file']);
  assert.equal(toClientToolName(claude('read_file'), 'client', mapping.reverse), 'read-file');
  assert.throws(() => toClientToolName(claude('read-file'), 'client', mapping.reverse), ToolMappingError);
});

test('prototype-shaped declared names are own keys in a null-prototype reverse map', () => {
  const names = ['toString', 'constructor', 'hasOwnProperty', '__proto__'];
  const mapping = buildToolMapping(names.map((name) => ({ function: { name } })));
  assert.equal(Object.getPrototypeOf(mapping.reverse), null);
  for (const name of names) {
    assert.equal(Object.prototype.hasOwnProperty.call(mapping.reverse, name), true);
    assert.equal(toClientToolName(claude(name), 'client', mapping.reverse), name);
  }
});

test('unknown, prefix-spoofed, and undeclared normalized names fail closed', () => {
  const mapping = buildToolMapping([{ function: { name: 'known-name' } }]);
  for (const name of [
    'unknown',
    'known_name_extra',
    'known-name',
    'toString',
    'constructor',
    '__proto__',
  ]) {
    assert.throws(
      () => toClientToolName(claude(name), 'client', mapping.reverse),
      (error: unknown) => error instanceof ToolMappingError && error.claudeToolName === claude(name),
    );
  }
  assert.throws(
    () => toClientToolName('mcp__client_evil__known_name', 'client', mapping.reverse),
    ToolMappingError,
  );
  assert.equal(toClientToolName('not-an-mcp-tool', 'client', mapping.reverse), null);
  assert.throws(
    () => toClientToolName(claude('toString'), 'client', {} as Record<string, string>),
    ToolMappingError,
  );
});

test('sanitized collisions remain distinct and only emitted prefixes resolve', () => {
  const mapping = buildToolMapping([
    { function: { name: 'a-b' } },
    { function: { name: 'a_b' } },
  ]);
  assert.deepEqual(mapping.exposed.map((tool) => tool.name), ['a_b', 'a_b_2']);
  assert.equal(toClientToolName(claude('a_b'), 'client', mapping.reverse), 'a-b');
  assert.equal(toClientToolName(claude('a_b_2'), 'client', mapping.reverse), 'a_b');
  assert.throws(() => toClientToolName(claude('a_b_3'), 'client', mapping.reverse), ToolMappingError);
});
