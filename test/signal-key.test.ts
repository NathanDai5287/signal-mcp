import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recoverSignalKey, validateKey } from '../src/signal-key.js';

test('validateKey accepts and trims a SQLCipher key', () => {
  const key = 'ab'.repeat(32);
  assert.equal(validateKey(` ${key}\n`), key);
});

test('key recovery does not disclose filesystem paths', () => {
  const secretPath = 'C:\\Users\\private-name\\Signal\\config.json';
  assert.throws(
    () => recoverSignalKey(secretPath, 'C:\\Users\\private-name\\Signal\\Local State'),
    (error: Error) => error.message === 'Signal configuration could not be read' && !error.message.includes('private-name'),
  );
});

test('validateKey rejects non-hex and incorrectly sized values', () => {
  assert.throws(() => validateKey('ab'), /64 hexadecimal/);
  assert.throws(() => validateKey('z'.repeat(64)), /64 hexadecimal/);
});

test('Linux key recovery reads the direct config key without Local State', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-mcp-key-'));
  const configPath = path.join(directory, 'config.json');
  const key = 'cd'.repeat(32);
  try {
    fs.writeFileSync(configPath, JSON.stringify({ key }), { mode: 0o600 });
    assert.equal(recoverSignalKey(configPath, path.join(directory, 'missing-local-state')), key);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
