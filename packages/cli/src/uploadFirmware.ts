import { type APIClient, type APIMCUParams, type FlashSection } from '@wokwi/client';
import { readFileSync } from 'fs';
import { basename, dirname, resolve } from 'path';
import { type IESP32FlasherJSON } from './esp/flasherArgs.js';

type FirmwareParams = Pick<APIMCUParams, 'firmware' | 'flashSize'>;

export async function uploadESP32Firmware(
  client: APIClient,
  firmwarePath: string,
  prefix = '',
): Promise<FirmwareParams> {
  const flasherArgs = JSON.parse(readFileSync(firmwarePath, 'utf-8')) as IESP32FlasherJSON;
  if (!('flash_files' in flasherArgs)) {
    throw new Error('flash_files is not defined in flasher_args.json');
  }

  const flashSections: FlashSection[] = [];
  for (const [offset, file] of Object.entries(flasherArgs.flash_files)) {
    const offsetNum = parseInt(offset, 16);
    if (isNaN(offsetNum)) {
      throw new Error(`Invalid offset in flasher_args.json flash_files: ${offset}`);
    }

    const data = new Uint8Array(readFileSync(resolve(dirname(firmwarePath), file)));
    const fileName = `${prefix}flash-${offset}.bin`;
    await client.fileUpload(fileName, data);
    flashSections.push({ offset: offsetNum, file: fileName });
  }

  return {
    firmware: flashSections,
    flashSize: flasherArgs.flash_settings?.flash_size,
  };
}

/**
 * Uploads the ELF that provides debug symbols. `--elf` doubles as the firmware path, so it is often
 * a .bin or .uf2 with no symbols to offer; those are skipped. Returns the uploaded file name.
 * `prefix` keeps each board's uploads apart, as the server keeps every file for the session.
 */
export async function uploadELF(client: APIClient, elfPath: string, prefix = '') {
  const elf = new Uint8Array(readFileSync(elfPath));
  const isELF = elf[0] === 0x7f && elf[1] === 0x45 && elf[2] === 0x4c && elf[3] === 0x46;
  if (!isELF) {
    return undefined;
  }
  const name = `${prefix}firmware.elf`;
  await client.fileUpload(name, elf);
  return name;
}

export async function uploadFirmware(
  client: APIClient,
  firmwarePath: string,
  prefix = '',
): Promise<FirmwareParams> {
  if (basename(firmwarePath) === 'flasher_args.json') {
    return await uploadESP32Firmware(client, firmwarePath, prefix);
  }

  const extension = firmwarePath.split('.').pop();
  const firmwareName = `${prefix}firmware.${extension}`;
  await client.fileUpload(firmwareName, new Uint8Array(readFileSync(firmwarePath)));
  return { firmware: firmwareName };
}
