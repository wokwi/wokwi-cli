import type { APIClient } from '@wokwi/client';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { uploadMCUs } from './upload.js';

describe('uploadMCUs', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'wokwi-mcus-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('uploads each board under names of its own', async () => {
    const flasherArgs = path.join(root, 'flasher_args.json');
    writeFileSync(flasherArgs, JSON.stringify({ flash_files: { '0x0': 'app.bin' } }));
    writeFileSync(path.join(root, 'app.bin'), new Uint8Array(4));
    const elf = path.join(root, 'app.elf');
    writeFileSync(elf, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
    const uploads: string[] = [];
    const client = {
      fileUpload: async (name: string) => {
        uploads.push(name);
      },
    } as unknown as APIClient;

    const params = await uploadMCUs(client, [
      { part: 'esp1', firmware: flasherArgs, elf },
      { part: 'esp2', firmware: flasherArgs },
    ]);

    expect(uploads).toEqual([
      'mcu/esp1/flash-0x0.bin',
      'mcu/esp1/firmware.elf',
      'mcu/esp2/flash-0x0.bin',
    ]);
    expect(params).toEqual([
      {
        part: 'esp1',
        firmware: [{ offset: 0, file: 'mcu/esp1/flash-0x0.bin' }],
        elf: 'mcu/esp1/firmware.elf',
      },
      { part: 'esp2', firmware: [{ offset: 0, file: 'mcu/esp2/flash-0x0.bin' }] },
    ]);
  });
});
