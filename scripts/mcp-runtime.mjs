import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const CLI_ENTRY = join('dist', 'cli.js');
// Two checks and the server itself must fit in a client's 30 second start limit.
const PROBE_TIMEOUT = Number(process.env.AGENTBROWSER_PROBE_TIMEOUT_MS) || 6_000;

export function runNpm(root, args, timeout) {
  // Only fixed npm arguments from the installer and updater reach this shell.
  const windows = process.platform === 'win32';
  const command = windows ? process.env.ComSpec || 'cmd.exe' : 'npm';
  const parameters = windows ? ['/d', '/s', '/c', ['npm', ...args].join(' ')] : args;
  const result = spawnSync(command, parameters, {
    cwd: root, timeout, windowsHide: true, stdio: ['ignore', 2, 2],
    env: { ...process.env, NODE_ENV: 'development', npm_config_update_notifier: 'false' },
  });
  if (result.error || result.status !== 0) {
    throw result.error ?? new Error('npm ' + args.join(' ') + ' exited ' + (result.status ?? result.signal));
  }
}

/**
 * What is wrong with the runtime, or undefined. A check that runs out of time
 * proves nothing is broken: on a busy disk a healthy runtime can take longer
 * than this to load. Repairing it then deletes and rebuilds working files, and
 * the client gives up halfway. So a slow check passes unless `strict`, which
 * is for a new build that nothing has run yet.
 */
function probe(root, args, strict = false) {
  const result = spawnSync(process.execPath, args, {
    cwd: root, timeout: strict ? 60_000 : PROBE_TIMEOUT, windowsHide: true, encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (result.status === 0 && !result.error) return undefined;
  if (result.error?.code === 'ETIMEDOUT' && !strict) {
    console.error('[browserd] A startup check was slow (busy disk?). Starting without it.');
    return undefined;
  }
  return (result.error?.message || result.stderr?.trim() || `Node exited ${result.status ?? result.signal}`).slice(-4000);
}

function probeSqlite(root, packages, strict = false) {
  if (!packages['better-sqlite3']) return undefined;
  return probe(root, ['-e', "new (require('better-sqlite3'))(':memory:').close()"], strict);
}

export function runtimeError(root, { strict = false } = {}) {
  try {
    const { dependencies = {} } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return probeSqlite(root, dependencies, strict) ?? probe(root, [CLI_ENTRY, '--tools'], strict);
  } catch (error) {
    return error.message;
  }
}

function sourceIsNewer(directory, timestamp) {
  return readdirSync(directory, { withFileTypes: true }).some(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceIsNewer(path, timestamp);
    return entry.isFile() && entry.name.endsWith('.ts') && statSync(path).mtimeMs > timestamp;
  });
}

export function ensureRuntime(root) {
  const entry = join(root, CLI_ENTRY);
  const source = join(root, 'src');
  const tsconfig = join(root, 'tsconfig.json');
  const canBuild = existsSync(source) && existsSync(tsconfig);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const dependencies = canBuild ? { ...pkg.dependencies, ...pkg.devDependencies } : pkg.dependencies ?? {};
  const missing = Object.keys(dependencies).filter(name => !existsSync(join(root, 'node_modules', name, 'package.json')));
  const install = () => runNpm(root, ['install', '--include=dev', '--no-audit', '--no-fund'], 360_000);
  const build = () => runNpm(root, ['run', 'build'], 120_000);
  if (!canBuild) {
    const error = runtimeError(root);
    if (error) throw new Error('The installed package is incomplete. Reinstall it. ' + error);
    return entry;
  }
  let installed = false;
  if (missing.length) {
    console.error('[browserd] Installing missing packages: ' + missing.join(', '));
    install();
    installed = true;
  }
  const sqliteError = probeSqlite(root, dependencies);
  if (sqliteError) {
    console.error('[browserd] Repairing the SQLite native module for this Node version.');
    runNpm(root, ['rebuild', 'better-sqlite3'], 180_000);
  }
  const outdated = !existsSync(entry) || statSync(tsconfig).mtimeMs > statSync(entry).mtimeMs ||
    sourceIsNewer(source, statSync(entry).mtimeMs);
  const problem = outdated ? 'Build is missing or older than its source.' : probe(root, [CLI_ENTRY, '--tools']);
  if (!problem && !installed && !sqliteError) return entry;
  if (problem || installed) {
    console.error('[browserd] Rebuilding the local runtime.');
    try {
      build();
    } catch (error) {
      if (installed) throw error;
      console.error('[browserd] Repairing dependencies before retrying the build.');
      install();
      build();
    }
  }
  const error = runtimeError(root);
  if (error) throw new Error('Browsered failed its startup check after repair. ' + error);
  return entry;
}
