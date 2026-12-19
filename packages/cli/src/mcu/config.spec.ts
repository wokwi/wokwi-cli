import { describe, expect, test } from 'vitest';
import { parseConfig } from '../config.js';
import { resolveMCUs } from './config.js';

const pair = `
[wokwi]
version = 1

[[mcu]]
part = 'esp1'
firmware = 'a/flasher_args.json'
elf = 'a/a.elf'
gdbServerPort = 3333

[[mcu]]
part = 'esp2'
firmware = 'b/flasher_args.json'
`;

async function configError(toml: string) {
  return await parseConfig(toml, '.').then(
    () => 'parsed',
    (err: Error) => err.message,
  );
}

describe('[[mcu]] in wokwi.toml', () => {
  test('reads the entries in file order', async () => {
    const { config, warnings } = await parseConfig(pair, '.');
    expect(config.mcu?.map(({ part }) => part)).toEqual(['esp1', 'esp2']);
    expect(warnings).toEqual([]);
  });

  test('rejects a board key left in [wokwi], naming the entry to move it into', async () => {
    expect(await configError(pair.replace('version = 1', "version = 1\nelf = 'x.elf'"))).toBe(
      'Error in wokwi.toml: `elf` in [wokwi] cannot be used with [[mcu]]: move it into the [[mcu]] entry for esp1',
    );
  });

  test('rejects a single [mcu] table', async () => {
    expect(await configError("[wokwi]\nversion = 1\n[mcu]\npart = 'esp1'\n")).toBe(
      'Error in wokwi.toml: `mcu` must be an array of tables: use [[mcu]]',
    );
  });

  test('rejects an entry without firmware', async () => {
    expect(await configError(pair.replace("firmware = 'b/flasher_args.json'", ''))).toBe(
      'Error in wokwi.toml: [[mcu]] #2: missing `firmware`',
    );
  });

  test('rejects a part listed twice', async () => {
    expect(await configError(pair.replace("part = 'esp2'", "part = 'esp1'"))).toBe(
      'Error in wokwi.toml: [[mcu]] #2: `part = "esp1"` is already used by [[mcu]] #1',
    );
  });

  test('warns about unknown keys and a gdb port without symbols', async () => {
    const { warnings } = await parseConfig(`${pair}gdbServerPort = 3334\nflashSize = '4MB'\n`, '.');
    expect(warnings).toEqual([
      '[[mcu]] #2: unknown key `flashSize`',
      '[[mcu]] #2: `gdbServerPort` is set but `elf` is missing, so gdb has no symbols',
    ]);
  });
});

describe('resolveMCUs', () => {
  const mcu = [
    { part: 'esp1', firmware: 'a/flasher_args.json', elf: 'a/a.elf', gdbServerPort: 3333 },
    { part: 'esp2', firmware: 'b/flasher_args.json' },
  ];

  test('flags replace a board firmware and ELF and the primary gdb port', () => {
    expect(resolveMCUs('/p', mcu, { elf: ['esp2=out/b.elf'], gdbServerPort: 4000 })).toEqual([
      { ...mcu[0], firmware: '/p/a/flasher_args.json', elf: '/p/a/a.elf', gdbServerPort: 4000 },
      { part: 'esp2', firmware: 'out/b.elf', elf: 'out/b.elf' },
    ]);
  });

  test('rejects a bare --elf', () => {
    expect(() => resolveMCUs('/p', mcu, { elf: ['b.elf'] })).toThrow(
      'wokwi.toml has [[mcu]] entries: use --elf <part>=<path>',
    );
  });

  test('rejects --elf for a part without an entry', () => {
    expect(() => resolveMCUs('/p', mcu, { elf: ['esp3=b.elf'] })).toThrow(
      '--elf: no [[mcu]] entry for part esp3; the boards are esp1, esp2',
    );
  });

  test('rejects --elf <part>=<path> for a single board', () => {
    expect(() => resolveMCUs('/p', undefined, { elf: ['esp2=b.elf'] })).toThrow(
      '--elf <part>=<path> needs [[mcu]] entries in wokwi.toml',
    );
  });
});
