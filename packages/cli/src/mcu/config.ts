import { join } from 'path';
import type { WokwiTOMLMCU } from '../WokwiConfig.js';
import { parsePartPath } from '../sdcard/config.js';

/** `[wokwi]` keys that describe a single board, so they move into `[[mcu]]` entries */
const boardKeys = ['firmware', 'elf', 'gdbServerPort', 'rfc2217ServerPort'];
const mcuKeys = ['part', ...boardKeys];
const uniqueKeys = ['part', 'gdbServerPort', 'rfc2217ServerPort'];

/** Validates the `[[mcu]]` entries of wokwi.toml and returns its warnings */
export function validateMCUConfig(wokwi: Record<string, unknown>, mcu: unknown) {
  if (
    !Array.isArray(mcu) ||
    !mcu.length ||
    mcu.some((entry) => entry == null || typeof entry !== 'object' || Array.isArray(entry))
  ) {
    throw new Error('`mcu` must be an array of tables: use [[mcu]]');
  }
  const entries = mcu as Record<string, unknown>[];
  const warnings: string[] = [];
  entries.forEach((entry, index) => {
    const where = `[[mcu]] #${index + 1}`;
    for (const key of ['part', 'firmware']) {
      if (entry[key] == null) {
        throw new Error(`${where}: missing \`${key}\``);
      }
      if (typeof entry[key] !== 'string') {
        throw new Error(`${where}: \`${key}\` must be a string`);
      }
    }
    if (entry.elf != null && typeof entry.elf !== 'string') {
      throw new Error(`${where}: \`elf\` must be a string`);
    }
    for (const key of uniqueKeys) {
      const first = entries.findIndex((other) => other[key] === entry[key]);
      if (entry[key] != null && first < index) {
        throw new Error(
          `${where}: \`${key} = ${JSON.stringify(entry[key])}\` is already used by [[mcu]] #${first + 1}`,
        );
      }
    }
    for (const key of Object.keys(entry).filter((key) => !mcuKeys.includes(key))) {
      warnings.push(`${where}: unknown key \`${key}\``);
    }
    if (entry.gdbServerPort != null && entry.elf == null) {
      warnings.push(
        `${where}: \`gdbServerPort\` is set but \`elf\` is missing, so gdb has no symbols`,
      );
    }
  });
  const misplaced = boardKeys.find((key) => wokwi[key] != null);
  if (misplaced) {
    throw new Error(
      `\`${misplaced}\` in [wokwi] cannot be used with [[mcu]]: move it into the [[mcu]] entry for ${entries[0].part as string}`,
    );
  }
  return warnings;
}

export interface MCUFlags {
  /** `--elf` values: `<path>` or `<part>=<path>` */
  elf: string[];
  /** `--gdb-server-port`, for the primary */
  gdbServerPort?: number;
}

/**
 * The `[[mcu]]` boards with absolute paths, the primary first, or undefined for a single-board
 * wokwi.toml. Flags take precedence: `--elf <part>=<path>` replaces that board's firmware and ELF,
 * as a bare `--elf` does for a single board, and `--gdb-server-port` sets the primary's port.
 */
export function resolveMCUs(rootDir: string, mcu: WokwiTOMLMCU[] | undefined, flags: MCUFlags) {
  const elfFlags = flags.elf.map(parsePartPath);
  if (!mcu) {
    if (elfFlags.some(({ part }) => part != null)) {
      throw new Error('--elf <part>=<path> needs [[mcu]] entries in wokwi.toml');
    }
    return undefined;
  }
  const mcuParts = mcu.map((entry) => entry.part);
  const elfByPart = new Map<string, string>();
  for (const { part, path } of elfFlags) {
    if (part == null) {
      throw new Error('wokwi.toml has [[mcu]] entries: use --elf <part>=<path>');
    }
    requireMCUPart(mcuParts, part, '--elf');
    elfByPart.set(part, path);
  }
  return mcu.map((entry, index): WokwiTOMLMCU => {
    const elf = elfByPart.get(entry.part);
    return {
      ...entry,
      firmware: elf ?? join(rootDir, entry.firmware),
      elf: elf ?? (entry.elf != null ? join(rootDir, entry.elf) : undefined),
      gdbServerPort:
        index === 0 ? (flags.gdbServerPort ?? entry.gdbServerPort) : entry.gdbServerPort,
    };
  });
}

/**
 * Throws unless `part` is one of `mcuParts`, the `[[mcu]]` part ids (empty for a single-board
 * wokwi.toml). `setting` names the flag or key that gave `part`, for the message.
 */
export function requireMCUPart(mcuParts: string[], part: string, setting: string) {
  if (!mcuParts.length) {
    throw new Error(`${setting} needs [[mcu]] entries in wokwi.toml`);
  }
  if (!mcuParts.includes(part)) {
    throw new Error(
      `${setting}: no [[mcu]] entry for part ${part}; the boards are ${mcuParts.join(', ')}`,
    );
  }
}
