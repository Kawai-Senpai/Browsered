import { readFileSync } from 'node:fs';
import { toArtifactRef } from '../store/artifact-store.js';
import { AgentBrowserError, NotFoundError } from '../util/errors.js';
import { mintId } from '../util/ids.js';
import type { OpsContext } from './context.js';

export interface ProfilerArgs {
  browser_id?: string;
  target_id?: string;
}

/**
 * Read an artifact fully for in-process JSON parsing.
 *
 * `artifact.readRange` deliberately caps a single read at 4MB so a tool call
 * can never blow up the daemon; profiles, traces and heap snapshots routinely
 * exceed that, and parsing a truncated prefix yields invalid JSON. Callers here
 * have already size-checked the row.
 */
function readWholeArtifact(ctx: OpsContext, handle: string): string {
  const row = ctx.stores.artifacts.require(handle);
  return readFileSync(row.path, 'utf8');
}

async function pageOf(ctx: OpsContext, args: ProfilerArgs) {
  const instance = await ctx.registry.resolve(args.browser_id);
  const target = instance.resolveTarget(args.target_id);
  return { instance, target };
}

/* ------------------------------ CPU profile ------------------------------ */

interface CpuProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
  hitCount?: number;
  children?: number[];
}

interface CpuProfile {
  nodes: CpuProfileNode[];
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

export async function startCpu(
  ctx: OpsContext,
  args: ProfilerArgs & { sampling_interval_us?: number },
): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('profiler.cpu.start');
  if (instance.cpuProfiling.has(target.handle)) {
    throw new AgentBrowserError('already_profiling', 'A CPU profile is already running on this target.');
  }
  await target.session.send('Profiler.enable');
  if (args.sampling_interval_us) {
    await target.session.send('Profiler.setSamplingInterval', { interval: args.sampling_interval_us });
  }
  await target.session.send('Profiler.start');
  instance.cpuProfiling.set(target.handle, Date.now());
  return {
    target_id: target.handle,
    started: true,
    sampling_interval_us: args.sampling_interval_us ?? 1000,
    hint: 'Reproduce the slow interaction now, then call profiler.cpu.stop.',
  };
}

export async function stopCpu(
  ctx: OpsContext,
  args: ProfilerArgs & { save_path?: string; top?: number },
): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('profiler.cpu.stop');
  const startedAt = instance.cpuProfiling.get(target.handle);
  if (startedAt === undefined) {
    throw new AgentBrowserError('not_profiling', 'No CPU profile is running on this target.');
  }
  const { profile } = await target.session.send<{ profile: CpuProfile }>('Profiler.stop');
  instance.cpuProfiling.delete(target.handle);

  const artifact = ctx.stores.artifacts.put('cpu_profile', Buffer.from(JSON.stringify(profile), 'utf8'), {
    browserId: instance.id,
    label: 'cpu',
    mime: 'application/json',
    sourceRef: target.handle,
    meta: { url: target.info.url, started_at: startedAt },
  });

  const summary = summarizeCpuProfile(profile, Math.min(Math.max(args.top ?? 12, 1), 50));
  const out: Record<string, unknown> = {
    target_id: target.handle,
    duration_ms: Math.round((profile.endTime - profile.startTime) / 1000),
    ...summary,
    artifact: toArtifactRef(artifact),
    hint: 'Open the .cpuprofile artifact in DevTools, or drill in with profiler.cpu.top_functions.',
  };
  if (args.save_path) {
    out.saved_to = ctx.stores.artifacts.exportTo(artifact.artifact_handle, args.save_path);
  }
  return out;
}

/**
 * Fold the sample tree into self-time per function. This is the number the
 * model actually needs; the full node graph stays in the artifact.
 */
function summarizeCpuProfile(profile: CpuProfile, top: number): Record<string, unknown> {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const selfTime = new Map<number, number>();
  const totalDelta = (profile.timeDeltas ?? []).reduce((a, b) => a + b, 0);

  if (profile.samples && profile.timeDeltas) {
    for (let i = 0; i < profile.samples.length; i++) {
      const nodeId = profile.samples[i]!;
      selfTime.set(nodeId, (selfTime.get(nodeId) ?? 0) + (profile.timeDeltas[i] ?? 0));
    }
  } else {
    // No sample stream: fall back to hit counts scaled by the sampling interval.
    for (const node of profile.nodes) selfTime.set(node.id, (node.hitCount ?? 0) * 1000);
  }

  const byFunction = new Map<string, { us: number; url: string; line: number; name: string }>();
  for (const [nodeId, us] of selfTime) {
    const node = byId.get(nodeId);
    if (!node) continue;
    const frame = node.callFrame;
    const name = frame.functionName || '(anonymous)';
    const key = `${name}@${frame.url}:${frame.lineNumber}`;
    const existing = byFunction.get(key);
    if (existing) existing.us += us;
    else byFunction.set(key, { us, url: frame.url, line: frame.lineNumber + 1, name });
  }

  const ranked = [...byFunction.values()].sort((a, b) => b.us - a.us).slice(0, top);
  const totalUs = totalDelta || [...selfTime.values()].reduce((a, b) => a + b, 0) || 1;

  return {
    sample_count: profile.samples?.length ?? 0,
    top_functions: ranked.map((f) => ({
      function: f.name,
      self_time_ms: Number((f.us / 1000).toFixed(1)),
      percent: Number(((f.us / totalUs) * 100).toFixed(1)),
      location: f.url ? `${f.url}:${f.line}` : '(native)',
    })),
  };
}

export async function analyzeCpuProfile(
  ctx: OpsContext,
  args: { artifact_id: string; top?: number },
): Promise<Record<string, unknown>> {
  const row = ctx.stores.artifacts.require(args.artifact_id);
  if (row.kind !== 'cpu_profile') {
    throw new AgentBrowserError('wrong_kind', `Artifact ${args.artifact_id} is a ${row.kind}, not a cpu_profile.`);
  }
  const profile = JSON.parse(readWholeArtifact(ctx, args.artifact_id)) as CpuProfile;
  return {
    artifact_id: args.artifact_id,
    duration_ms: Math.round((profile.endTime - profile.startTime) / 1000),
    ...summarizeCpuProfile(profile, Math.min(Math.max(args.top ?? 20, 1), 100)),
  };
}

