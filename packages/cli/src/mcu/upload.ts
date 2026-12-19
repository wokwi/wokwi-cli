import type { APIClient, APIMCUParams } from '@wokwi/client';
import type { WokwiTOMLMCU } from '../WokwiConfig.js';
import { uploadELF, uploadFirmware } from '../uploadFirmware.js';

/** Throws unless the server's hello `features` include multi-board simulations */
export function requireMultiMCUServer(features: string[]) {
  if (!features.includes('multi-mcu')) {
    throw new Error(
      'this simulation server does not support multi-board simulations ([[mcu]] in wokwi.toml)',
    );
  }
}

/** Uploads each board's firmware under `mcu/<part>/` and returns the `mcus` for `sim:start` */
export async function uploadMCUs(client: APIClient, mcus: WokwiTOMLMCU[]) {
  const params: APIMCUParams[] = [];
  for (const { part, firmware, elf } of mcus) {
    const prefix = `mcu/${part}/`;
    params.push({
      part,
      ...(await uploadFirmware(client, firmware, prefix)),
      elf: elf != null ? await uploadELF(client, elf, prefix) : undefined,
    });
  }
  return params;
}
