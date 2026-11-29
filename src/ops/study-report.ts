export interface StudyControl {
  id: number;
  tag: string;
  role: string;
  label: string;
  disabled: boolean;
}

export interface StudyEvent {
  kind: 'navigation' | 'visibility' | 'move' | 'click' | 'disabled_attempt' | 'hover' |
    'no_visible_response' | 'scroll' | 'wheel' | 'focus' | 'slow_input' | 'note';
  at: number;
  route: string;
  target: string;
  document: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  viewport?: number;
  control?: StudyControl;
  duration?: number;
  clicked?: boolean;
  buttons?: number;
  keyboard?: boolean;
  hidden?: boolean;
  scroll?: number;
  scroller?: number;
  delta?: number;
  depth?: number;
  note?: string;
}

interface Finding {
  signal: string;
  at_ms: number;
  route: string;
  target_id: string;
  evidence: string;
  control?: StudyControl;
}

const GRID_WIDTH = 16;
const GRID_HEIGHT = 28;
const CELLS = GRID_WIDTH * GRID_HEIGHT;

export function summarizeStudy(events: StudyEvent[], start: number) {
  const counts: Partial<Record<StudyEvent['kind'], number>> = {};
  const totals: Record<string, number> = {};
  const findings: Finding[] = [];
  const maps = new Map<string, { route: string; viewport_width: number; document_height: number; movement: number[]; clicks: number[] }>();
  const routeStats = new Map<string, { route: string; first_event_ms: number; first_click_ms?: number; deepest_root_scroll: number }>();
  const clickBursts = new Map<string, { start: number; count: number }>();
  const scrollRuns = new Map<string, { start: number; direction: number; reversals: number }>();
  const navigation = new Map<string, StudyEvent[]>();

  function flag(event: StudyEvent, signal: string, evidence: string) {
    totals[signal] = (totals[signal] ?? 0) + 1;
    if (findings.length < 250) findings.push({
      signal, at_ms: event.at - start, target_id: event.target, route: event.route, evidence,
      ...(event.control ? { control: event.control } : {}),
    });
  }
  for (const event of events) {
    counts[event.kind] = (counts[event.kind] ?? 0) + 1;
    if (event.route) {
      let stats = routeStats.get(event.route);
      if (!stats) {
        stats = { route: event.route, first_event_ms: event.at - start, deepest_root_scroll: 0 };
        routeStats.set(event.route, stats);
      }
      if (event.kind === 'click' && stats.first_click_ms === undefined) stats.first_click_ms = event.at - start;
      if (event.kind === 'scroll' && event.scroller === 0) {
        stats.deepest_root_scroll = Math.max(stats.deepest_root_scroll, event.depth ?? 0);
      }
    }
    if ((event.kind === 'move' || event.kind === 'click') && event.width && event.height &&
      event.viewport && event.x !== undefined && event.y !== undefined) {
      const key = JSON.stringify([event.route, event.viewport, event.height]);
      let map = maps.get(key);
      if (!map && maps.size < 30) {
        map = { route: event.route, viewport_width: event.viewport, document_height: event.height,
          movement: new Array<number>(CELLS).fill(0), clicks: new Array<number>(CELLS).fill(0) };
        maps.set(key, map);
      }
      if (map) {
        const x = Math.max(0, Math.min(GRID_WIDTH - 1, Math.floor(event.x * GRID_WIDTH / event.width)));
        const y = Math.max(0, Math.min(GRID_HEIGHT - 1, Math.floor(event.y * GRID_HEIGHT / event.height)));
        const bins = event.kind === 'click' ? map.clicks : map.movement;
        const cell = y * GRID_WIDTH + x;
        bins[cell] = bins[cell]! + 1;
      }
    }
    const documentKey = `${event.target}:${event.document}:${event.route}`;
    switch (event.kind) {
      case 'hover':
        if ((event.duration ?? 0) >= 1200 && !event.clicked) {
          flag(event, 'dwell_without_click', `Pointer remained over the control for ${event.duration} ms without a click during that hover.`);
        }
        break;
      case 'disabled_attempt':
        flag(event, 'disabled_control_attempt', 'A primary pointer press landed on a disabled control.');
        break;
      case 'no_visible_response':
        flag(event, 'no_visible_response', 'No DOM mutation, form change, navigation, or root scroll was observed within 850 ms after the click.');
        break;
      case 'slow_input':
        flag(event, 'slow_click_to_paint', `Chromium Event Timing reported ${event.duration} ms for this click.`);
        break;
      case 'click': {
        if (!event.control || event.keyboard) break;
        const key = `${documentKey}:${event.control.id}`;
        let burst = clickBursts.get(key);
        if (!burst || event.at - burst.start > 1200) {
          burst = { start: event.at, count: 0 };
          clickBursts.set(key, burst);
        }
        if (++burst.count === 3) flag(event, 'repeated_clicks', 'The same control received three clicks within 1.2 seconds.');
        break;
      }
      case 'scroll': {
        if (Math.abs(event.delta ?? 0) < 40) break;
        const key = `${documentKey}:${event.scroller}`;
        const direction = Math.sign(event.delta!);
        const run = scrollRuns.get(key);
        if (!run || event.at - run.start > 10_000) {
          scrollRuns.set(key, { start: event.at, direction, reversals: 0 });
        } else if (run.direction !== direction) {
          run.direction = direction;
          if (++run.reversals === 3) flag(event, 'scroll_reversals', 'Scroll direction reversed three times on the same container within ten seconds.');
        }
        break;
      }
      case 'navigation': {
        const recent = navigation.get(event.target) ?? [];
        const previous = recent.at(-1);
        if (previous?.route === event.route) break;
        if (recent.at(-2)?.route === event.route && previous && event.at - previous.at <= 5000) {
          flag(event, 'quick_return', 'The browser returned to the previous route within five seconds.');
        }
        navigation.set(event.target, [...recent.slice(-1), event]);
        break;
      }
    }
  }
  return { counts, signal_counts: totals, findings, routes: [...routeStats.values()],
    heatmaps: { columns: GRID_WIDTH, rows: GRID_HEIGHT, pages: [...maps.values()] } };
}