/* ------------------------------- coverage -------------------------------- */

export async function startCoverage(
  ctx: OpsContext,
  args: ProfilerArgs & { detailed?: boolean },
): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('profiler.coverage.start');
  await target.session.send('Profiler.enable');
  await target.session.send('Profiler.startPreciseCoverage', {
    callCount: args.detailed === true,
    detailed: args.detailed !== false,
  });
  return { target_id: target.handle, started: true, hint: 'Exercise the page, then call profiler.coverage.stop.' };
}

export async function stopCoverage(
  ctx: OpsContext,
  args: ProfilerArgs & { save_path?: string },
): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('profiler.coverage.stop');
  const { result } = await target.session.send<{
    result: Array<{
      scriptId: string;
      url: string;
      functions: Array<{ functionName: string; ranges: Array<{ startOffset: number; endOffset: number; count: number }> }>;
    }>;
  }>('Profiler.takePreciseCoverage');
  await target.session.trySend('Profiler.stopPreciseCoverage');

  const perScript = result
    .filter((script) => script.url)
    .map((script) => {
      let used = 0;
      let total = 0;
      for (const fn of script.functions) {
        for (const range of fn.ranges) {
          const size = range.endOffset - range.startOffset;
          // The outermost range of each function spans the whole body.
          if (range === fn.ranges[0]) total += size;
          if (range.count > 0) used += size;
        }
      }
      return {
        url: script.url,
        total_bytes: total,
        used_bytes: Math.min(used, total),
        unused_bytes: Math.max(total - used, 0),
        percent_used: total ? Number(((Math.min(used, total) / total) * 100).toFixed(1)) : null,
      };
    })
    .sort((a, b) => b.unused_bytes - a.unused_bytes);

  const artifact = ctx.stores.artifacts.put('coverage', Buffer.from(JSON.stringify(result), 'utf8'), {
    browserId: instance.id,
    label: 'coverage',
    mime: 'application/json',
    sourceRef: target.handle,
  });

  const out: Record<string, unknown> = {
    target_id: target.handle,
    script_count: perScript.length,
    total_bytes: perScript.reduce((a, s) => a + s.total_bytes, 0),
    unused_bytes: perScript.reduce((a, s) => a + s.unused_bytes, 0),
    worst_offenders: perScript.slice(0, 15),
    artifact: toArtifactRef(artifact),
  };
  if (args.save_path) {
    out.saved_to = ctx.stores.artifacts.exportTo(artifact.artifact_handle, args.save_path);
  }
  return out;
}

/* --------------------------------- heap ---------------------------------- */

/**
 * Heap snapshots arrive as a stream of chunks, so they are written straight to
 * an artifact. A large page can produce hundreds of megabytes here.
 */
export async function heapSnapshot(
  ctx: OpsContext,
  args: ProfilerArgs & { label?: string; save_path?: string; collect_garbage?: boolean },
): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('memory.heap.snapshot');
  await target.session.send('HeapProfiler.enable');
  if (args.collect_garbage !== false) {
    await target.session.trySend('HeapProfiler.collectGarbage');
  }

  const chunks: string[] = [];
  const off = target.session.on('HeapProfiler.addHeapSnapshotChunk', (params) => {
    chunks.push((params as { chunk: string }).chunk);
  });

  try {
    await target.session.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, 300_000);
  } finally {
    off();
  }

  const text = chunks.join('');
  const artifact = ctx.stores.artifacts.put('heap_snapshot', Buffer.from(text, 'utf8'), {
    browserId: instance.id,
    label: args.label ?? 'heap',
    mime: 'application/json',
    sourceRef: target.handle,
    meta: { url: target.info.url, label: args.label ?? null },
  });

  const summary = summarizeHeap(text);
  const out: Record<string, unknown> = {
    target_id: target.handle,
    label: args.label ?? null,
    ...summary,
    artifact: toArtifactRef(artifact),
    hint: 'Load the .heapsnapshot in DevTools Memory, or diff two of them with memory.heap.compare.',
  };
  if (args.save_path) {
    out.saved_to = ctx.stores.artifacts.exportTo(artifact.artifact_handle, args.save_path);
  }
  return out;
}

/** Read the node/edge counts out of the snapshot header without parsing it all. */
function summarizeHeap(text: string): Record<string, unknown> {
  try {
    const metaEnd = text.indexOf('"nodes"');
    const header = JSON.parse(`${text.slice(0, metaEnd > 0 ? metaEnd : 2000).replace(/,\s*$/, '')}}`) as {
      snapshot?: { node_count?: number; edge_count?: number };
    };
    return {
      node_count: header.snapshot?.node_count ?? null,
      edge_count: header.snapshot?.edge_count ?? null,
      snapshot_bytes: text.length,
    };
  } catch {
    return { snapshot_bytes: text.length };
  }
}

/**
 * Diff two heap snapshots by constructor. Parses only the node table and the
 * string table, never the full edge graph, so a pair of 300MB snapshots stays
 * tractable.
 */
