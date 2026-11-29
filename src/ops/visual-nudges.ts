import type { BrowserInstance } from '../browser/instance.js';
import type { ManagedTarget } from '../browser/target-manager.js';
import type { OpsContext } from './context.js';
import { DESIGN_AUDIT } from './design-audit.js';

const actionTools = new Set(['page.navigate', 'page.reload', 'page.back', 'page.forward', 'page.click',
  'page.scroll', 'page.snapshot', 'page.screenshot', 'page.set_viewport', 'device.preset']);
const signals = [
  'clipped_control', 'covered_control', 'overlapping_text', 'covered_text', 'clipped_text_content',
  'low_text_contrast', 'document_horizontal_overflow',
] as const;

interface NudgeSettings {
  ignore: string[];
  last: Map<string, number>;
  shown: Set<string>;
}

const settings = new WeakMap<BrowserInstance, NudgeSettings>();

export async function configure(ctx: OpsContext, args: {
  browser_id?: string;
  enabled?: boolean;
  ignore_selectors?: string[];
}) {
  const instance = await ctx.registry.resolve(args.browser_id);
  if (args.enabled === false) settings.delete(instance);
  else if (args.enabled === true || (args.ignore_selectors && settings.has(instance))) {
    settings.set(instance, { ignore: args.ignore_selectors ?? settings.get(instance)?.ignore ?? [],
      last: new Map(), shown: new Set() });
  }
  return { browser_id: instance.id, enabled: settings.has(instance),
    ignore_selectors: settings.get(instance)?.ignore ?? [],
    checked_after: [...actionTools],
    scope: 'Current visible viewport. Findings are leads for visual inspection.' };
}

async function inspect(target: ManagedTarget, set: NudgeSettings) {
  const now = Date.now();
  if (now - (set.last.get(target.handle) ?? 0) < 900) return;
  set.last.set(target.handle, now);
  const options = JSON.stringify({ live: true, ignore_selectors: set.ignore });
  const { result, exceptionDetails } = await target.session.send<{
    result: { value?: { route: string; width: number; findings: Record<string, Array<Record<string, unknown>>> } };
    exceptionDetails?: unknown;
  }>('Runtime.evaluate', {
    expression: `document.hidden || !document.body ? null : ({
      route: location.origin + location.pathname, width: document.documentElement.clientWidth,
      findings: (${DESIGN_AUDIT})(${options},document.documentElement.clientWidth).findings
    })`,
    returnByValue: true,
    awaitPromise: false,
  }, 450);
  const data = result.value;
  if (exceptionDetails || !data?.findings) return;
  if (set.shown.size > 500) set.shown.clear();
  const candidates = signals.flatMap((signal) => (data.findings[signal] ?? []).slice(0, 1).map((evidence) => ({ signal, ...evidence })));
  const fresh = candidates.filter((candidate) => {
    const key = JSON.stringify([data.route, data.width, candidate]);
    if (set.shown.has(key)) return false;
    set.shown.add(key);
    return true;
  });
  if (!fresh.length) return;
  return { viewport_width: data.width, findings: fresh,
    verify: 'Use visual.inspect_target on the named selector or visual.review at the affected width. Check the design intent before changing anything.' };
}

/** Optional evidence added to existing tool responses without changing their outcome. */
export async function afterVisualAction(ctx: OpsContext, tool: string, payload: Record<string, unknown>) {
  if (!actionTools.has(tool) || typeof payload.target_id !== 'string' || payload.error || payload.http_error) return;
  for (const browser of ctx.registry.list()) {
    const set = settings.get(browser);
    if (!set || browser.controlMode === 'observe' || browser.controlMode === 'paused') continue;
    const target = browser.targets.get(payload.target_id);
    if (!target || target.type !== 'page' || !/^https?:\/\//i.test(target.info.url)) continue;
    // A page failing to answer this read should never fail the original call.
    return inspect(target, set).catch(() => undefined);
  }
}
