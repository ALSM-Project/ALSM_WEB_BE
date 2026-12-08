import { spawn } from 'child_process';
import { StringDecoder } from 'node:string_decoder';

export interface ToolRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ToolRunOptions {
  cwd: string;
  timeoutMs: number;
}

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function captureOutput() {
  const decoder = new StringDecoder('utf8');
  const chunks: string[] = [];
  let remaining = MAX_OUTPUT_BYTES;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      if (chunk.length > remaining) truncated = true;
      if (!remaining) return;
      const consumed = chunk.subarray(0, remaining);
      remaining -= consumed.length;
      chunks.push(decoder.write(consumed));
    },
    text() {
      return chunks.join('') + (truncated ? '\n[tool output truncated]' : decoder.end());
    },
  };
}

function terminateTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => child.kill());
    killer.on('exit', (code) => {
      if (code !== 0) child.kill();
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Runs an external conversion tool (python/java) as a child process and captures its output. Never throws on a non-zero/failing exit code — callers must inspect stdout, since neither tool reports failures reliably via exit code. */
export function runConversionTool(
  executable: string,
  args: string[],
  options: ToolRunOptions,
): Promise<ToolRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const stdout = captureOutput();
    const stderr = captureOutput();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree(child);
    }, options.timeoutMs);

    child.stdout.on('data', stdout.append);
    child.stderr.on('data', stderr.append);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.text(), stderr: stderr.text(), timedOut });
    });
  });
}

/** Strips ANSI color codes (used by convert2fe for success/failure markers) so log text and ErrorLogRecord content stay plain. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\[[0-9;]*m/g, '');
}
