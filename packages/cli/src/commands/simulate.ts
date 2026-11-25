import {
  APIClient,
  type APIEvent,
  type APIHello,
  type ChipsLogPayload,
  type GDBDataPayload,
  type SerialMonitorDataPayload,
} from '@wokwi/client';
import { DiagramLinter } from '@wokwi/diagram-lint';
import { RFC2217Server } from '@wokwi/rfc2217';
import chalkTemplate from 'chalk-template';
import type { Command } from 'commander';
import { createWriteStream, existsSync, readFileSync, writeFileSync } from 'fs';
import path, { join } from 'path';
import YAML from 'yaml';
import { ExitCodeError } from '../ExitCodeError.js';
import { ExpectEngine } from '../ExpectEngine.js';
import { SimulationInterruptedError } from '../SimulationInterruptedError.js';
import { SimulationTimeoutError } from '../SimulationTimeoutError.js';
import { TestScenario } from '../TestScenario.js';
import { parseConfig } from '../config.js';
import { DEFAULT_SERVER } from '../constants.js';
import { EspIdfBacktraceDecoder } from '../esp/backtraceDecoder.js';
import { idfProjectConfig } from '../esp/idfProjectConfig.js';
import { type ESPIDFProjectDescription } from '../esp/projectDescription.js';
import { GDBServer } from '../gdb/GDBServer.js';
import { HeapMonitor } from '../heapMonitor.js';
import { displayLintResults } from '../lint/index.js';
import { loadChips } from '../loadChips.js';
import { readVersion } from '../readVersion.js';
import { DelayCommand } from '../scenario/DelayCommand.js';
import { ExpectChipOutputCommand } from '../scenario/ExpectChipOutputCommand.js';
import { ExpectPinCommand } from '../scenario/ExpectPinCommand.js';
import { SetControlCommand } from '../scenario/SetControlCommand.js';
import { TakeScreenshotCommand } from '../scenario/TakeScreenshotCommand.js';
import { TouchCommand } from '../scenario/TouchCommand.js';
import { TouchMoveCommand } from '../scenario/TouchMoveCommand.js';
import { TouchPressCommand } from '../scenario/TouchPressCommand.js';
import { TouchReleaseCommand } from '../scenario/TouchReleaseCommand.js';
import { WaitSerialCommand } from '../scenario/WaitSerialCommand.js';
import { WriteSerialCommand } from '../scenario/WriteSerialCommand.js';
import { resolveSDCards, type SDCardSource } from '../sdcard/config.js';
import { uploadSDCards, writeBackSDCards } from '../sdcard/upload.js';
import { WebSocketTransport } from '../transport/WebSocketTransport.js';
import { uploadELF, uploadFirmware } from '../uploadFirmware.js';
import { checkForCommandTypo } from '../utils/didYouMean.js';
import { createSerialMonitorWritable } from '../utils/serialMonitorWritable.js';
import { terminationSignal } from '../utils/terminationSignal.js';
import { requireToken } from '../utils/token.js';

const millis = 1_000_000;

interface SimulateOptions {
  timeout?: string;
  expectText?: string;
  failText?: string;
  elf?: string;
  gdbServerPort?: string;
  diagramFile?: string;
  interactive?: boolean;
  scenario?: string;
  serialLogFile?: string;
  screenshotPart?: string;
  screenshotTime?: string;
  screenshotFile?: string;
  timeoutExitCode?: string;
  quiet?: boolean;
  vcdFile?: string;
  coverageFile?: string;
  heapInterval?: string;
  heapMinFree?: string;
  heapCsv?: string;
  sdcard?: string[] | false;
  sdcardSize?: string;
  sdcardWriteback?: boolean;
  sdcardOut?: string[];
}

function collect(value: string, previous: string[] | false) {
  return [...(previous || []), value];
}

