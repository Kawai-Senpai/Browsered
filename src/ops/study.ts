import type { BrowserInstance } from '../browser/instance.js';
import { studyProbe } from '../browser/study-probe.js';
import type { ManagedTarget } from '../browser/target-manager.js';
import type { ControlMode } from '../config.js';
import { toArtifactRef } from '../store/artifact-store.js';
import { AgentBrowserError, NotFoundError } from '../util/errors.js';
import { mintId } from '../util/ids.js';
import { analyze as analyzeAttention } from './attention.js';
import { reveal } from './browser.js';
import type { OpsContext } from './context.js';
import { studyReportHtml, summarizeStudy, type StudyEvent } from './study-report.js';

const MAX_EVENTS = 30_000;
const COMMAND_TIMEOUT = 4000;
const EVENT_KINDS = new Set(['navigation', 'visibility', 'move', 'click', 'disabled_attempt',
  'hover', 'no_visible_response', 'scroll', 'wheel', 'focus', 'slow_input']);

interface Probe {
  target: ManagedTarget;
  script?: string;
  contexts: Set<number>;
  dispose: () => void;
}

interface Study {
  id: string;
  task: string;
  instance: BrowserInstance;
  previousMode: ControlMode;
  started: number;
  events: StudyEvent[];
  dropped: number;
  failedTargets: Set<string>;
  coveredTargets: Set<string>;
  probes: Map<string, Promise<Probe | undefined>>;
  timer?: NodeJS.Timeout;
  offAttach?: () => void;
  offClosed?: () => void;
  finish?: Promise<Record<string, unknown>>;
  ended?: number;
  result?: Record<string, unknown>;
  error?: string;
}

const studies = new Map<string, Study>();
const opening = new Set<string>();
const world = (study: Study) => `browsered_${study.id}`;
const binding = (study: Study) => `${world(study)}_record`;
const cleanup = (study: Study) => `${world(study)}_stop`;

function record(study: Study, event: StudyEvent) {
  if (study.events.length >= MAX_EVENTS) study.dropped++;
  else study.events.push(event);
}

function install(study: Study, target: ManagedTarget): Promise<Probe | undefined> {
  const prior = study.probes.get(target.handle);
  if (prior) return prior;
  const pending = (async () => {
    const session = target.session;
    const contexts = new Set<number>();
    const off = [
      session.on('Runtime.executionContextCreated', ({ context }) => {
        const entry = context as { name: string; id: number } | undefined;
        if (entry?.name === world(study)) contexts.add(entry.id);
      }),
      session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
        if (typeof executionContextId === 'number') contexts.delete(executionContextId);
      }),
      session.on('Runtime.executionContextsCleared', () => contexts.clear()),
      session.on('Runtime.bindingCalled', ({ name, payload, executionContextId }) => {
        if (name !== binding(study) || study.ended || typeof executionContextId !== 'number' ||
          !contexts.has(executionContextId) || typeof payload !== 'string' || payload.length > 4096) return;
        try {
          const input = JSON.parse(payload) as StudyEvent;
          if (!EVENT_KINDS.has(input.kind) || typeof input.route !== 'string' || !Number.isFinite(input.at)) return;
          record(study, { ...input, route: input.route.slice(0, 1000), at: Math.max(study.started, input.at),
            document: executionContextId, target: target.handle });
        } catch { /* Ignore malformed binding payloads. */ }
      }),
    ];
    const probe: Probe = { target, contexts, dispose: () => off.forEach((remove) => remove()) };
    try {
      await session.send('Runtime.addBinding', { name: binding(study), executionContextName: world(study) }, COMMAND_TIMEOUT);
      const { identifier } = await session.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
        source: studyProbe(binding(study), cleanup(study)), worldName: world(study), runImmediately: true,
      }, COMMAND_TIMEOUT);
      probe.script = identifier;
      study.coveredTargets.add(target.handle);
      return probe;
    } catch {
      study.failedTargets.add(target.handle);
      await removeProbe(study, probe);
      return undefined;
    }
  })();
  study.probes.set(target.handle, pending);
  return pending;
}

async function removeProbe(study: Study, probe: Probe) {
  const session = probe.target.session;
  try {
    if (probe.script) {
      await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: probe.script }, COMMAND_TIMEOUT).catch(() => {});
    }
    await Promise.all([...probe.contexts].map((contextId) =>
      session.send('Runtime.evaluate', { expression: `globalThis[${JSON.stringify(cleanup(study))}]?.()`, contextId },
        COMMAND_TIMEOUT).catch(() => {})));
    await session.send('Runtime.removeBinding', { name: binding(study) }, COMMAND_TIMEOUT).catch(() => {});
  } finally {
    probe.dispose();
  }
}

function getStudy(id: string): Study {
  const study = studies.get(id);
  if (!study) throw new NotFoundError('study', id);
  return study;
}

