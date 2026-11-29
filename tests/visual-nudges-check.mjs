import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const home = await mkdtemp(join(tmpdir(), 'browserd-nudges-'));
const fixture = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nudges fixture</title>
    <style>
    body{margin:0;background:white;color:black;font:18px system-ui}
    #clip{width:90px;height:45px;overflow:hidden} #clip>button{width:220px;height:40px;text-align:left}
    #low{color:#f4f4f4} #one,#two{position:absolute;top:105px;background:#fff}
    #one{left:20px} #two{left:50px;z-index:2} #covered,#cover{position:absolute;left:25px;top:185px;width:150px;height:40px}
    #cover{z-index:3;background:#392866} #wide{width:520px;margin-top:210px}
    #short{width:65px;white-space:nowrap;overflow:hidden} #truncated{width:70px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    </style>
    <div id="clip"><button>Go</button></div><p id="low">Low contrast label</p>
    <div id="one">First overlapping line</div><div id="two">Second overlapping line</div>
    <button id="covered">Under a block</button><div id="cover"></div>
    <div id="wide"><div id="short">There is more text than fits</div>
    <div id="truncated">This intentional label uses an ellipsis</div></div>`);
});
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${fixture.address().port}/`;
const client = new Client({ name: 'visual-nudges-check', version: '1.0' });
let browserId;
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: { ...(browserId ? { browser_id: browserId } : {}), ...args } });
  const data = JSON.parse(result.content.find((part) => part.type === 'text').text);
  if (result.isError) throw new Error(data.message);
  return data;
}

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['dist/cli.js'],
    env: { ...process.env, AGENTBROWSER_HOME: home, AGENTBROWSER_LOG_LEVEL: 'warn' } }));
  browserId = (await call('browser.launch', { profile: 'nudges', headless: true })).browser_id;
  await call('page.set_viewport', { width: 420, height: 600 });
  const plain = await call('page.navigate', { url, wait_until: 'load' });
  assert.equal(plain.visual_nudges, undefined);
  assert.equal((await call('visual.nudges', { enabled: true })).enabled, true);
  const snapshot = await call('page.snapshot');
  const nudges = snapshot.visual_nudges;
  assert.ok(nudges, JSON.stringify(snapshot).slice(0, 1600));
  assert.equal(nudges.viewport_width, 420);
  const evidence = Object.fromEntries(nudges.findings.map((entry) => [entry.signal, entry]));
  assert.ok(evidence.covered_control, JSON.stringify(nudges));
  assert.equal(evidence.clipped_control.clipped_by, '#clip');
  assert.equal(evidence.covered_control.covered_by, '#cover');
  assert.equal(evidence.overlapping_text.selector, '#one');
  assert.equal(evidence.overlapping_text.overlaps, '#two');
  assert.equal(evidence.clipped_text_content.selector, '#short');
  assert.equal(evidence.low_text_contrast.selector, '#low');
  assert.ok(evidence.low_text_contrast.ratio < evidence.low_text_contrast.minimum);
  assert.equal(evidence.document_horizontal_overflow.document_width, 520);
  assert.ok(!JSON.stringify(nudges).includes('#truncated'));
  await delay(950);
  assert.equal((await call('page.snapshot')).visual_nudges, undefined, 'duplicate findings should be suppressed');
  await call('visual.nudges', { ignore_selectors: ['#low', '#cover', '#one', '#two'] });
  const reconsidered = (await call('page.snapshot')).visual_nudges.findings;
  assert.ok(reconsidered.every((entry) => !['low_text_contrast', 'covered_control', 'overlapping_text'].includes(entry.signal)));
  await call('browser.set_control_mode', { mode: 'observe' });
  await delay(950);
  assert.equal((await call('page.snapshot')).visual_nudges, undefined, 'nudges should stay quiet during handover');
  await call('browser.set_control_mode', { mode: 'shared' });
  await call('visual.nudges', { enabled: false });
  assert.equal((await call('page.snapshot')).visual_nudges, undefined);
  console.log('PASS opt-in nudges for clipping, occlusion, overlap, contrast and overflow, with deduplication and ignore selectors');
} finally {
  if (browserId) await call('browser.close').catch(() => {});
  await client.close().catch(() => {});
  await new Promise((resolve) => fixture.close(resolve));
  await rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}
