import { spawn } from 'node:child_process';

export interface SpawnStreamOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdinText?: string;
  totalTimeoutMs: number;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface SpawnStreamResult {
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  stdoutFull: string;
  stderrFull: string;
  timedOut?: 'total' | 'idle';
  aborted?: boolean;
}

function killProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // already exited
    }
  }
}

export async function runStreamingSubprocess(
  opts: SpawnStreamOptions
): Promise<SpawnStreamResult> {
  return new Promise<SpawnStreamResult>((resolve, reject) => {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutFull = '';
    let stderrFull = '';
    let stdoutRemainder = '';
    let stderrRemainder = '';
    let timedOut: 'total' | 'idle' | undefined;
    let aborted = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const terminateTree = () => {
      killProcessGroup(child.pid, 'SIGTERM');
      forceKillTimer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
      }, 2500);
      forceKillTimer.unref?.();
    };

    const totalTimer = setTimeout(() => {
      timedOut = 'total';
      terminateTree();
    }, opts.totalTimeoutMs);

    let idleTimer: NodeJS.Timeout | undefined;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!timedOut) timedOut = 'idle';
        terminateTree();
      }, opts.idleTimeoutMs);
    };
    resetIdleTimer();

    const onAbort = () => {
      aborted = true;
      terminateTree();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      resetIdleTimer();
      stdoutFull += chunk;
      stdoutRemainder += chunk;
      const lines = stdoutRemainder.split(/\r?\n/);
      stdoutRemainder = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) opts.onStdoutLine?.(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      resetIdleTimer();
      stderrFull += chunk;
      stderrRemainder += chunk;
      const lines = stderrRemainder.split(/\r?\n/);
      stderrRemainder = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) opts.onStderrLine?.(line);
      }
    });

    child.on('error', (err) => {
      clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code, sig) => {
      clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      opts.signal?.removeEventListener('abort', onAbort);

      if (stdoutRemainder.trim()) opts.onStdoutLine?.(stdoutRemainder);
      if (stderrRemainder.trim()) opts.onStderrLine?.(stderrRemainder);

      resolve({
        exitCode: code,
        signalName: sig,
        stdoutFull,
        stderrFull,
        timedOut,
        aborted,
      });
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText, 'utf8');
    }
    child.stdin.end();
  });
}
