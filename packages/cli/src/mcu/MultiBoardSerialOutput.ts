const newline = 0x0a;

/** How long other boards' lines wait for the primary to finish its line */
export const heldLinesTimeoutMs = 200;

/**
 * The serial output of every board on one stream: the primary's bytes as they come, the other
 * boards' as whole lines prefixed with `[<part>] `. Those lines wait while the primary is in the
 * middle of a line, until it ends the line or `heldLinesTimeoutMs` passes.
 */
export class MultiBoardSerialOutput {
  private readonly partials = new Map<string, Buffer>();
  private held: Buffer[] = [];
  private primaryMidLine = false;
  private timer?: NodeJS.Timeout;

  constructor(private readonly output: NodeJS.WritableStream) {}

  writePrimary(bytes: number[]) {
    if (!bytes.length) {
      return;
    }
    this.output.write(new Uint8Array(bytes));
    this.primaryMidLine = bytes[bytes.length - 1] !== newline;
    if (!this.primaryMidLine) {
      this.release();
    }
  }

  writeOtherBoard(part: string, bytes: number[]) {
    let data = Buffer.concat([this.partials.get(part) ?? Buffer.alloc(0), Buffer.from(bytes)]);
    for (let end = data.indexOf(newline); end >= 0; end = data.indexOf(newline)) {
      this.writeLine(part, data.subarray(0, end + 1));
      data = data.subarray(end + 1);
    }
    this.partials.set(part, data);
  }

  /** Writes the unfinished lines of the other boards and every held line */
  flush() {
    for (const [part, partial] of this.partials) {
      if (partial.length) {
        this.writeLine(part, Buffer.concat([partial, Buffer.from([newline])]));
      }
    }
    this.partials.clear();
    this.releaseMidLine();
  }

  private writeLine(part: string, line: Buffer) {
    const prefixed = Buffer.concat([Buffer.from(`[${part}] `), line]);
    if (!this.primaryMidLine) {
      this.output.write(prefixed);
      return;
    }
    this.held.push(prefixed);
    this.timer ??= setTimeout(() => this.releaseMidLine(), heldLinesTimeoutMs).unref();
  }

  /** Releases the held lines on a line of their own, though the primary has not ended its line */
  private releaseMidLine() {
    if (this.held.length) {
      this.output.write('\n');
      this.primaryMidLine = false;
    }
    this.release();
  }

  private release() {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const line of this.held) {
      this.output.write(line);
    }
    this.held = [];
  }
}