export function simulateCommand(program: Command): void {
  program
    .argument('[path]', 'Path to project directory', '.')
    .option('--timeout <ms>', 'Timeout in milliseconds', '30000')
    .option('--expect-text <string>', 'Expect text in serial output')
    .option('--fail-text <string>', 'Fail if text found in serial output')
    .option('--elf <path>', 'ELF file to simulate')
    .option(
      '-g, --gdb-server-port <port>',
      'Listen for gdb on this port and start the simulation paused (default: read from wokwi.toml)',
    )
    .option('--diagram-file <path>', 'Path to diagram.json')
    .option('--interactive', 'Redirect stdin to serial')
    .option('--scenario <path>', 'Scenario YAML file')
    .option('--serial-log-file <path>', 'Log serial output to file')
    .option('--screenshot-part <id>', 'Part ID for screenshot')
    .option('--screenshot-time <ms>', 'Screenshot time in milliseconds')
    .option('--screenshot-file <path>', 'Screenshot output file', 'screenshot.png')
    .option('--timeout-exit-code <code>', 'Exit code on timeout', '42')
    .option('-q, --quiet', 'Suppress status messages')
    .option('--vcd-file <path>', 'Output path for VCD (logic analyzer) file')
    .option(
      '--coverage-file <path>',
      'Collect instruction coverage and write it as JSON (ESP32 family)',
    )
    .option(
      '--heap-interval <ms>',
      'Sample the ESP-IDF heap every <ms> of simulated time (needs the ELF; default 1000)',
    )
    .option('--heap-min-free <bytes>', 'Fail when the ESP-IDF free heap drops below <bytes>')
    .option('--heap-csv <path>', 'Write the ESP-IDF heap samples to a CSV file')
    .option(
      '--sdcard <path>',
      'SD card contents: a folder or a raw .img file (use <part>=<path> for a specific card; repeatable)',
      collect,
      [],
    )
    .option('--sdcard-size <size>', 'SD card capacity, e.g. 32M (default 8M)')
    .option('--sdcard-writeback', 'Write the SD card contents back to the source when done')
    .option(
      '--sdcard-out <path>',
      'Write the final SD card contents here (.img for an image, otherwise a folder; implies write-back)',
      collect,
      [],
    )
    .option('--no-sdcard', 'Run with an empty SD card, ignoring wokwi.toml and the sdcard/ folder')
    .action((projectPath: string, options: SimulateOptions, command: Command) => {
      return runSimulation(projectPath, options, command);
    });
}

