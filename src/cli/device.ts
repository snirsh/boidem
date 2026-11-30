import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { DEVICE_ID, deriveDeviceKey, parseMasterKey } from '../auth/token.js';
import { configDir, encodeDeviceKey, writePrivateFile } from './config.js';
import { CliError, type Io } from './io.js';

export async function keygen(
  io: Io,
  deviceId: string,
  { name, force }: { name: string | undefined; force: boolean },
): Promise<void> {
  if (!DEVICE_ID.test(deviceId)) throw new CliError(`device id ${JSON.stringify(deviceId)} must match ${DEVICE_ID}`, 2);
  const path = join(configDir(io.env), 'device.json');
  if (!force && existsSync(path)) throw new CliError(`${path} already exists; pass --force to replace it`);
  const masterKey = parseMasterKey(await readSecret(io));
  if (!masterKey) throw new CliError('UPLOAD_HMAC_KEY must be base64 of at least 32 bytes');
  const deviceKey = encodeDeviceKey(deriveDeviceKey(masterKey, deviceId));
  await writePrivateFile(path, `${JSON.stringify({ deviceId, deviceKey })}\n`, { overwrite: force });
  io.stderr.write(`wrote ${path}. Add this entry to devices.json in R2:\n`);
  const entry = { [deviceId]: { name: name ?? deviceId, createdAt: new Date().toISOString(), revoked: false } };
  io.stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
}

async function readSecret(io: Io): Promise<string> {
  const { stdin, stderr } = io;
  if (!stdin.isTTY || !stdin.setRawMode) return (await text(stdin)).trim();
  stderr.write('UPLOAD_HMAC_KEY (input hidden): ');
  stdin.setRawMode(true);
  try {
    let value = '';
    for await (const chunk of stdin) {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') return value;
        if (ch === '\u0003' || ch === '\u0004') throw new CliError('cancelled');
        value = ch === '\u007f' || ch === '\b' ? value.slice(0, -1) : value + ch;
      }
    }
    return value;
  } finally {
    stdin.setRawMode(false);
    stderr.write('\n');
  }
}