export async function compareHeap(
  ctx: OpsContext,
  args: { before_artifact_id: string; after_artifact_id: string; top?: number },
): Promise<Record<string, unknown>> {
  const load = (handle: string): { counts: Map<string, { count: number; size: number }>; total: number } => {
    const row = ctx.stores.artifacts.require(handle);
    if (row.kind !== 'heap_snapshot') {
      throw new AgentBrowserError('wrong_kind', `Artifact ${handle} is a ${row.kind}, not a heap_snapshot.`);
    }
    if (row.size > 512 * 1024 * 1024) {
      throw new AgentBrowserError('too_large', `Snapshot ${handle} is ${row.size} bytes; comparison is capped at 512MB.`);
    }
    const parsed = JSON.parse(readWholeArtifact(ctx, handle)) as {
      snapshot: { meta: { node_fields: string[] } };
      nodes: number[];
      strings: string[];
    };

    const fields = parsed.snapshot.meta.node_fields;
    const stride = fields.length;
    const nameIndex = fields.indexOf('name');
    const sizeIndex = fields.indexOf('self_size');
    const counts = new Map<string, { count: number; size: number }>();
    let total = 0;

    for (let i = 0; i + stride <= parsed.nodes.length; i += stride) {
      const name = parsed.strings[parsed.nodes[i + nameIndex]!] ?? '(unknown)';
      const size = parsed.nodes[i + sizeIndex] ?? 0;
      total += size;
      const bucket = counts.get(name) ?? { count: 0, size: 0 };
      bucket.count++;
      bucket.size += size;
      counts.set(name, bucket);
    }
    return { counts, total };
  };

  const before = load(args.before_artifact_id);
  const after = load(args.after_artifact_id);

  const deltas: Array<{ constructor: string; count_delta: number; size_delta: number; after_count: number }> = [];
  for (const [name, afterBucket] of after.counts) {
    const beforeBucket = before.counts.get(name) ?? { count: 0, size: 0 };
    const countDelta = afterBucket.count - beforeBucket.count;
    const sizeDelta = afterBucket.size - beforeBucket.size;
    if (countDelta !== 0 || sizeDelta !== 0) {
      deltas.push({ constructor: name, count_delta: countDelta, size_delta: sizeDelta, after_count: afterBucket.count });
    }
  }
  deltas.sort((a, b) => b.size_delta - a.size_delta);

  const top = Math.min(Math.max(args.top ?? 20, 1), 100);
  const detached = deltas.filter((d) => d.constructor.startsWith('Detached'));

  return {
    before: args.before_artifact_id,
    after: args.after_artifact_id,
    total_size_before: before.total,
    total_size_after: after.total,
    size_delta: after.total - before.total,
    growth: deltas.filter((d) => d.size_delta > 0).slice(0, top),
    shrinkage: deltas.filter((d) => d.size_delta < 0).slice(-top).reverse(),
    detached_dom: detached,
    verdict:
      after.total > before.total * 1.1
        ? `Heap grew by ${Math.round((after.total - before.total) / 1024)}KB. Look at the top growth constructors${detached.length ? ' and the detached DOM nodes' : ''}.`
        : 'No significant heap growth between the two snapshots.',
  };
}

export async function collectGarbage(
  ctx: OpsContext,
  args: ProfilerArgs,
): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('memory.gc');
  await target.session.trySend('HeapProfiler.enable');
  await target.session.send('HeapProfiler.collectGarbage');
  return { target_id: target.handle, collected: true };
}

export async function heapUsage(ctx: OpsContext, args: ProfilerArgs): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  void instance;
  await target.session.trySend('Runtime.enable');
  const usage = await target.session.send<{ usedSize: number; totalSize: number }>('Runtime.getHeapUsage');
  // Chromium returns named fields here, not a {name,value} array.
  const counters = await target.session
    .send<{ documents?: number; nodes?: number; jsEventListeners?: number }>('Memory.getDOMCounters')
    .catch(() => null);
  return {
    target_id: target.handle,
    js_heap_used_bytes: usage.usedSize,
    js_heap_total_bytes: usage.totalSize,
    dom_counters: counters
      ? { documents: counters.documents ?? null, nodes: counters.nodes ?? null, event_listeners: counters.jsEventListeners ?? null }
      : null,
  };
}

/* -------------------------------- tracing -------------------------------- */

const TRACE_PRESETS: Record<string, string[]> = {
  'web-performance': [
    'devtools.timeline',
    'disabled-by-default-devtools.timeline',
    'disabled-by-default-devtools.timeline.frame',
    'blink.user_timing',
    'loading',
    'latencyInfo',
  ],
  minimal: ['devtools.timeline'],
  javascript: ['devtools.timeline', 'v8', 'v8.execute', 'disabled-by-default-v8.cpu_profiler'],
  rendering: ['devtools.timeline', 'blink', 'cc', 'gpu', 'viz'],
};

export async function startTrace(
  ctx: OpsContext,
  args: ProfilerArgs & { preset?: string; categories?: string[] },
): Promise<Record<string, unknown>> {
  const instance = await ctx.registry.resolve(args.browser_id);
  instance.requireControl('profiler.trace.start');
  if (instance.tracing) {
    throw new AgentBrowserError('already_tracing', 'A trace is already recording on this browser.');
  }

  const preset = args.preset ?? 'web-performance';
  const categories = args.categories ?? TRACE_PRESETS[preset];
  if (!categories) {
    throw new AgentBrowserError(
      'unknown_preset',
      `Unknown trace preset "${preset}". Available: ${Object.keys(TRACE_PRESETS).join(', ')}.`,
    );
  }

  // Tracing is browser-wide, so it runs on the root session, not a page.
  await instance.browserSession.send('Tracing.start', {
    traceConfig: { includedCategories: categories, recordMode: 'recordUntilFull' },
    transferMode: 'ReturnAsStream',
    streamFormat: 'json',
  });
  instance.tracing = { startedAt: Date.now(), preset, categories };

  return {
    browser_id: instance.id,
    started: true,
    preset,
    category_count: categories.length,
    hint: 'Reproduce the problem, then call profiler.trace.stop. Keep traces short: they grow fast.',
  };
}

