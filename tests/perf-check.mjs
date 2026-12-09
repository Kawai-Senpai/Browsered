/**
 * Scroll performance tools: profiler.scroll_jank and profiler.trace.summary.
 *
 * Drives real headless Chromium against a synthetic page with a calm section
 * and a deliberately slow one (a busy loop in a scroll listener), and checks
 * that the probe blames the slow section, names the script, restores the
 * scroll position, and that the trace summary reports threads and a verdict.
 * Also checks the guide routes "stutters when scrolling" to the probe.
 *
 *   node tests/perf-check.mjs
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const results = [];
let client;

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.find((c) => c.type === 'text')?.text ?? '{}';
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  if (res.isError) throw new Error(`${name}: ${payload.message ?? text}`);
  return payload;
}

async function check(label, fn) {
  try {
    const detail = await fn();
    results.push({ label, ok: true });
    process.stdout.write(`  \x1b[32mPASS\x1b[0m ${label}${detail ? ` \x1b[90m${detail}\x1b[0m` : ''}\n`);
  } catch (err) {
    results.push({ label, ok: false, err });
    process.stdout.write(`  \x1b[31mFAIL\x1b[0m ${label}\n       ${err.message}\n`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const PAGE = `<!doctype html><html><head><style>
  body{margin:0;font:16px sans-serif} section{height:1600px;padding:20px} #calm{background:#eef} #slow{background:#fee}
</style></head><body><main>
  <section id="calm"><h2>Calm</h2></section>
  <section id="slow"><h2>Slow</h2></section>
  <section id="after"><h2>After</h2></section>
</main><script>
  const slow = document.getElementById('slow');
  function burnInSlowSection() {
    const r = slow.getBoundingClientRect();
    if (r.top < innerHeight / 2 && r.bottom > innerHeight / 2) { const end = performance.now() + 45; while (performance.now() < end) {} }
  }
  addEventListener('scroll', burnInSlowSection, { passive: true });
</script></body></html>`;

const home = mkdtempSync(join(tmpdir(), 'browserd-perf-'));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(ROOT, 'dist', 'cli.js'), '--log-level', 'warn'],
  env: { ...process.env, AGENTBROWSER_HOME: home, AGENTBROWSER_LOG_LEVEL: 'warn', AGENTBROWSER_HEADLESS: '1' },
  stderr: 'pipe',
});

try {
  client = new Client({ name: 'browserd-perf-test', version: '1.0.0' });
  await client.connect(transport);
  await call('page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(PAGE) });
  await call('page.set_viewport', { width: 1000, height: 800 });
  await call('js.evaluate', { expression: 'scrollTo(0, 123); scrollY' });

  let jank;
  await check('scroll_jank buckets frames by section and blames the slow one', async () => {
    jank = await call('profiler.scroll_jank', { settle_ms: 200, step_px: 40 });
    const names = jank.by_section.map((s) => s.section);
    assert(names.includes('#calm') && names.includes('#slow'), `sections: ${names.join(', ')}`);
    const calm = jank.by_section.find((s) => s.section === '#calm');
    const slow = jank.by_section.find((s) => s.section === '#slow');
    assert(slow.p50_ms > calm.p50_ms, `slow p50 ${slow.p50_ms} not above calm p50 ${calm.p50_ms}`);
    assert(slow.janky > calm.janky, `slow janky ${slow.janky} vs calm ${calm.janky}`);
    assert(/#slow/.test(jank.verdict), `verdict does not name #slow: ${jank.verdict}`);
    return `calm p50 ${calm.p50_ms} ms, slow p50 ${slow.p50_ms} ms, ${slow.janky} janky`;
  });

  await check('the slowest frames carry the script that caused them', async () => {
    const withScript = jank.worst_frames.filter((f) => f.scripts.length);
    if (!jank.long_animation_frames_supported) return 'long-animation-frame not supported here: skipped';
    assert(withScript.length, 'no worst frame names a script');
    assert(withScript.some((f) => /burnInSlowSection|scroll/i.test(f.scripts.join(' '))), `scripts: ${JSON.stringify(withScript[0].scripts)}`);
    assert(withScript.every((f) => f.section === '#slow'), 'a script-heavy frame was attributed to another section');
    return withScript[0].scripts[0];
  });

  await check('scroll position is put back afterwards', async () => {
    const r = await call('js.evaluate', { expression: 'scrollY' });
    assert(r.value === 123, `scrollY is ${r.value}`);
  });

  await check('trace.summary reports threads, busy shares and a verdict', async () => {
    await call('profiler.trace.start', { preset: 'rendering' });
    await call('profiler.scroll_jank', { settle_ms: 100, step_px: 80 });
    const stop = await call('profiler.trace.stop', {});
    const sum = await call('profiler.trace.summary', { artifact_id: stop.artifact.artifact_id });
    assert(sum.recording_ms > 0, 'no recording span');
    assert(sum.threads.some((t) => t.thread === 'CrRendererMain'), `threads: ${sum.threads.map((t) => t.thread).join(', ')}`);
    assert(typeof sum.busy_share.renderer_main === 'number' && typeof sum.busy_share.gpu_main === 'number', 'busy_share missing');
    assert(sum.signals_ms.script > 0, 'the burn loop should show up as script time');
    assert(typeof sum.verdict === 'string' && sum.verdict.length > 20, 'no verdict');
    return `main ${Math.round(sum.busy_share.renderer_main * 100)}%, gpu ${Math.round(sum.busy_share.gpu_main * 100)}%`;
  });

  await check('trace.summary refuses an artifact that is not a trace', async () => {
    const shot = await call('page.screenshot', { return_image: false });
    let msg = '';
    try {
      await call('profiler.trace.summary', { artifact_id: shot.artifact.artifact_id });
    } catch (err) {
      msg = err.message;
    }
    assert(/not a trace/.test(msg), `got: ${msg || 'no error'}`);
  });

  await check('guide.search routes a stutter report to scroll_jank', async () => {
    const res = await call('guide.search', { query: 'the landing page stutters when scrolling', limit: 5 });
    const top = (res.results ?? res.hits ?? [])[0];
    assert(top && top.name === 'profiler.scroll_jank', `top hit: ${JSON.stringify(top)}`);
  });

  await client.close();
} finally {
  try {
    await transport.close();
  } catch {}
  // The daemon can hold its files for a moment after closing on Windows.
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {}
}

const failed = results.filter((r) => !r.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`);
process.exit(failed.length ? 1 : 0);
