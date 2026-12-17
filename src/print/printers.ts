import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where receipt bytes go. Two kinds of receipt printer are supported, both
 * driven from the till server PC (browsers cannot talk to printers):
 *
 *  - a network printer that takes raw ESC/POS on TCP port 9100 (most Epson,
 *    Xprinter and Star models with an Ethernet port);
 *  - a printer installed in Windows (USB, or shared from another PC), sent the
 *    bytes RAW through the print spooler by scripts/windows/print-raw.ps1.
 *    RAW matters: printing through the driver would turn ESC/POS into text.
 *
 * A failure is an Error with a message a cashier can act on; nothing here ever
 * touches the sale.
 */

export interface ReceiptPrinter {
  readonly description: string;
  send(bytes: Uint8Array): Promise<void>;
}

export type PrinterConfig =
  | { type: 'network'; host: string; port?: number }
  | { type: 'windows'; name: string };

export class PrinterError extends Error {
  override name = 'PrinterError';
}

export class NetworkPrinter implements ReceiptPrinter {
  readonly description: string;
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;

  constructor(options: { host: string; port?: number; timeoutMs?: number }) {
    this.host = options.host;
    this.port = options.port ?? 9100;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.description = `printer at ${this.host}:${this.port}`;
  }

  send(bytes: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      let connected = false;
      let flushed = false;
      let settled = false;
      const socket = connect({ host: this.host, port: this.port });
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        finish(
          new PrinterError(
            flushed
              ? `the ${this.description} took the receipt but did not confirm it in ${Math.round(this.timeoutMs / 1000)}s: check whether it printed before you press Retry`
              : connected
                ? `the ${this.description} did not take the receipt in ${Math.round(this.timeoutMs / 1000)}s: check paper and cover`
                : `cannot reach the ${this.description}: is it switched on and on the shop network?`,
          ),
        );
      }, this.timeoutMs);
      socket.once('connect', () => {
        connected = true;
        socket.end(Buffer.from(bytes), () => {
          flushed = true;
        });
      });
      // The printer closes its side once it has taken everything.
      socket.once('close', (hadError) => {
        if (!hadError) finish();
      });
      socket.once('error', (error: NodeJS.ErrnoException) => {
        finish(
          new PrinterError(
            connected
              ? `the ${this.description} stopped while printing (${error.code ?? error.message})`
              : `cannot reach the ${this.description} (${error.code ?? error.message}): is it switched on and on the shop network?`,
          ),
        );
      });
    });
  }
}

export type CommandRunner = (file: string, args: string[]) => Promise<{ code: number; output: string }>;

const PRINT_RAW_SCRIPT = join(fileURLToPath(import.meta.url), '..', '..', '..', 'scripts', 'windows', 'print-raw.ps1');

export const runCommand: CommandRunner = (file, args) =>
  new Promise((resolve) => {
    const child = spawn(file, args, { windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, output: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, output: output.trim() });
    });
  });

export class WindowsQueuePrinter implements ReceiptPrinter {
  readonly description: string;
  private readonly name: string;
  private readonly runner: CommandRunner;

  constructor(options: { name: string }, runner: CommandRunner = runCommand) {
    this.name = options.name;
    this.runner = runner;
    this.description = `Windows printer "${this.name}"`;
  }

  async send(bytes: Uint8Array): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'till-print-'));
    const path = join(dir, 'receipt.bin');
    try {
      writeFileSync(path, bytes);
      const result = await this.runner('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        PRINT_RAW_SCRIPT,
        '-Printer',
        this.name,
        '-Path',
        path,
      ]);
      if (result.code !== 0) {
        const why = result.output.split(/\r?\n/).filter(Boolean).pop() ?? `exit code ${result.code}`;
        throw new PrinterError(`${this.description} did not print: ${why}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export function printerFor(config: PrinterConfig): ReceiptPrinter {
  return config.type === 'network'
    ? new NetworkPrinter({ host: config.host, ...(config.port ? { port: config.port } : {}) })
    : new WindowsQueuePrinter({ name: config.name });
}
