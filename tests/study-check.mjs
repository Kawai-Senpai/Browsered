import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CdpConnection, ROOT_SESSION } from '../dist/cdp/connection.js';
import { discover } from '../dist/browser/discovery.js';

const home = await mkdtemp(join(tmpdir(), 'browserd-study-'));
process.env.AGENTBROWSER_HOME = home;
const fixture = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>Interaction study fixture</title>
    <style>body{height:2500px;margin:0}
    button,input{position:fixed;width:160px;height:42px}#disabled{top:40px;left:40px}
    #quiet{top:40px;left:240px}input{top:100px;left:40px}</style>
    <button id="disabled" disabled>Continue</button><button id="quiet">Check status</button>
    <input aria-label="Reference" type="text">`);
});
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${fixture.address().port}`;
const client = new Client({ name: 'study-check', version: '1.0' });
let browserId;
let cdp;
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const body = JSON.parse(result.content.find((part) => part.type === 'text').text);
  if (result.isError) throw Object.assign(new Error(body.message), body);
  return body;
}
async function until(predicate, description) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/cli.js'],
    env: { ...process.env, AGENTBROWSER_LOG_LEVEL: 'warn' },
  }));
  const browser = await call('browser.launch', { profile: 'study-test', headless: true });
  browserId = browser.browser_id;
  await call('page.navigate', { browser_id: browserId, url: `${url}/first?token=private-query-value`, wait_until: 'load' });

  const study = await call('study.start', { browser_id: browserId, task: 'Find the Continue button' });
  browserId = study.browser_id;
  assert.equal(study.revealed, true);
  assert.notEqual(browserId, browser.browser_id);
  assert.equal((await call('browser.status', { browser_id: browserId })).headless, false);
  assert.equal(study.control_mode, 'observe');
  await assert.rejects(call('page.click', { browser_id: browserId, selector: '#quiet' }), { code: 'control_denied' });
  await assert.rejects(call('study.start', { browser_id: browserId, task: 'duplicate' }), { code: 'study_already_running' });
  const record = discover().find((entry) => entry.browserId === browserId);
  assert.ok(record);
  cdp = new CdpConnection(record.wsEndpoint);
  await cdp.connect();
  const { targetInfos } = await cdp.send('Target.getTargets', {}, ROOT_SESSION);
  const page = targetInfos.find((target) => target.type === 'page' && target.url.startsWith(url));
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true }, ROOT_SESSION);
  function mouse(type, x, y, detail = {}) {
    return cdp.send('Input.dispatchMouseEvent', { type, x, y, ...detail }, sessionId);
  }
  async function click(x, y) {
    await mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 });
    await mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 });
  }
  await mouse('mouseMoved', 70, 55);
  await delay(1350);
  await click(70, 55);
  await mouse('mouseMoved', 275, 55);
  for (let i = 0; i < 3; i++) await click(275, 55);
  await delay(1050);
  await click(80, 116);
  await cdp.send('Input.insertText', { text: 'this-typed-value-must-stay-out' }, sessionId);
  for (const deltaY of [460, -420, 420, -300]) {
    await mouse('mouseWheel', 500, 350, { deltaY, deltaX: 0 });
    await delay(250);
  }
  await call('study.mark', { study_id: study.study_id, note: 'The Continue button looked available.' });
  assert.ok((await call('study.status', { study_id: study.study_id })).event_count > 10);

  // Browser-level navigation bypasses the MCP gate, as a human's UI does.
  await cdp.send('Page.navigate', { url: `${url}/second` }, sessionId);
  await until(async () => {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'location.pathname' }, sessionId);
    return result.value === '/second';
  }, 'second route');
  await cdp.send('Page.navigate', { url: `${url}/first` }, sessionId);
  await delay(550);
  await cdp.send('Target.createTarget', { url: `${url}/another-tab`, background: false }, ROOT_SESSION);
  await until(async () => (await call('study.status', { study_id: study.study_id })).instrumented_tabs > 1, 'new tab instrumentation');
  await delay(350);
  const stopped = await call('study.stop', { study_id: study.study_id });
  const raw = await readFile(stopped.timeline.path, 'utf8');
  const report = await readFile(stopped.report.path, 'utf8');
  const timeline = JSON.parse(raw);
  for (const signal of ['disabled_control_attempt', 'dwell_without_click', 'repeated_clicks', 'scroll_reversals', 'no_visible_response', 'quick_return']) {
    assert.ok(stopped.signal_counts[signal] >= 1, `missing ${signal}: ${JSON.stringify(stopped.signal_counts)}`);
  }
  assert.ok(!raw.includes('this-typed-value-must-stay-out'));
  assert.ok(!raw.includes('private-query-value'));
  assert.ok(timeline.heatmaps.pages.some((entry) => entry.movement.some(Boolean) && entry.clicks.some(Boolean)));
  assert.ok(timeline.events.some((event) => event.kind === 'navigation' && event.route.endsWith('/another-tab')));
  assert.ok(report.includes('Pointer movement') && report.includes('The Continue button looked available.'));
  assert.equal((await call('browser.status', { browser_id: browserId })).control_mode, 'shared');
  assert.equal((await call('study.stop', { study_id: study.study_id })).timeline.artifact_id, stopped.timeline.artifact_id);
  await assert.rejects(call('study.mark', { study_id: study.study_id, note: 'closed' }), { code: 'study_stopped' });
  console.log('PASS headed human study, observable signals, privacy, navigation, heatmaps and control restoration');
} finally {
  cdp?.close();
  if (browserId) await call('browser.close', { browser_id: browserId }).catch(() => {});
  await client.close().catch(() => {});
  await new Promise((resolve) => fixture.close(resolve));
  await rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}
