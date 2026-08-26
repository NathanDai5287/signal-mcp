import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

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
  const encoded = ciphertext.toString('base64');
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$bytes = [Convert]::FromBase64String('${encoded}')`,
    '$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($plain))',
  ].join('; ');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  return Buffer.from(output.trim(), 'base64');
}

export function recoverSignalKey(configPath: string, localStatePath: string): string {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { encryptedKey?: unknown };
  if (typeof config.encryptedKey !== 'string') throw new Error('Signal config does not contain encryptedKey');

  const state = JSON.parse(fs.readFileSync(localStatePath, 'utf8')) as {
    os_crypt?: { encrypted_key?: unknown };
    encrypted_key?: unknown;
  };
  const encodedMasterKey = state.os_crypt?.encrypted_key ?? state.encrypted_key;
  if (typeof encodedMasterKey !== 'string') throw new Error('Signal Local State does not contain an OSCrypt key');

  let protectedMasterKey = Buffer.from(encodedMasterKey, 'base64');
  if (protectedMasterKey.subarray(0, DPAPI_MARKER.length).equals(DPAPI_MARKER)) {
    protectedMasterKey = protectedMasterKey.subarray(DPAPI_MARKER.length);
  }
  const masterKey = dpapiUnprotect(protectedMasterKey);
  if (masterKey.length !== 32) throw new Error('Recovered OSCrypt master key has an unexpected length');

  const encrypted = Buffer.from(config.encryptedKey, 'hex');
  if (encrypted.length <= 31) throw new Error('Signal encryptedKey is malformed');
  const version = encrypted.subarray(0, 3).toString('latin1');
  if (version !== 'v10' && version !== 'v11') throw new Error(`Unsupported Signal encryptedKey version: ${version}`);

  const nonce = encrypted.subarray(3, 15);
  const tag = encrypted.subarray(-16);
  const ciphertext = encrypted.subarray(15, -16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
  decipher.setAuthTag(tag);
  return validateKey(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
}

export function resolveSignalKey(explicitKey: string | undefined, configPath: string, localStatePath: string): string {
  return explicitKey ? validateKey(explicitKey) : recoverSignalKey(configPath, localStatePath);
}