function finish(ctx: OpsContext, study: Study, reason: string): Promise<Record<string, unknown>> {
  if (study.finish) return study.finish;
  study.offAttach?.();
  study.offClosed?.();
  clearTimeout(study.timer);
  study.finish = (async () => {
    await Promise.all([...study.probes.values()].map(async (pending) => {
      const probe = await pending;
      if (probe) await removeProbe(study, probe);
    }));
    study.ended = Date.now();
    if (study.instance.status === 'ready' && study.instance.controlMode === 'observe') {
      study.instance.setControlMode(study.previousMode);
    }
    const events = study.events.sort((a, b) => a.at - b.at);
    const summary = summarizeStudy(events, study.started);
    const notes = events.filter((event) => event.kind === 'note');
    const label = study.id;
    const browserId = study.instance.id;
    const info = {
      study_id: study.id, browser_id: browserId, task: study.task, recording: false, reason,
      started_at: new Date(study.started).toISOString(), ended_at: new Date(study.ended).toISOString(),
      duration_ms: study.ended - study.started, event_count: events.length, dropped_events: study.dropped,
      instrumented_tabs: study.coveredTargets.size, failed_tabs: [...study.failedTargets],
    };
    const data = ctx.stores.artifacts.put('other', Buffer.from(JSON.stringify({ ...info, ...summary, events }, null, 2)),
      { browserId, label: `${label}-timeline`, mime: 'application/json', sourceRef: study.id });
    const report = ctx.stores.artifacts.put('other', Buffer.from(studyReportHtml(study.task, summary, notes)),
      { browserId, label: `${label}-report`, mime: 'text/html', sourceRef: study.id });
    study.result = { ...info, counts: summary.counts, signal_counts: summary.signal_counts,
      findings: summary.findings.slice(0, 20), pages_with_heatmaps: summary.heatmaps.pages.length,
      timeline: toArtifactRef(data), report: toArtifactRef(report),
      evidence_window: { browser_id: browserId, since: study.started, until: study.ended },
      interpretation: 'These observations are usability leads. Check the timeline, network and console evidence, and ask the participant about ambiguous moments.',
    };
    study.events = [];
    study.probes.clear();
    const completed = [...studies.values()].filter((run) => run.result);
    for (const old of completed.slice(0, -20)) studies.delete(old.id);
    return study.result;
  })().catch((error: unknown) => {
    study.error = error instanceof Error ? error.message : String(error);
    throw error;
  });
  return study.finish;
}

export async function start(ctx: OpsContext, args: { browser_id?: string; task: string; max_minutes?: number }) {
  let instance = await ctx.registry.resolve(args.browser_id);
  const originalId = instance.id;
  if (opening.has(originalId) || [...studies.values()].some((run) => run.instance === instance && !run.ended)) {
    throw new AgentBrowserError('study_already_running', 'Stop the current interaction study on this browser before starting another.');
  }
  opening.add(originalId);
  try {
    const previousMode = instance.controlMode;
    let revealed = false;
    if (instance.headless === true) {
      const result = await reveal(ctx, { browser_id: instance.id, control_mode: previousMode });
      instance = await ctx.registry.resolve(String(result.browser_id));
      revealed = true;
    }
    const study: Study = {
      id: mintId('study'), task: args.task.trim(), instance, previousMode, started: Date.now(),
      events: [], dropped: 0, failedTargets: new Set(), coveredTargets: new Set(), probes: new Map(),
    };
    studies.set(study.id, study);
    study.offAttach = instance.targets.onAttached((target) => {
      // The new renderer is still paused here. Start the handshake without
      // making target-manager wait for its reply before resuming it.
      if (target.type === 'page') void install(study, target);
    });
    study.offClosed = instance.onClosed(() => { void finish(ctx, study, 'browser_closed').catch(() => {}); });
    const probes = await Promise.all(instance.targets.listPages().map((target) => install(study, target)));
    if (!probes.some(Boolean) || study.finish) {
      study.offAttach();
      study.offClosed();
      await Promise.all(probes.map((probe) => probe && removeProbe(study, probe)));
      studies.delete(study.id);
      throw new AgentBrowserError('study_unavailable', 'Could not instrument a browser tab. Open a web page and try again.');
    }
    instance.setControlMode('observe');
    study.timer = setTimeout(() => { void finish(ctx, study, 'time_limit').catch(() => {}); },
      (args.max_minutes ?? 30) * 60_000);
    study.timer.unref();
    return { study_id: study.id, browser_id: instance.id, recording: true, task: study.task,
      control_mode: instance.controlMode, revealed, instrumented_tabs: study.coveredTargets.size,
      instructions: 'Explore the Browsered window as you normally would. Tell the agent when you feel stuck or when you finish.' };
  } finally {
    opening.delete(originalId);
  }
}

export async function status(_ctx: OpsContext, args: { study_id: string }) {
  const study = getStudy(args.study_id);
  return study.result ?? { study_id: study.id, browser_id: study.instance.id, task: study.task,
    recording: !study.finish, event_count: study.events.length, dropped_events: study.dropped,
    instrumented_tabs: study.coveredTargets.size, failed_tabs: [...study.failedTargets], error: study.error };
}

export async function mark(_ctx: OpsContext, args: { study_id: string; note: string }) {
  const study = getStudy(args.study_id);
  if (study.finish) throw new AgentBrowserError('study_stopped', 'This interaction study has already stopped.');
  const at = Date.now();
  record(study, { kind: 'note', at, target: '', document: 0, route: '', note: args.note });
  return { study_id: study.id, at_ms: at - study.started };
}

export async function stop(ctx: OpsContext, args: { study_id: string; attention_screenshot_id?: string }) {
  const study = getStudy(args.study_id);
  const result = await finish(ctx, study, 'stopped');
  if (!args.attention_screenshot_id) return result;
  try {
    const prediction = await analyzeAttention(ctx, { screenshot_id: args.attention_screenshot_id, return_image: false });
    return { ...result, predicted_attention: {
      screenshot_id: args.attention_screenshot_id, overlay: prediction.overlay,
      note: 'This prediction applies to the supplied screenshot. Compare it with the measured study heatmap for the same page and layout.',
    } };
  } catch (error) {
    return { ...result, attention_error: error instanceof Error ? error.message : String(error) };
  }
}
