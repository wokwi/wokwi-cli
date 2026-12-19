import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { heldLinesTimeoutMs, MultiBoardSerialOutput } from './MultiBoardSerialOutput.js';

describe('MultiBoardSerialOutput', () => {
  let chunks: Buffer[];
  let output: MultiBoardSerialOutput;
  const written = () => chunks.map((chunk) => chunk.toString());
  const text = (value: string) => Array.from(Buffer.from(value));

  beforeEach(() => {
    chunks = [];
    output = new MultiBoardSerialOutput({
      write: (chunk: Uint8Array | string) => chunks.push(Buffer.from(chunk)),
    } as unknown as NodeJS.WritableStream);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('writes the primary bytes as they come, untouched by other boards', () => {
    const primary = [0x00, 0xff, 0x0d, 0x6f, 0x6b];
    output.writeOtherBoard('esp2', text('one\n'));
    output.writePrimary(primary);
    output.writeOtherBoard('esp2', text('two\n'));
    output.writePrimary([0x0a]);

    const primaryWrites = chunks.filter((chunk) => !chunk.toString().startsWith('[esp2] '));
    expect(Buffer.concat(primaryWrites)).toEqual(Buffer.from([...primary, 0x0a]));
  });

  test('holds a line while the primary is mid-line, until its newline', () => {
    output.writePrimary(text('boot'));
    output.writeOtherBoard('esp2', text('one\ntw'));
    expect(written()).toEqual(['boot']);

    output.writePrimary(text('ed\n'));
    output.writeOtherBoard('esp2', text('o\n'));
    expect(written()).toEqual(['boot', 'ed\n', '[esp2] one\n', '[esp2] two\n']);
  });

  test('releases held lines on a line of their own once the timeout passes', () => {
    vi.useFakeTimers();
    output.writePrimary(text('login: '));
    output.writeOtherBoard('esp2', text('ready\n'));
    vi.advanceTimersByTime(heldLinesTimeoutMs - 1);
    expect(written()).toEqual(['login: ']);

    vi.advanceTimersByTime(1);
    expect(written()).toEqual(['login: ', '\n', '[esp2] ready\n']);
  });

  test('writes unfinished and held lines on flush', () => {
    output.writePrimary(text('boot'));
    output.writeOtherBoard('esp2', text('one\nthr'));
    output.flush();

    expect(written()).toEqual(['boot', '\n', '[esp2] one\n', '[esp2] thr\n']);
  });
});
