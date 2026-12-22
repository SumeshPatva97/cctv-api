import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The local streaming lab as the real-gateway suite sees it: the processes are owned by the
 * PowerShell scripts in scripts/streaming (pid files, logs), this module only calls them.
 * Values here mirror scripts/streaming/_common.ps1.
 */

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPTS = path.join(REPO_ROOT, 'scripts', 'streaming');
const RUN_ROOT = path.join(process.env.LOCALAPPDATA ?? '', 'cctv-crm-dev', 'streaming-run');

export const LAB = {
  apiPort: Number(process.env.STREAMING_E2E_API_PORT ?? 4100),
  databaseUrl:
    process.env.STREAMING_E2E_DATABASE_URL ?? 'postgresql://app:app@localhost:5433/cctv_crm_cam_e2e',
  /** Origin the "browser" requests carry; allowed by the API (CSRF/CORS) and the gateway (WHEP CORS). */
  webOrigin: process.env.STREAMING_E2E_WEB_ORIGIN ?? 'http://localhost:5174',
  controlUrl: `http://127.0.0.1:${process.env.MEDIAMTX_CONTROL_PORT ?? 9997}`,
  whepBaseUrl: `http://localhost:${process.env.MEDIAMTX_WEBRTC_PORT ?? 8889}`,
  /** Development value of scripts/streaming/_common.ps1 ($script:DevHookSecret). */
  hookSecret: 'dev-hook-secret',
  hookUser: 'mediamtx',
  controlUser: 'cctv-api',
  fakeCamera: { host: '127.0.0.1', port: 8554, username: 'camuser', password: 'campass-dev' },
  logDir: path.join(RUN_ROOT, 'logs'),
  pidDir: path.join(RUN_ROOT, 'pids'),
} as const;

export const apiUrl = (pathname: string): string => `http://localhost:${LAB.apiPort}${pathname}`;

/** Same derivation as src/integrations/streaming/runtime.ts (kept separate: this suite is black-box). */
export const controlPassword = (): string =>
  createHmac('sha256', LAB.hookSecret).update('mediamtx-control-api/v1').digest('hex');

/** Environment for the scripts: this process's, minus everything a test runner adds. */
function scriptEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(VITEST|VITE_|NODE_ENV$|NODE_OPTIONS$|TEST$|DATABASE_URL$|TEST_DATABASE_URL$)/.test(key)) {
      delete env[key];
    }
  }
  return env;
}

/**
 * Runs one of scripts/streaming/*.ps1 to completion and returns its output.
 *
 * - Asynchronous: migrate + seed can take minutes on a fresh database, and a blocked event loop
 *   would cut the test worker off from its runner.
 * - The output goes to a file, not to a pipe: the scripts start long-running processes (gateway,
 *   API), and a pipe inherited by one of those would never close.
 */
export function runScript(
  script: string,
  args: readonly string[] = [],
  timeoutMs = 180_000,
): Promise<string> {
  mkdirSync(LAB.logDir, { recursive: true });
  const outputFile = path.join(LAB.logDir, `suite-${path.basename(script, '.ps1')}.log`);
  const output = openSync(outputFile, 'w');
  const label = `${script} ${args.join(' ')}`.trim();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(SCRIPTS, script),
        ...args,
      ],
      { cwd: REPO_ROOT, env: scriptEnv(), stdio: ['ignore', output, output], windowsHide: true },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const finish = (problem: string | null) => {
      clearTimeout(timer);
      closeSync(output);
      const text = readFileSync(outputFile, 'utf8');
      if (problem) reject(new Error(`${label} failed: ${problem}\n${text}`));
      else resolve(text);
    };
    child.once('error', (error) => finish(error.message));
    child.once('exit', (code) =>
      finish(timedOut ? `timed out after ${timeoutMs} ms` : code === 0 ? null : `exit code ${code}`),
    );
  });
}

export type StackOptions = {
  sessionTtlSeconds?: number;
  healthIntervalSeconds?: number;
  allowedCidrs?: string;
};

const stackArgs = (options: StackOptions): string[] => [
  '-SessionTtlSeconds',
  String(options.sessionTtlSeconds ?? 300),
  '-HealthIntervalSeconds',
  String(options.healthIntervalSeconds ?? 10),
  '-AllowedCidrs',
  options.allowedCidrs ?? '127.0.0.1/32',
];

/** Migrate + seed the lab database, then start whatever of fake camera / gateway / API is not running. */
export function startStack(options: StackOptions = {}): Promise<string> {
  return runScript('start-stack.ps1', stackArgs(options), 600_000);
}

/** Starts the missing pieces of an already prepared stack (no migrate, no seed). */
export function resumeStack(options: StackOptions = {}): Promise<string> {
  return runScript('start-stack.ps1', ['-SkipDatabase', ...stackArgs(options)]);
}

export const stopApi = (): Promise<string> => runScript('stop-api.ps1');
export const stopGateway = (): Promise<string> => runScript('stop-gateway.ps1');
export const stopAll = (): Promise<string> => runScript('stop-all.ps1', ['-Quiet']);
export const stopPublisher = (stream: string): Promise<string> =>
  runScript('stop-fake-camera.ps1', ['-PublishersOnly', '-Streams', stream]);
export const startPublisher = (stream: string): Promise<string> =>
  runScript('start-fake-camera.ps1', ['-Streams', stream]);

/** Pid recorded by the scripts for a tracked process, or null. */
export function trackedPid(name: 'api' | 'gateway' | 'fake-camera'): number | null {
  const file = path.join(LAB.pidDir, `${name}.pid`);
  if (!existsSync(file)) return null;
  try {
    return (JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { pid: number }).pid;
  } catch {
    return null;
  }
}

function readLog(name: string): string {
  const file = path.join(LAB.logDir, name);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/**
 * The scripts truncate a process's log file when they start it again, so everything a process
 * wrote is collected here before each restart; the leak scan at the end reads all of it.
 */
const archived = { api: '', gateway: '' };

export function archiveLog(which: 'api' | 'gateway'): void {
  archived[which] += readLog(`${which}.out.log`) + readLog(`${which}.err.log`);
}

export function fullLog(which: 'api' | 'gateway'): string {
  return archived[which] + readLog(`${which}.out.log`) + readLog(`${which}.err.log`);
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `read` until `done(value)`; returns the last value either way plus whether it got there. */
export async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<{ ok: boolean; value: T; elapsedMs: number }> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 15_000;
  let value = await read();
  while (!done(value) && Date.now() - started < timeoutMs) {
    await sleep(options.intervalMs ?? 250);
    value = await read();
  }
  return { ok: done(value), value, elapsedMs: Date.now() - started };
}