async function runSimulation(projectPath: string, options: SimulateOptions, command: Command) {
  // Check if the path argument looks like a typo of a known command
  const knownCommands = command.commands.map((c) => c.name());
  const suggestedCommand = checkForCommandTypo(projectPath, knownCommands);
  if (suggestedCommand && !existsSync(projectPath)) {
    console.error(`error: unknown command '${projectPath}'`);
    console.error(`\nDid you mean '${suggestedCommand}'?\n`);
    console.error(`Run 'wokwi-cli --help' for available commands.`);
    process.exit(1);
  }

  const { sha, version } = readVersion();

  const quiet = options.quiet;
  const elf = options.elf;
  const expectText = options.expectText;
  const failText = options.failText;
  const interactive = options.interactive;
  const diagramFile = options.diagramFile;
  const serialLogFile = options.serialLogFile;
  const scenarioFile = options.scenario;
  const timeout = parseInt(options.timeout ?? '30000', 10);
  const screenshotPart = options.screenshotPart;
  const screenshotTime = options.screenshotTime ? parseInt(options.screenshotTime, 10) : undefined;
  const screenshotFile = options.screenshotFile ?? 'screenshot.png';
  const timeoutExitCode = parseInt(options.timeoutExitCode ?? '42', 10);
  const timeoutNanos = timeout * millis;
  const vcdFile = options.vcdFile;
  let coverageFile = options.coverageFile;
  let heapMonitor =
    options.heapInterval != null || options.heapMinFree != null || options.heapCsv != null
      ? new HeapMonitor({
          intervalNanos: parseInt(options.heapInterval ?? '1000', 10) * millis,
          minFree: options.heapMinFree != null ? parseInt(options.heapMinFree, 10) : undefined,
          csvFile: options.heapCsv,
          quiet: !!quiet,
        })
      : undefined;

  const token = requireToken();

  const rootDir = projectPath;
  const configPath = path.join(rootDir, 'wokwi.toml');
  const diagramFilePath = path.resolve(rootDir, diagramFile ?? 'diagram.json');
  const espIdfFlasherArgsPath = path.resolve(rootDir, 'build/flasher_args.json');
  const espIdfProjectDescriptionPath = path.resolve(rootDir, 'build/project_description.json');
  const isIDFProject =
    existsSync(espIdfFlasherArgsPath) && existsSync(espIdfProjectDescriptionPath);
  const idfProjectDescription =
    isIDFProject && process.env.ESP_MONITOR_DECODE !== '0'
      ? (JSON.parse(readFileSync(espIdfProjectDescriptionPath, 'utf8')) as ESPIDFProjectDescription)
      : undefined;
  let configExists = existsSync(configPath);
  let diagramExists = existsSync(diagramFilePath);

  if (isIDFProject) {
    if (!quiet) {
      console.log(`Detected IDF project in ${rootDir}`);
    }
    if (
      !idfProjectConfig({
        rootDir,
        configPath,
        diagramFilePath,
        projectDescriptionPath: espIdfProjectDescriptionPath,
        createConfig: !configExists,
        createDiagram: !diagramExists,
        quiet,
      })
    ) {
      process.exit(1);
    }
    configExists = true;
    diagramExists = true;
  }

  if (!elf && !configExists) {
    console.error(
      chalkTemplate`{red Error:} {yellow wokwi.toml} not found in {yellow ${path.resolve(
        rootDir,
      )}}.`,
    );
    console.error(
      chalkTemplate`Run \`{green wokwi-cli init}\` to automatically create a {yellow wokwi.toml} file.`,
    );
    process.exit(1);
  }

  if (!existsSync(diagramFilePath)) {
    console.error(
      chalkTemplate`{red Error:} {yellow diagram.json} not found in {yellow ${diagramFilePath}}.`,
    );
    console.error(
      chalkTemplate`Run \`{green wokwi-cli init}\` to automatically create a {yellow diagram.json} file.`,
    );
    process.exit(1);
  }

  let firmwarePath;
  let elfPath;
  let config;

  if (configExists) {
    const configData = readFileSync(configPath, 'utf8');
    config = await parseConfig(configData, rootDir);

    firmwarePath = elf ?? join(rootDir, config.wokwi.firmware);
    const configElfPath = config.wokwi.elf ? join(rootDir, config.wokwi.elf) : undefined;
    elfPath = elf ?? configElfPath;
  } else if (elf) {
    firmwarePath = elf;
    elfPath = elf;
  } else {
    throw new Error('Internal error: neither elf nor config exists');
  }

  if (!existsSync(firmwarePath)) {
    const fullPath = path.resolve(firmwarePath);
    console.error(
      chalkTemplate`{red Error:} {yellow firmware file} not found: {yellow ${fullPath}}.`,
    );
    console.error(
      chalkTemplate`Please check the {yellow firmware} path in your {yellow wokwi.toml} configuration file.`,
    );
    process.exit(1);
  }

  if (elfPath != null && !existsSync(elfPath)) {
    const fullPath = path.resolve(elfPath);
    console.error(chalkTemplate`{red Error:} ELF file not found: {yellow ${fullPath}}.`);
    console.error(
      chalkTemplate`Please check the {yellow elf} path in your {yellow wokwi.toml} configuration file.`,
    );
    process.exit(1);
  }
  if (heapMonitor && elfPath == null) {
    console.error(
      chalkTemplate`{red Error:} heap monitoring needs the firmware ELF: set {yellow elf} in {yellow wokwi.toml} or pass {yellow --elf}.`,
    );
    process.exit(1);
  }

  const diagram = readFileSync(diagramFilePath, 'utf8');

  // Lint the diagram before simulation
  const linter = new DiagramLinter();
  const lintResult = linter.lintJSON(diagram);

  if (lintResult.stats.errors > 0 || lintResult.stats.warnings > 0) {
    if (!quiet) {
      console.error(chalkTemplate`{cyan Diagram issues} in {yellow ${diagramFilePath}}:`);
    }
    displayLintResults(lintResult, { quiet });
  }

  const rfc2217ServerPort = config?.wokwi.rfc2217ServerPort;
  const gdbServerPort = options.gdbServerPort
    ? parseInt(options.gdbServerPort, 10)
    : config?.wokwi.gdbServerPort;
  const chips = loadChips(config?.chip ?? [], rootDir);

  let sdcards: SDCardSource[];
  try {
    sdcards = resolveSDCards({
      rootDir,
      cwd: process.cwd(),
      config: config?.sdcard,
      flags: {
        sdcard: options.sdcard,
        sdcardSize: options.sdcardSize,
        sdcardWriteback: options.sdcardWriteback,
        sdcardOut: options.sdcardOut,
      },
    });
  } catch (err) {
    console.error(chalkTemplate`{red Error:} ${(err as Error).message}`);
    process.exit(1);
  }

  const resolvedScenarioFile = scenarioFile ? path.resolve(rootDir, scenarioFile) : null;
  if (resolvedScenarioFile && !existsSync(resolvedScenarioFile)) {
    const fullPath = path.resolve(resolvedScenarioFile);
    console.error(chalkTemplate`{red Error:} scenario file not found: {yellow ${fullPath}}.`);
    process.exit(1);
  }

  const expectEngine = new ExpectEngine();

  let scenario: TestScenario | undefined;
  if (resolvedScenarioFile) {
    scenario = new TestScenario(YAML.parse(readFileSync(resolvedScenarioFile, 'utf-8')));
    scenario.registerCommands({
      delay: new DelayCommand(),
      'expect-chip-output': new ExpectChipOutputCommand(),
      'expect-pin': new ExpectPinCommand(),
      'set-control': new SetControlCommand(),
      'wait-serial': new WaitSerialCommand(),
      'write-serial': new WriteSerialCommand(),
      'take-screenshot': new TakeScreenshotCommand(path.dirname(resolvedScenarioFile)),
      touch: new TouchCommand(),
      'touch-press': new TouchPressCommand(),
      'touch-release': new TouchReleaseCommand(),
      'touch-move': new TouchMoveCommand(),
    });
    scenario.validate();
  }

  const serialLogStream = serialLogFile ? createWriteStream(serialLogFile) : null;

  const transport = new WebSocketTransport(token, DEFAULT_SERVER, version, sha);
  const client = new APIClient(transport);
  const hello = new Promise<APIHello>((resolve) => {
    client.onConnected = (message) => {
      if (!quiet) {
        console.log(`Connected to Wokwi Simulation API ${message.appVersion}`);
      }
      resolve(message);
    };
  });
  client.onError = (error) => {
    console.error('API Error:', error.message);
    process.exit(1);
  };

  let rfc2217Server: RFC2217Server | undefined;
  let gdbServer: GDBServer | undefined;
  let simulationStarted = false;

  try {
    await client.connected;
    await client.fileUpload('diagram.json', diagram);
    const firmwareParams = await uploadFirmware(client, firmwarePath);
    const elfName = elfPath != null ? await uploadELF(client, elfPath) : undefined;
    const monitorToolPrefix = idfProjectDescription?.monitor_toolprefix;
    const backtraceDecoder =
      monitorToolPrefix && elfPath && elfName
        ? new EspIdfBacktraceDecoder(`${monitorToolPrefix}addr2line`, path.resolve(elfPath))
        : undefined;

    for (const chip of chips) {
      await client.fileUpload(`${chip.name}.chip.json`, readFileSync(chip.jsonPath, 'utf-8'));
      await client.fileUpload(
        `${chip.name}.chip.wasm`,
        new Uint8Array(readFileSync(chip.wasmPath)),
      );
    }

    const sdcardUpload = await uploadSDCards(client, sdcards, process.cwd());
    if (!quiet) {
      for (const line of sdcardUpload.summary) {
        console.log(line);
      }
    }

    const promises = [];

    if (expectText) {
      promises.push(
        expectEngine.waitForMatch(expectText).then(() => {
          if (!quiet) {
            console.log(chalkTemplate`\n\nExpected text found: {green "${expectText}"}`);
            console.log('TEST PASSED.');
          }
        }),
      );
    }
    if (failText) {
      const failTextFound = expectEngine.waitForMatch(failText).then(() => {
        console.error(
          chalkTemplate`\n\n{red Error:} Unexpected text found: {yellow "${failText}"}`,
        );
        console.error('TEST FAILED.');
        throw new ExitCodeError(1, `unexpected text found: ${failText}`);
      });
      // the text can show up before the race below subscribes, and an unhandled rejection
      // crashes the process; the race still receives the error
      failTextFound.catch(() => {});
      promises.push(failTextFound);
    }

    let screenshotPromise = Promise.resolve();
    if (screenshotPart != null && screenshotTime != null) {
      if (timeout && screenshotTime > timeout) {
        console.error(
          chalkTemplate`{red Error:} Screenshot time (${screenshotTime}ms) can't be greater than the timeout (${timeout}ms).`,
        );
        process.exit(1);
      }
      screenshotPromise = client.atNanos(screenshotTime * millis).then(async () => {
        try {
          const result = await client.framebufferRead(screenshotPart);
          writeFileSync(screenshotFile, result.png, 'base64');
          await client.simResume();
        } catch (err) {
          console.error('Error taking screenshot:', (err as Error).toString());
          throw err;
        }
      });
    }

    if (!quiet) {
      console.log('Starting simulation...');
    }

    await client.serialMonitorListen();

    const serverFeatures = (await hello).features ?? [];
    const gdbPort = serverFeatures.includes('gdb') ? gdbServerPort : undefined;
    if (gdbServerPort != null && gdbPort == null) {
      console.warn(
        chalkTemplate`{yellow Warning:} this simulation server does not support gdb debugging, ignoring gdbServerPort`,
      );
    }
    if (coverageFile && !serverFeatures.includes('coverage')) {
      console.warn(
        chalkTemplate`{yellow Warning:} this simulation server does not support coverage, ignoring --coverage-file`,
      );
      coverageFile = undefined;
    }
    if (heapMonitor && !serverFeatures.includes('heap')) {
      console.warn(
        chalkTemplate`{yellow Warning:} this simulation server does not support heap monitoring, ignoring the --heap options`,
      );
      heapMonitor = undefined;
    }

    if (rfc2217ServerPort) {
      rfc2217Server = new RFC2217Server();
      rfc2217Server.on('error', (err) => {
        console.error(`RFC 2217 server error: ${err}`);
      });
      rfc2217Server.on('connected', () => {
        if (!quiet) {
          console.log('RFC 2217 client connected');
        }
      });
      rfc2217Server.on('data', (data) => {
        void client.serialMonitorWrite(data);
      });
      rfc2217Server.listen(rfc2217ServerPort);
      if (!quiet) {
        console.log(`RFC 2217 server listening on port ${rfc2217ServerPort}`);
      }
    }

    client.listen('serial-monitor:data', (event: APIEvent<SerialMonitorDataPayload>) => {
      let { bytes } = event.payload;
      bytes = scenario?.processSerialBytes(bytes) ?? bytes;
      const serialBytes = new Uint8Array(bytes);
      backtraceDecoder?.write(serialBytes);
      process.stdout.write(serialBytes);

      serialLogStream?.write(Buffer.from(bytes));
      expectEngine.feed(bytes);

      if (rfc2217Server) {
        for (const byte of bytes) {
          rfc2217Server.write(byte);
        }
      }
    });

    client.listen('chips:log', (event: APIEvent<ChipsLogPayload>) => {
      const { message, chip } = event.payload;
      console.log(chalkTemplate`[{magenta ${chip}}] ${message}`);
    });

    if (timeoutNanos) {
      promises.push(
        client.atNanos(timeoutNanos).then(async () => {
          await screenshotPromise; // wait for the screenshot to be saved, if any
          console.error(chalkTemplate`\n{red Timeout}: simulation did not finish in ${timeout}ms`);
          throw new SimulationTimeoutError(
            timeoutExitCode,
            `simulation did not finish in ${timeout}ms`,
          );
        }),
      );
    }

    const { warnings = [] } = await client.simStart({
      ...firmwareParams,
      elf: elfName,
      chips: chips.map((chip) => chip.name),
      // paused until the heap monitor is armed, so its samples fall on whole intervals
      pause: scenario != null || gdbPort != null || heapMonitor != null,
      sdcards: sdcardUpload.params.length ? sdcardUpload.params : undefined,
      coverage: coverageFile != null,
    });
    simulationStarted = true;
    if (heapMonitor) {
      promises.push(
        heapMonitor.run(client).catch((err: Error) => {
          console.error(chalkTemplate`\n\n{red Error:} ${err.message}`);
          console.error('TEST FAILED.');
          throw new ExitCodeError(1, err.message);
        }),
      );
    }
    for (const warning of warnings) {
      console.warn(chalkTemplate`{yellow Warning:} ${warning}`);
    }

    if (gdbPort != null) {
      const server = new GDBServer();
      gdbServer = server;
      const report = (promise: Promise<unknown>) => {
        promise.catch((err: Error) => console.error(`GDB: ${err.message}`));
      };
      server.on('error', (err) => {
        console.error(`GDB server error: ${err}`);
      });
      server.on('connected', () => {
        if (!quiet) {
          console.log('GDB client connected');
        }
        report(client.gdbListen());
      });
      server.on('data', (bytes) => {
        report(client.gdbWrite(bytes));
      });
      server.on('disconnected', () => {
        report(client.gdbClose());
      });
      client.listen('gdb:data', (event: APIEvent<GDBDataPayload>) => {
        server.write(Uint8Array.from(event.payload.bytes));
      });
      server.listen(gdbPort);
      if (!quiet) {
        console.log(
          `GDB server listening on port ${gdbPort}. Simulation is paused until gdb connects: target remote localhost:${gdbPort}`,
        );
      }
    }

    if (interactive) {
      process.stdin.pipe(await createSerialMonitorWritable(client));
    }

    if (scenario != null) {
      promises.push(scenario.start(client));
    } else if (gdbPort == null) {
      await client.simResume();
    }

    // wait until the scenario finishes, a timeout occurs or the process is asked to stop; the
    // signal promise is created here because a rejection nobody awaits yet crashes the process
    await Promise.race([
      ...promises,
      terminationSignal().then((signal) => {
        console.error(chalkTemplate`\n{yellow ${signal}}: stopping the simulation`);
        throw new SimulationInterruptedError(signal);
      }),
    ]);
    // wait for the screenshot to be saved, if any
    await screenshotPromise;
  } finally {
    // Write the SD card contents back, if requested
    if (simulationStarted && sdcards.some((source) => source.writeback)) {
      try {
        await client.simPause();
        const summary = await writeBackSDCards(client, sdcards, process.cwd());
        if (!quiet) {
          console.log(summary.join('\n'));
        }
      } catch (err) {
        console.error(
          chalkTemplate`{red Error:} SD card write-back failed: ${(err as Error).message}`,
        );
      }
    }

    // Export instruction coverage if requested
    if (coverageFile && simulationStarted) {
      try {
        const result = await client.readCoverage();
        writeFileSync(coverageFile, JSON.stringify(result));
        if (!quiet) {
          const { addresses, instructions } = result.stats;
          console.log(
            `Coverage written to: ${coverageFile} (${addresses} addresses, ${instructions} instructions)`,
          );
        }
      } catch (err) {
        console.error('Error exporting coverage:', (err as Error).message);
      }
    }

    // Export VCD if requested
    if (vcdFile) {
      try {
        const result = await client.readVCD();
        if (result.sampleCount > 0) {
          writeFileSync(vcdFile, result.vcd);
          if (!quiet) {
            console.log(`VCD file written to: ${vcdFile}`);
          }
        } else if (!quiet) {
          console.log('No logic analyzer data to export');
        }
      } catch (err) {
        console.error('Error exporting VCD:', (err as Error).message);
      }
    }

    if (heapMonitor && !quiet) {
      console.log(heapMonitor.summary());
    }

    rfc2217Server?.dispose();
    gdbServer?.dispose();
    client.close();
  }
}
