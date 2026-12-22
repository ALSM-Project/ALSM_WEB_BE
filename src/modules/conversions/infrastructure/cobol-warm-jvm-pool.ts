import { ChildProcess, spawn } from 'node:child_process';
import { Logger } from '@nestjs/common';
import * as net from 'node:net';
import * as path from 'node:path';

export interface WarmBatchRequest {
  projectDir: string;
  outDir: string;
  basePackage: string;
  only: string[];
  verify: boolean;
  encoding?: string;
  timeoutMs: number;
}

export interface WarmBatchResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface WarmSlot {
  index: number;
  port: number | null;
  proc: ChildProcess | null;
  busy: boolean;
  starting: Promise<number | null> | null;
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(port: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return true;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

export class CobolWarmJvmPool {
  private readonly logger = new Logger(CobolWarmJvmPool.name);
  private readonly slots: WarmSlot[];
  private readonly waiters: Array<(slot: WarmSlot | null) => void> = [];
  private closed = false;

  constructor(
    private readonly javaExecutable: string,
    private readonly jarPath: string,
    poolSize = 2,
  ) {
    const count = Math.max(1, Math.min(poolSize, 4));
    this.slots = Array.from({ length: count }, (_, index) => ({
      index,
      port: null,
      proc: null,
      busy: false,
      starting: null,
    }));
  }

  async runBatch(req: WarmBatchRequest): Promise<WarmBatchResult | null> {
    if (this.closed) return null;
    const slot = await this.acquireSlot();
    if (!slot) return null;

    try {
      const port = await this.ensureStarted(slot);
      if (!port) return null;

      const res = await fetch(`http://127.0.0.1:${port}/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectDir: req.projectDir,
          outDir: req.outDir,
          basePackage: req.basePackage,
          only: req.only,
          verify: req.verify,
          encoding: req.encoding || '',
        }),
        signal: AbortSignal.timeout(req.timeoutMs),
      });

      if (!res.ok) {
        this.logger.warn(`Warm JVM #${slot.index} returned HTTP ${res.status}; falling back to CLI`);
        return null;
      }
      const data = (await res.json()) as { code?: number; stdout?: string; stderr?: string };
      return {
        code: typeof data.code === 'number' ? data.code : 1,
        stdout: data.stdout ?? '',
        stderr: data.stderr ?? '',
        timedOut: false,
      };
    } catch (error) {
      const isTimeout =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      if (isTimeout) {
        this.killSlot(slot);
        return {
          code: null,
          stdout: '',
          stderr: `Warm JVM timed out after ${req.timeoutMs}ms`,
          timedOut: true,
        };
      }
      this.logger.warn(`Warm JVM #${slot.index} error (${String(error)}); falling back to CLI`);
      this.killSlot(slot);
      return null;
    } finally {
      this.releaseSlot(slot);
    }
  }

  shutdown(): void {
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.(null);
    }
    for (const slot of this.slots) {
      this.killSlot(slot);
    }
  }

  private acquireSlot(): Promise<WarmSlot | null> {
    const warmIdle = this.slots.find(
      (s) =>
        !s.busy &&
        s.port !== null &&
        s.proc !== null &&
        s.proc.exitCode === null &&
        !s.proc.killed,
    );
    const idle = warmIdle ?? this.slots.find((s) => !s.busy);
    if (idle) {
      idle.busy = true;
      return Promise.resolve(idle);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private releaseSlot(slot: WarmSlot): void {
    const next = this.waiters.shift();
    if (next && !this.closed) {
      next(slot);
    } else {
      slot.busy = false;
    }
  }

  private async ensureStarted(slot: WarmSlot): Promise<number | null> {
    if (slot.port && slot.proc && slot.proc.exitCode === null && !slot.proc.killed) {
      return slot.port;
    }
    if (slot.starting) {
      return slot.starting;
    }
    slot.starting = (async () => {
      try {
        const port = await allocateLoopbackPort();
        const cwd = path.dirname(path.resolve(this.jarPath));
        const proc = spawn(
          this.javaExecutable,
          [
            '-XX:+TieredCompilation',
            '-XX:TieredStopAtLevel=1',
            '-Xms128m',
            '-Xmx512m',
            '-cp',
            this.jarPath,
            'com.res.cobol.WarmServer',
            '--port',
            String(port),
          ],
          {
            cwd,
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        proc.on('exit', () => {
          if (slot.proc === proc) {
            slot.proc = null;
            slot.port = null;
          }
        });
        slot.proc = proc;
        const healthy = await waitForHealth(port, 10_000);
        if (!healthy || this.closed) {
          this.killSlot(slot);
          return null;
        }
        slot.port = port;
        this.logger.log(`Started Warm JVM #${slot.index} on 127.0.0.1:${port} (pid=${proc.pid ?? '?'})`);
        return port;
      } catch (err) {
        this.logger.warn(`Failed to start Warm JVM #${slot.index}: ${String(err)}`);
        this.killSlot(slot);
        return null;
      } finally {
        slot.starting = null;
      }
    })();
    return slot.starting;
  }

  private killSlot(slot: WarmSlot): void {
    if (slot.proc && slot.proc.exitCode === null) {
      try {
        slot.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    slot.proc = null;
    slot.port = null;
  }
}
