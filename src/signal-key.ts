import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HEX_KEY = /^[0-9a-f]{64}$/i;
const DPAPI_MARKER = Buffer.from('DPAPI', 'latin1');

export function validateKey(value: string): string {
  const key = value.trim();
  if (!HEX_KEY.test(key)) throw new Error('Signal database key must be exactly 64 hexadecimal characters');
  return key;
}

export function dpapiUnprotect(ciphertext: Buffer): Buffer {
  if (process.platform !== 'win32') {
    throw new Error('Automatic Signal key recovery is currently supported only on Windows');
  }
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [Text.Encoding]::ASCII',
    'Add-Type -AssemblyName System.Security',
    '$encoded = [Console]::In.ReadToEnd()',
    '$bytes = [Convert]::FromBase64String($encoded)',
    '$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($plain))',
  ].join('; ');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const input = Buffer.from(ciphertext.toString('base64'), 'ascii');
  const child = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input,
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 65_536,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  input.fill(0);
  try {
    if (child.error || child.status !== 0 || !child.stdout?.length) {
      throw new Error('Windows could not decrypt Signal key material');
    }
    return Buffer.from(child.stdout.toString('ascii').trim(), 'base64');
  } finally {
    child.stdout?.fill(0);
  }
}

export function recoverSignalKey(configPath: string, localStatePath: string): string {
  let config: { key?: unknown; encryptedKey?: unknown };
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { key?: unknown; encryptedKey?: unknown };
  } catch {
    throw new Error('Signal configuration could not be read');
  }
  if (typeof config.key === 'string') return validateKey(config.key);
  if (typeof config.encryptedKey !== 'string') throw new Error('Signal config does not contain encryptedKey');

  let state: { os_crypt?: { encrypted_key?: unknown }; encrypted_key?: unknown };
  try {
    state = JSON.parse(fs.readFileSync(localStatePath, 'utf8')) as typeof state;
  } catch {
    throw new Error('Signal Local State could not be read');
  }
  const encodedMasterKey = state.os_crypt?.encrypted_key ?? state.encrypted_key;
  if (typeof encodedMasterKey !== 'string') throw new Error('Signal Local State does not contain an OSCrypt key');

  const protectedBlob = Buffer.from(encodedMasterKey, 'base64');
  const protectedMasterKey = protectedBlob.subarray(0, DPAPI_MARKER.length).equals(DPAPI_MARKER)
    ? protectedBlob.subarray(DPAPI_MARKER.length)
    : protectedBlob;
  let masterKey: Buffer | undefined;
  const encrypted = Buffer.from(config.encryptedKey, 'hex');
  let plaintext: Buffer | undefined;
  try {
    masterKey = dpapiUnprotect(protectedMasterKey);
    if (masterKey.length !== 32) throw new Error('Recovered OSCrypt master key has an unexpected length');

    if (encrypted.length <= 31) throw new Error('Signal encryptedKey is malformed');
    const version = encrypted.subarray(0, 3).toString('latin1');
    if (version !== 'v10' && version !== 'v11') throw new Error(`Unsupported Signal encryptedKey version: ${version}`);

    const nonce = encrypted.subarray(3, 15);
    const tag = encrypted.subarray(-16);
    const ciphertext = encrypted.subarray(15, -16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return validateKey(plaintext.toString('utf8'));
  } finally {
    masterKey?.fill(0);
    plaintext?.fill(0);
    encrypted.fill(0);
    protectedBlob.fill(0);
  }
}

export function resolveSignalKey(explicitKey: string | undefined, configPath: string, localStatePath: string): string {
  return explicitKey ? validateKey(explicitKey) : recoverSignalKey(configPath, localStatePath);
}
