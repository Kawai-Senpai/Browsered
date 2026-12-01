import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'browserd-runtime-test-'));
const entry = join(root, 'scripts', 'mcp-launch.mjs');
try {
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'src'));
  for (const name of ['mcp-launch.mjs', 'mcp-runtime.mjs', 'mcp-update.mjs']) {
    await copyFile(new URL('../scripts/' + name, import.meta.url), join(root, 'scripts', name));
  }
  const dependency = join(root, 'fixture-package');
  await mkdir(dependency);
  await writeFile(join(dependency, 'package.json'), JSON.stringify({ name: 'fixture-package', version: '1.0.0' }));
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'runtime-fixture', version: '1.0.0', type: 'module',
    scripts: { build: 'node build.mjs' }, dependencies: { 'fixture-package': 'file:./fixture-package' },
  }));
  await writeFile(join(root, 'tsconfig.json'), '{}');
  await writeFile(join(root, 'src', 'sample.ts'), 'first');
  await writeFile(join(root, 'build.mjs'), `
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
mkdirSync('dist', {recursive:true});
writeFileSync('dist/cli.js', "import './support.js';");
const value = readFileSync('src/sample.ts', 'utf8');
writeFileSync('dist/support.js', 'console.log(' + JSON.stringify(value) + ');');
`);
  const launch = (expected, repaired, installed = false) => {
    const result = spawnSync(process.execPath, [entry, '--tools'], {
      cwd: tmpdir(), timeout: 30_000, windowsHide: true, encoding: 'utf8',
      env: { ...process.env, AGENTBROWSER_AUTO_UPDATE: '0' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected, 'repair logs must not reach MCP stdout');
    assert.equal(result.stderr.includes('Rebuilding the local runtime'), repaired, result.stderr);
    assert.equal(result.stderr.includes('Installing missing packages'), installed, result.stderr);
  };
  launch('first', true, true);
  launch('first', false);
  await unlink(join(root, 'dist', 'support.js'));
  launch('first', true);
  await writeFile(join(root, 'src', 'sample.ts'), 'updated');
  launch('updated', true);
  assert.equal(await readFile(join(root, 'src', 'sample.ts'), 'utf8'), 'updated');
  console.log('Startup installed a missing dependency, repaired two incomplete builds, and rebuilt stale source.');
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