type StudySummary = ReturnType<typeof summarizeStudy>;
const escape = (text: string) => text.replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function studyReportHtml(task: string, summary: StudySummary, notes: StudyEvent[]): string {
  function grid(cells: number[], label: string, color: string): string {
    const maximum = Math.max(1, ...cells);
    return `<figure><figcaption>${label}</figcaption><div class="grid" role="img" aria-label="${label}">${cells.map((count) =>
      `<i style="background:${color};opacity:${count ? 0.2 + 0.8 * Math.sqrt(count / maximum) : 0.05}" title="${count}"></i>`).join('')}</div></figure>`;
  }
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browsered interaction study</title><style>
:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}body{margin:0;background:Canvas;color:CanvasText}
main{max-width:1050px;padding:2rem clamp(1rem,4vw,3rem);margin:auto}h1{margin:0}h2{margin-bottom:.35rem}
.row{display:flex;gap:1rem;flex-wrap:wrap}.grid{display:grid;grid-template-columns:repeat(${GRID_WIDTH},1fr);
gap:1px;width:min(310px,75vw);aspect-ratio:16/20;background:Canvas;outline:1px solid GrayText}figure{margin:0}
article{padding:1rem;margin:1rem 0;border:1px solid GrayText;border-radius:8px;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%;text-align:left}th,td{padding:.5rem;border-bottom:1px solid GrayText}
td:first-child{white-space:nowrap}small{color:GrayText}
</style><main><h1>${escape(task)}</h1><p>Signals describe observed browser behavior. Use the event timeline and participant feedback to check your interpretation.</p>
<h2>Interaction signals</h2>
${summary.findings.length ? `<table><thead><tr><th>Time</th><th>Evidence</th></tr></thead><tbody>${summary.findings.map((f) =>
  `<tr><td>${(f.at_ms / 1000).toFixed(1)} s</td><td>${escape(f.evidence)}${f.control?.label ? ` <strong>${escape(f.control.label)}</strong>` : ''}<br><small>${escape(f.route)}</small></td></tr>`).join('')}</tbody></table>` : '<p>No signals matched these thresholds.</p>'}
${notes.length ? `<h2>Participant notes</h2><ul>${notes.map((note) => `<li>${escape(note.note ?? '')}</li>`).join('')}</ul>` : ''}
<h2>Measured heatmaps</h2><p>Cells show sampled movement or pointer clicks in document coordinates. Each grid has its own scale. Cursor positions do not track gaze.</p>
${summary.heatmaps.pages.map((page) => `<article><strong>${escape(page.route)}</strong> <small>${page.viewport_width} px viewport · ${page.document_height} px document</small>
<div class="row">${grid(page.movement, 'Pointer movement', '#2683f1')}${grid(page.clicks, 'Pointer clicks', '#e05262')}</div></article>`).join('')}
</main></html>`;
}