export async function stopTrace(
  ctx: OpsContext,
  args: ProfilerArgs & { save_path?: string },
): Promise<Record<string, unknown>> {
  const instance = await ctx.registry.resolve(args.browser_id);
  instance.requireControl('profiler.trace.stop');
  const session = instance.tracing;
  if (!session) throw new AgentBrowserError('not_tracing', 'No trace is recording on this browser.');

  // Tracing.tracingComplete carries the stream handle; wait for it before reading.
  const streamHandle = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new AgentBrowserError('trace_timeout', 'Chromium did not finish the trace within 120s.'));
    }, 120_000);
    const off = instance.browserSession.on('Tracing.tracingComplete', (params) => {
      clearTimeout(timer);
      off();
      const stream = (params as { stream?: string }).stream;
      if (!stream) reject(new AgentBrowserError('no_trace_stream', 'Chromium returned no trace stream.'));
      else resolve(stream);
    });
    void instance.browserSession.send('Tracing.end').catch((err) => {
      clearTimeout(timer);
      off();
      reject(err);
    });
  });

  let eventCount = 0;
  const artifact = await ctx.stores.artifacts.putStream(
    'trace',
    {
      browserId: instance.id,
      label: 'trace',
      mime: 'application/json',
      meta: { preset: session.preset, categories: session.categories },
    },
    async (write) => {
      // Read the IO stream in bounded chunks so a large trace never lands in memory.
      for (;;) {
        const chunk = await instance.browserSession.send<{
          data: string;
          base64Encoded?: boolean;
          eof: boolean;
        }>('IO.read', { handle: streamHandle, size: 1024 * 1024 }, 60_000);
        const buffer = chunk.base64Encoded ? Buffer.from(chunk.data, 'base64') : Buffer.from(chunk.data, 'utf8');
        eventCount += countOccurrences(buffer.toString('utf8'), '"ph":');
        write(buffer);
        if (chunk.eof) break;
      }
      await instance.browserSession.trySend('IO.close', { handle: streamHandle });
    },
  );

  instance.tracing = null;
  const durationMs = Date.now() - session.startedAt;

  const out: Record<string, unknown> = {
    browser_id: instance.id,
    preset: session.preset,
    recording_duration_ms: durationMs,
    approx_event_count: eventCount,
    artifact: toArtifactRef(artifact),
    hint: 'Load the trace in chrome://tracing or the DevTools Performance panel, or run profiler.trace.long_tasks on it.',
  };
  if (args.save_path) {
    out.saved_to = ctx.stores.artifacts.exportTo(artifact.artifact_handle, args.save_path);
  }
  return out;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at >= 0) {
    count++;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

/**
 * Pull the long tasks out of a recorded trace. This answers "what hung the main
 * thread" without the model ever loading the trace.
 */
export async function longTasks(
  ctx: OpsContext,
  args: { artifact_id: string; min_duration_ms?: number; limit?: number },
): Promise<Record<string, unknown>> {
  const row = ctx.stores.artifacts.require(args.artifact_id);
  if (row.kind !== 'trace') {
    throw new AgentBrowserError('wrong_kind', `Artifact ${args.artifact_id} is a ${row.kind}, not a trace.`);
  }
  if (row.size > 512 * 1024 * 1024) {
    throw new AgentBrowserError('too_large', 'Traces over 512MB are not analyzable in-process.');
  }

  const parsed = JSON.parse(readWholeArtifact(ctx, args.artifact_id));
  const events: Array<Record<string, unknown>> = Array.isArray(parsed) ? parsed : (parsed.traceEvents ?? []);

  const minMs = args.min_duration_ms ?? 50;
  const limit = Math.min(Math.max(args.limit ?? 25, 1), 200);

  const tasks = events
    .filter((e) => {
      const name = String(e.name ?? '');
      // 'X' is a complete event; dur is in microseconds.
      return e.ph === 'X' && typeof e.dur === 'number' && (name === 'RunTask' || name === 'FunctionCall' || name === 'EvaluateScript' || name === 'V8.Execute');
    })
    .map((e) => ({
      name: String(e.name),
      duration_ms: Number(((e.dur as number) / 1000).toFixed(1)),
      start_ms: Number((((e.ts as number) ?? 0) / 1000).toFixed(1)),
      detail: (e.args as { data?: { functionName?: string; url?: string; lineNumber?: number } })?.data ?? null,
    }))
    .filter((t) => t.duration_ms >= minMs)
    .sort((a, b) => b.duration_ms - a.duration_ms);

  const totalBlocked = tasks.reduce((a, t) => a + Math.max(t.duration_ms - 50, 0), 0);

  return {
    artifact_id: args.artifact_id,
    total_events: events.length,
    long_task_count: tasks.length,
    total_blocking_time_ms: Number(totalBlocked.toFixed(1)),
    longest_task_ms: tasks[0]?.duration_ms ?? 0,
    tasks: tasks.slice(0, limit),
    verdict: tasks.length
      ? `${tasks.length} tasks over ${minMs}ms. The longest ran ${tasks[0]!.duration_ms}ms; anything above ~50ms is a visible jank frame.`
      : `No task exceeded ${minMs}ms. The main thread was not the bottleneck.`,
  };
}

/* ----------------------------- trace summary ----------------------------- */

/** Event names worth calling out, grouped by what they mean for a fix. */
const TRACE_SIGNALS: Record<string, RegExp> = {
  script: /^(?:FunctionCall|EvaluateScript|V8\.Execute|FireAnimationFrame|TimerFire|EventDispatch)$/,
  style: /^(?:UpdateLayoutTree|RecalculateStyles|Blink\.Style\.UpdateTime)$/,
  layout: /^(?:Layout|LocalFrameView::UpdateStyleAndLayout)$/,
  paint: /^(?:Paint|LocalFrameView::RunPaintLifecyclePhase)$/,
  raster: /^(?:RasterTask|GpuRasterBuffer::Playback)$/,
  gpu_render_passes: /^SkiaOutputSurfaceImplOnGpu::FinishPaintRenderPass$/,
  gpu_swap: /^SkiaOutputSurfaceImplOnGpu::SwapBuffers$/,
  video_decode: /VideoDecoder|DoDecode|VideoFrame/,
  image_decode: /^(?:ImageDecodeTask|Decode Image|ImageFrameGenerator::decode)/,
};

/**
 * Where a recorded trace spent its time, by thread and by event, with a
 * verdict. profiler.trace.long_tasks only looks at main-thread tasks, so a
 * page that stutters because the GPU process is saturated (CSS filters or
 * blend modes on playing video, big blurred layers re-rastered on scroll)
 * reports "no long tasks" and the cause stays hidden. This is the view that
 * tells the two apart.
 */
export async function traceSummary(
  ctx: OpsContext,
  args: { artifact_id: string; top?: number },
): Promise<Record<string, unknown>> {
  const row = ctx.stores.artifacts.require(args.artifact_id);
  if (row.kind !== 'trace') {
    throw new AgentBrowserError('wrong_kind', `Artifact ${args.artifact_id} is a ${row.kind}, not a trace.`);
  }
  if (row.size > 512 * 1024 * 1024) {
    throw new AgentBrowserError('too_large', 'Traces over 512MB are not analyzable in-process.');
  }
  const top = Math.min(Math.max(args.top ?? 6, 1), 25);
  const parsed = JSON.parse(readWholeArtifact(ctx, args.artifact_id));
  const events: Array<Record<string, any>> = Array.isArray(parsed) ? parsed : (parsed.traceEvents ?? []);

  const threadNames = new Map<string, string>();
  const processNames = new Map<number, string>();
  for (const e of events) {
    if (e.ph !== 'M') continue;
    if (e.name === 'thread_name') threadNames.set(`${e.pid}:${e.tid}`, String(e.args?.name ?? ''));
    if (e.name === 'process_name') processNames.set(e.pid, String(e.args?.name ?? ''));
  }

  // Complete events per thread, in time order, to separate top-level time
  // (real busy time) from nested events (which would double count).
  const perThread = new Map<string, Array<{ ts: number; dur: number; name: string }>>();
  let t0 = Infinity;
  let t1 = -Infinity;
  const signalMs: Record<string, number> = Object.fromEntries(Object.keys(TRACE_SIGNALS).map((k) => [k, 0]));
  for (const e of events) {
    if (e.ph !== 'X' || typeof e.dur !== 'number' || typeof e.ts !== 'number') continue;
    const key = `${e.pid}:${e.tid}`;
    let list = perThread.get(key);
    if (!list) perThread.set(key, (list = []));
    const name = String(e.name ?? '');
    list.push({ ts: e.ts, dur: e.dur, name });
    t0 = Math.min(t0, e.ts);
    t1 = Math.max(t1, e.ts + e.dur);
    for (const [signal, re] of Object.entries(TRACE_SIGNALS)) if (re.test(name)) signalMs[signal]! += e.dur / 1000;
  }
  const spanMs = Number.isFinite(t0) ? (t1 - t0) / 1000 : 0;
  if (!spanMs) {
    return { artifact_id: args.artifact_id, total_events: events.length, verdict: 'The trace has no timed events. Was anything happening while it recorded?' };
  }

  const threads = [...perThread.entries()].map(([key, list]) => {
    list.sort((a, b) => a.ts - b.ts || b.dur - a.dur);
    let busy = 0;
    let openUntil = -Infinity;
    const byName = new Map<string, number>();
    for (const ev of list) {
      if (ev.ts >= openUntil) {
        busy += ev.dur;
        openUntil = ev.ts + ev.dur;
      }
      byName.set(ev.name, (byName.get(ev.name) ?? 0) + ev.dur);
    }
    const pid = Number(key.split(':')[0]);
    return {
      thread: threadNames.get(key) || `tid ${key.split(':')[1]}`,
      process: processNames.get(pid) || `pid ${pid}`,
      busy_ms: Number((busy / 1000).toFixed(1)),
      busy_share: Number((busy / 1000 / spanMs).toFixed(3)),
      top_events: [...byName.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, top)
        .map(([name, us]) => ({ name, ms: Number((us / 1000).toFixed(1)) })),
    };
  });
  threads.sort((a, b) => b.busy_ms - a.busy_ms);

  const share = (re: RegExp) => Math.max(0, ...threads.filter((t) => re.test(t.thread)).map((t) => t.busy_share));
  const main = share(/^CrRendererMain$/);
  const gpu = share(/^CrGpuMain$/);
  const compositor = share(/^(?:Compositor|VizCompositorThread)$/);
  const round = (n: number) => Number(n.toFixed(1));
  const signals = Object.fromEntries(Object.entries(signalMs).map(([k, v]) => [k, round(v)]));

  const findings: string[] = [];
  if (gpu >= 0.4 && gpu > main * 1.5) {
    findings.push(
      `GPU-bound: the GPU main thread was busy ${Math.round(gpu * 100)}% of the time against ${Math.round(main * 100)}% for the page's main thread. ` +
        'Usual causes: CSS filter, backdrop-filter or mix-blend-mode on large or video layers (each forces an offscreen pass every frame), ' +
        'nested rounded clips around moving video, big blurred shadows on layers whose scale animates, too many full-screen composited layers. ' +
        'SwapBuffers and Present also include waiting for the display, so compare with a trace of the page standing still.',
    );
  }
  if (main >= 0.5) {
    const heavy = ['script', 'style', 'layout', 'paint'].sort((a, b) => signalMs[b]! - signalMs[a]!)[0];
    findings.push(
      `Main-thread bound: the renderer main thread was busy ${Math.round(main * 100)}% of the time, mostly ${heavy}. ` +
        (heavy === 'script' ? 'Run profiler.trace.long_tasks and profiler.cpu.start for the functions.' : 'Look for layout reads inside scroll or animation handlers, and for animating properties other than transform and opacity.'),
    );
  }
  if (signalMs.video_decode! > spanMs * 0.05) {
    findings.push(`Video decoding took ${round(signalMs.video_decode!)} ms (${Math.round((signalMs.video_decode! / spanMs) * 100)}% of the recording): play fewer clips at once and encode them closer to their display size.`);
  }
  if (signalMs.raster! > spanMs * 0.15) {
    findings.push(`Rasterisation took ${round(signalMs.raster!)} ms: content is being repainted while it moves. Promote moving elements (will-change: transform) and avoid animating scale on layers with blur or large text.`);
  }
  if (!findings.length) {
    findings.push(`No thread was saturated (page main ${Math.round(main * 100)}%, GPU ${Math.round(gpu * 100)}%, compositor ${Math.round(compositor * 100)}%). If frames still drop, look at the worst individual frames with profiler.scroll_jank or profiler.trace.long_tasks.`);
  }

  return {
    artifact_id: args.artifact_id,
    total_events: events.length,
    recording_ms: round(spanMs),
    busy_share: { renderer_main: main, gpu_main: gpu, compositor },
    signals_ms: signals,
    threads: threads.slice(0, 8),
    verdict: findings.join(' '),
  };
}

/* ---------------------------- scroll jank probe --------------------------- */

/**
 * In-page probe: scrolls from top to bottom one step per frame and records how
 * long each frame took, bucketed by page section, plus the long-animation-frame
 * entries (with the scripts responsible) where Chromium reports them.
 */
function scrollJankScript(o: { sections: string; step: number; settle: number; jankMs: number | null; maxFrames: number }): string {
  return `(async () => {
  const o = ${JSON.stringify(o)};
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const root = document.scrollingElement || document.documentElement;
  const startY = root.scrollTop;
  root.scrollTop = 0;
  await sleep(o.settle);
  // Refresh interval from idle frames, so the jank bar fits 60, 120 and 144 Hz screens.
  const idle = [];
  let last = await raf();
  for (let i = 0; i < 24; i++) { const now = await raf(); idle.push(now - last); last = now; }
  idle.sort((a, b) => a - b);
  const refresh = idle[idle.length >> 1] || 16.7;
  const jankMs = o.jankMs ?? Math.max(1.7 * refresh, 20);
  const label = (el) => {
    const h = el.querySelector('h1,h2,h3');
    return (el.id ? '#' + el.id : '') || el.getAttribute('aria-label') || (h && h.textContent.trim().slice(0, 40)) || (el.tagName.toLowerCase() + (el.classList[0] ? '.' + el.classList[0] : ''));
  };
  const sections = [...document.querySelectorAll(o.sections)]
    .filter((el) => el.offsetHeight > 0)
    .map((el) => { const r = el.getBoundingClientRect(); return { name: label(el), top: r.top + root.scrollTop, bottom: r.bottom + root.scrollTop }; });
  const loaf = [];
  let po = null;
  try {
    po = new PerformanceObserver((l) => l.getEntries().forEach((e) => loaf.push({ t: e.startTime, d: e.duration, b: e.blockingDuration, scripts: (e.scripts || []).slice(0, 3).map((s) => (s.sourceFunctionName || s.invoker || '?') + ' @ ' + String(s.sourceURL || '').split('/').pop() + ' ' + Math.round(s.duration) + 'ms') })));
    po.observe({ type: 'long-animation-frame', buffered: false });
  } catch {}
  const total = Math.max(0, root.scrollHeight - innerHeight);
  const frames = [];
  let y = 0;
  last = await raf();
  while (y < total && frames.length < o.maxFrames) {
    y = Math.min(total, y + o.step);
    root.scrollTop = y;
    const now = await raf();
    frames.push({ y: root.scrollTop, dt: now - last, t: now });
    last = now;
  }
  await sleep(150);
  po && po.disconnect();
  root.scrollTop = startY;
  const stats = (list) => {
    const d = list.map((f) => f.dt).sort((a, b) => a - b);
    const q = (p) => Math.round((d[Math.min(d.length - 1, Math.floor(p * d.length))] || 0) * 10) / 10;
    return { frames: d.length, p50_ms: q(0.5), p95_ms: q(0.95), max_ms: Math.round(d[d.length - 1] || 0), janky: list.filter((f) => f.dt > jankMs).length };
  };
  const mid = innerHeight / 2;
  const sectionOf = (fy) => { const s = sections.find((s) => fy + mid >= s.top && fy + mid < s.bottom); return s ? s.name : null; };
  const bySection = sections.map((s) => ({ section: s.name, ...stats(frames.filter((f) => f.y + mid >= s.top && f.y + mid < s.bottom)) })).filter((s) => s.frames);
  const worst = [...frames].sort((a, b) => b.dt - a.dt).slice(0, 8).map((f) => {
    // The long-animation-frame entry that overlaps this frame's interval the most.
    let l = null, best = 0;
    for (const e of loaf) {
      const overlap = Math.min(e.t + e.d, f.t + 4) - Math.max(e.t, f.t - f.dt);
      if (overlap > best) { best = overlap; l = e; }
    }
    return { y: Math.round(f.y), section: sectionOf(f.y), ms: Math.round(f.dt), blocking_ms: l ? Math.round(l.b) : null, scripts: l ? l.scripts : [] };
  });
  return {
    refresh_ms: Math.round(refresh * 10) / 10, jank_threshold_ms: Math.round(jankMs * 10) / 10, scroll_height: Math.round(total),
    truncated: y < total, overall: stats(frames), by_section: bySection, worst_frames: worst,
    long_animation_frames_supported: !!po, smooth_scroll_library: document.documentElement.classList.contains('lenis') ? 'lenis' : null,
    hidden: document.hidden,
  };
})()`;
}

export async function scrollJank(
  ctx: OpsContext,
  args: ProfilerArgs & { sections?: string; step_px?: number; settle_ms?: number; jank_ms?: number; max_frames?: number },
): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('profiler.scroll_jank');
  const opts = {
    sections: args.sections ?? 'main > section, main > article, main > header, body > section, body > footer, footer, [data-section]',
    step: Math.min(Math.max(args.step_px ?? 14, 2), 400),
    settle: Math.min(Math.max(args.settle_ms ?? 1500, 0), 30_000),
    jankMs: args.jank_ms ?? null,
    maxFrames: Math.min(Math.max(args.max_frames ?? 3000, 60), 20_000),
  };
  const response = await target.session.send<{ result: { value?: any }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
    'Runtime.evaluate',
    { expression: scrollJankScript(opts), awaitPromise: true, returnByValue: true, userGesture: true },
    opts.settle + opts.maxFrames * 60 + 30_000,
  );
  if (response.exceptionDetails) {
    throw new AgentBrowserError('probe_failed', response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  }
  const r = response.result.value as Record<string, any>;
  const sectionsSorted = [...(r.by_section ?? [])].sort((a, b) => b.janky / b.frames - a.janky / a.frames);
  const worstSection = sectionsSorted[0];
  const scriptless = (r.worst_frames ?? []).filter((f: any) => !f.scripts?.length).length;
  const notes: string[] = [];
  if (r.hidden) notes.push('The tab was hidden while measuring, so Chromium throttled frames: bring it to the front (browser.reveal) and run again.');
  if (r.overall?.frames) {
    notes.push(`${r.overall.janky} of ${r.overall.frames} frames went over ${r.jank_threshold_ms} ms (display refresh ${r.refresh_ms} ms).`);
  }
  if (worstSection && worstSection.janky) {
    notes.push(`Worst section: ${worstSection.section} (${worstSection.janky} janky of ${worstSection.frames}, p95 ${worstSection.p95_ms} ms).`);
  }
  if (scriptless >= 4) {
    notes.push('Most of the slowest frames ran no script, so the cost is rendering (style, paint, raster, GPU compositing or video decode): record profiler.trace.start{preset:"rendering"} while scrolling, then profiler.trace.summary on it.');
  } else if ((r.worst_frames ?? []).some((f: any) => f.scripts?.length)) {
    notes.push('Scripts appear in the slowest frames: see worst_frames[].scripts, then profiler.cpu.start for detail.');
  }
  return {
    target_id: target.handle,
    ...r,
    verdict: notes.join(' ') || 'Scrolling stayed within the frame budget.',
    hint: 'The page is scrolled programmatically, one step per frame, then put back where it was. Numbers from a background or emulated tab run slower than on a real screen: compare runs against each other, not against 16.7 ms.',
  };
}

/* ------------------------------- metrics --------------------------------- */

export async function metrics(ctx: OpsContext, args: ProfilerArgs): Promise<Record<string, unknown>> {
  const { instance, target } = await pageOf(ctx, args);
  void instance;
  await target.session.trySend('Performance.enable');
  const { metrics: raw } = await target.session.send<{ metrics: Array<{ name: string; value: number }> }>(
    'Performance.getMetrics',
  );
  const byName = Object.fromEntries(raw.map((m) => [m.name, m.value]));

  return {
    target_id: target.handle,
    js_heap_used_bytes: byName.JSHeapUsedSize ?? null,
    js_heap_total_bytes: byName.JSHeapTotalSize ?? null,
    documents: byName.Documents ?? null,
    dom_nodes: byName.Nodes ?? null,
    event_listeners: byName.JSEventListeners ?? null,
    layout_count: byName.LayoutCount ?? null,
    recalc_style_count: byName.RecalcStyleCount ?? null,
    layout_duration_ms: byName.LayoutDuration === undefined ? null : Math.round(byName.LayoutDuration * 1000),
    recalc_style_duration_ms:
      byName.RecalcStyleDuration === undefined ? null : Math.round(byName.RecalcStyleDuration * 1000),
    script_duration_ms: byName.ScriptDuration === undefined ? null : Math.round(byName.ScriptDuration * 1000),
    task_duration_ms: byName.TaskDuration === undefined ? null : Math.round(byName.TaskDuration * 1000),
    all: byName,
  };
}

export async function processInfo(ctx: OpsContext, args: ProfilerArgs): Promise<Record<string, unknown>> {
  const instance = await ctx.registry.resolve(args.browser_id);
  const info = await instance.browserSession
    .send<{ processInfo: Array<{ type: string; id: number; cpuTime: number }> }>('SystemInfo.getProcessInfo')
    .catch(() => null);
  if (!info) {
    throw new AgentBrowserError('unsupported', 'This Chromium does not expose SystemInfo.getProcessInfo.');
  }
  return {
    browser_id: instance.id,
    browser_pid: instance.pid,
    process_count: info.processInfo.length,
    processes: info.processInfo
      .map((p) => ({ type: p.type, pid: p.id, cpu_time_seconds: Number(p.cpuTime.toFixed(2)) }))
      .sort((a, b) => b.cpu_time_seconds - a.cpu_time_seconds),
  };
}

/* ------------------------------ debug bundle ----------------------------- */

const BUNDLE_PRESETS: Record<string, { description: string; cpu: boolean; trace: string | null; heap: boolean }> = {
  cpu: { description: 'CPU sampling profile only.', cpu: true, trace: null, heap: false },
  'slow-page': { description: 'CPU profile plus a web-performance trace.', cpu: true, trace: 'web-performance', heap: false },
  hang: { description: 'Trace and CPU profile, for a frozen main thread.', cpu: true, trace: 'web-performance', heap: false },
  'memory-leak': { description: 'Heap snapshots either side of the repro.', cpu: false, trace: null, heap: true },
  full: { description: 'Everything: CPU, trace and heap.', cpu: true, trace: 'web-performance', heap: true },
};

/**
 * Preset-driven profiling: one call arms every recorder that matters for the
 * named problem, so the model does not have to know Chrome's trace categories.
 */
export async function startProfile(
  ctx: OpsContext,
  args: ProfilerArgs & { preset?: string },
): Promise<Record<string, unknown>> {
  const name = args.preset ?? 'slow-page';
  const preset = BUNDLE_PRESETS[name];
  if (!preset) {
    throw new AgentBrowserError(
      'unknown_preset',
      `Unknown profile preset "${name}". Available: ${Object.keys(BUNDLE_PRESETS).join(', ')}.`,
    );
  }
  const { instance, target } = await pageOf(ctx, args);
  instance.requireControl('profile.start');
  if (instance.profileSession) {
    throw new AgentBrowserError('already_profiling', `Profile ${instance.profileSession.id} is already running.`);
  }

  const id = mintId('prof');
  const started: string[] = [];
  const before: string[] = [];

  if (preset.heap) {
    const snapshot = await heapSnapshot(ctx, { ...args, label: `${id}-before` });
    before.push(String((snapshot.artifact as Record<string, unknown>).artifact_id));
    started.push('heap snapshot (before)');
  }
  if (preset.cpu) {
    await startCpu(ctx, args);
    started.push('cpu profile');
  }
  if (preset.trace) {
    await startTrace(ctx, { ...args, preset: preset.trace });
    started.push(`trace (${preset.trace})`);
  }

  instance.profileSession = {
    id,
    preset: name,
    startedAt: Date.now(),
    targetHandle: target.handle,
    cpu: preset.cpu,
    trace: preset.trace !== null,
    heap: preset.heap,
    beforeArtifacts: before,
  };

  return {
    browser_id: instance.id,
    profile_id: id,
    preset: name,
    description: preset.description,
    recording: started,
    note: 'Network and console recording were already running; they will be included in the bundle.',
    hint: 'Reproduce the problem now, then call profile.stop.',
  };
}

export async function stopProfile(
  ctx: OpsContext,
  args: ProfilerArgs & { save_path?: string },
): Promise<Record<string, unknown>> {
  const instance = await ctx.registry.resolve(args.browser_id);
  instance.requireControl('profile.stop');
  const session = instance.profileSession;
  if (!session) throw new AgentBrowserError('not_profiling', 'No profile session is running.');
  instance.profileSession = null;

  const targetArgs = { ...args, target_id: session.targetHandle };
  const artifacts: Record<string, unknown> = {};
  const summary: Record<string, unknown> = {};

  if (session.cpu) {
    const cpu = await stopCpu(ctx, targetArgs);
    artifacts.cpu_profile = cpu.artifact;
    summary.top_functions = cpu.top_functions;
    summary.cpu_duration_ms = cpu.duration_ms;
  }
  if (session.trace) {
    const trace = await stopTrace(ctx, args);
    artifacts.trace = trace.artifact;
    const tasks = await longTasks(ctx, {
      artifact_id: String((trace.artifact as Record<string, unknown>).artifact_id),
    }).catch(() => null);
    if (tasks) {
      summary.long_task_count = tasks.long_task_count;
      summary.longest_task_ms = tasks.longest_task_ms;
      summary.total_blocking_time_ms = tasks.total_blocking_time_ms;
    }
  }
  if (session.heap) {
    const after = await heapSnapshot(ctx, { ...targetArgs, label: `${session.id}-after` });
    artifacts.heap_after = after.artifact;
    const beforeId = session.beforeArtifacts[0];
    if (beforeId) {
      artifacts.heap_before = { artifact_id: beforeId };
      const diff = await compareHeap(ctx, {
        before_artifact_id: beforeId,
        after_artifact_id: String((after.artifact as Record<string, unknown>).artifact_id),
      }).catch(() => null);
      if (diff) {
        summary.heap_size_delta = diff.size_delta;
        summary.heap_verdict = diff.verdict;
        summary.detached_dom = diff.detached_dom;
      }
    }
  }

  // Everything the recorders captured during the window, without re-asking Chrome.
  const since = session.startedAt;
  const requests = ctx.stores.network.list({ browserId: instance.id, since, limit: 5000 });
  const failures = requests.filter((r) => r.error_text || (r.status !== null && r.status >= 400));
  const errors = ctx.stores.console.listEntries({ browserId: instance.id, since, level: 'error', limit: 500 });
  const exceptions = ctx.stores.console.listExceptions({ browserId: instance.id, since, limit: 500 });

  const manifest = {
    profile_id: session.id,
    preset: session.preset,
    started_at: new Date(session.startedAt).toISOString(),
    ended_at: new Date().toISOString(),
    duration_ms: Date.now() - session.startedAt,
    artifacts,
    summary,
    network: { total: requests.length, failed: failures.length },
    console: { errors: errors.length, exceptions: exceptions.length },
  };

  const bundle = ctx.stores.artifacts.put('debug_bundle', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), {
    browserId: instance.id,
    label: session.preset,
    mime: 'application/json',
    meta: { profile_id: session.id },
  });

  const out: Record<string, unknown> = {
    browser_id: instance.id,
    profile_id: session.id,
    preset: session.preset,
    duration_ms: manifest.duration_ms,
    ...summary,
    network_requests: requests.length,
    network_failures: failures.length,
    console_errors: errors.length,
    exceptions: exceptions.length,
    artifacts,
    manifest: toArtifactRef(bundle),
    hint: 'Drill in with profiler.cpu.analyze, profiler.trace.long_tasks, network.summarize or console.query.',
  };
  if (args.save_path) {
    out.saved_to = ctx.stores.artifacts.exportTo(bundle.artifact_handle, args.save_path);
  }
  return out;
}

export async function profileStatus(ctx: OpsContext, args: ProfilerArgs): Promise<Record<string, unknown>> {
  const instance = await ctx.registry.resolve(args.browser_id);
  const session = instance.profileSession;
  return {
    browser_id: instance.id,
    profiling: session !== null,
    ...(session
      ? {
          profile_id: session.id,
          preset: session.preset,
          running_for_ms: Date.now() - session.startedAt,
          recording: {
            cpu: session.cpu,
            trace: session.trace,
            heap: session.heap,
          },
        }
      : {}),
    cpu_profiles_running: [...instance.cpuProfiling.keys()],
    tracing: instance.tracing !== null,
  };
}

export function requireArtifact(ctx: OpsContext, handle: string): void {
  if (!ctx.stores.artifacts.get(handle)) throw new NotFoundError('artifact', handle);
}
