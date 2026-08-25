import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';

const CONTROL_FD = 3;
const nonce = process.env.CMB_SUPERVISOR_NONCE ?? '';
const [command, ...args] = process.argv.slice(2);
const originalParentPid = process.ppid;

if (!command) {
  process.stderr.write('claude-max-bridge supervisor: missing worker command\n');
  process.exitCode = 64;
} else {
  let controlOpen = true;

  function report(message: Record<string, unknown>): void {
    if (!controlOpen) return;
    try {
      writeSync(CONTROL_FD, `${JSON.stringify(message)}\n`);
    } catch {
      controlOpen = false;
    }
  }

  // The sentinel is deliberately the detached process-group leader. It must
  // survive TERM so the original PGID cannot be reused before final KILL.
  process.on('SIGTERM', () => {});
  process.on('SIGINT', () => {});
  report({ type: 'sentinel_ready', pid: process.pid, nonce });

  const worker = spawn(command, args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: false,
  });

  worker.once('spawn', () => report({ type: 'worker_spawned', pid: worker.pid ?? null }));
  worker.once('error', (error) => {
    report({ type: 'worker_error', message: error.message });
  });
  worker.stdin.on('error', (error) => {
    report({ type: 'worker_stdin_error', message: error.message });
  });
  process.stdin.on('error', (error) => {
    report({ type: 'supervisor_stdin_error', message: error.message });
  });
  worker.on('exit', (code, signal) => {
    report({ type: 'worker_exit', code, signal });
  });
  worker.on('close', (code, signal) => {
    report({ type: 'worker_close', code, signal });
    // process.stdout/stderr are special streams and are not closed by pipe()
    // automatically. Close the sentinel's forwarding FDs explicitly so the
    // parent can prove it consumed every worker byte before settling.
    process.stdout.end();
    process.stderr.end();
  });

  process.stdin.pipe(worker.stdin);
  worker.stdout.pipe(process.stdout);
  worker.stderr.pipe(process.stderr);

  // Keep the sentinel resident after the real worker closes. The parent owns
  // the final group KILL once the worker lifecycle and response are validated.
  // If the parent is killed before it can perform that cleanup, reparenting is
  // an identity-bearing death signal: the sentinel still owns the original
  // reserved PGID, so it can safely kill that whole group without a PID lookup.
  setInterval(() => {
    if (process.ppid === originalParentPid) return;
    try {
      process.kill(-process.pid, 'SIGKILL');
    } catch {
      process.kill(process.pid, 'SIGKILL');
    }
  }, 100);
}
