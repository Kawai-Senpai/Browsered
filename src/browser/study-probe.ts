/** Runs in a named CDP isolated world. Send only bounded interaction metadata. */
export function studyProbe(binding: string, cleanup: string): string {
  return `(() => {
    if (window !== window.top || !/^https?:$/.test(location.protocol)) return;
    const send = globalThis[${JSON.stringify(binding)}];
    const stopKey = ${JSON.stringify(cleanup)};
    if (typeof send !== 'function' || globalThis[stopKey]) return;

    const listeners = new AbortController();
    const timers = new Set();
    const ids = new WeakMap();
    const positions = new WeakMap();
    const controls = 'button,a[href],input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[aria-disabled="true"]';
    let nextId = 0;
    let lastMove = -Infinity;
    let lastWheel = -Infinity;
    let lastRoute = '';
    let hover;
    let mutationCount = 0;
    let changeCount = 0;
    let pendingClicks = 0;
    let observer;
    const mutations = new MutationObserver((records) => { mutationCount += records.length; });

    function id(element) {
      if (!ids.has(element)) ids.set(element, ++nextId);
      return ids.get(element);
    }
    const route = () => location.origin + location.pathname;
    function emit(kind, detail = {}, at = Date.now()) {
      try { send(JSON.stringify({ kind, at, route: route(), ...detail })); } catch {}
    }
    function checkRoute() {
      const path = route();
      if (lastRoute === path) return;
      lastRoute = path;
      emit('navigation');
    }
    function listen(type, handler, target = window) {
      target.addEventListener(type, handler, { capture: true, passive: true, signal: listeners.signal });
    }
    function controlAt(event) {
      return event.composedPath().find((node) => node instanceof Element && node.matches(controls));
    }
    function describe(element) {
      if (!element) return undefined;
      const editable = element.matches('input,select,textarea,[contenteditable]');
      const label = element.getAttribute('aria-label') ||
        (editable ? '' : (element.innerText || element.getAttribute('title') || ''));
      return {
        id: id(element), tag: element.localName,
        role: (element.getAttribute('role') || '').slice(0, 48),
        label: label.trim().replace(/\\s+/g, ' ').slice(0, 100),
        disabled: element.matches(':disabled') || !!element.closest('[aria-disabled="true"],[inert]'),
      };
    }
    function point(event) {
      const root = document.documentElement;
      const view = window.visualViewport;
      return {
        x: Math.round(event.clientX + window.scrollX), y: Math.round(event.clientY + window.scrollY),
        width: Math.max(root?.scrollWidth || 0, innerWidth),
        height: Math.max(root?.scrollHeight || 0, innerHeight),
        viewport: Math.round(view?.width || innerWidth),
      };
    }
    function closeHover() {
      if (!hover) return;
      const duration = Math.round(performance.now() - hover.started);
      if (duration >= 250) emit('hover', {
        ...hover.point, control: hover.control, duration, clicked: hover.clicked, route: hover.route,
      }, hover.at);
      hover = undefined;
    }
    listen('pointermove', (event) => {
      if (!event.isTrusted || document.hidden || event.pointerType === 'touch') return;
      checkRoute();
      const element = controlAt(event);
      const now = performance.now();
      if (element !== hover?.element || (hover && hover.route !== route())) {
        closeHover();
        if (element) hover = { element, started: now, at: Date.now(), route: route(), point: point(event), control: describe(element), clicked: false };
      }
      if (now - lastMove >= 125) {
        lastMove = now;
        emit('move', { ...point(event), buttons: event.buttons });
      }
    });
    listen('pointerout', (event) => {
      if (event.isTrusted && (!event.relatedTarget || (hover && !hover.element.contains(event.relatedTarget)))) closeHover();
    });
    listen('pointerdown', (event) => {
      if (!event.isTrusted || event.button !== 0) return;
      const control = describe(controlAt(event));
      if (control?.disabled) emit('disabled_attempt', { ...point(event), control });
    });
    listen('click', (event) => {
      if (!event.isTrusted) return;
      checkRoute();
      const element = controlAt(event);
      const control = describe(element);
      if (hover?.element === element && hover) hover.clicked = true;
      const at = Date.now();
      const path = route();
      const locationBefore = location.href;
      const position = point(event);
      emit('click', { ...(event.detail ? position : {}), control, keyboard: event.detail === 0 }, at);
      if (!element || control?.disabled || element.matches('input,textarea,select,[download],[target="_blank"]') || pendingClicks >= 16) return;
      if (!pendingClicks) mutations.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
      const mutationsBefore = mutationCount + mutations.takeRecords().length;
      mutationCount = mutationsBefore;
      const changesBefore = changeCount;
      const scrollBefore = window.scrollY;
      pendingClicks++;
      const timer = setTimeout(() => {
        pendingClicks--;
        timers.delete(timer);
        if (!document.hidden && mutationCount === mutationsBefore && changesBefore === changeCount &&
          location.href === locationBefore && window.scrollY === scrollBefore) {
          emit('no_visible_response', { ...(event.detail ? position : {}), control, duration: 850, route: path }, at);
        }
        if (!pendingClicks) mutations.disconnect();
      }, 850);
      timers.add(timer);
    });
    listen('change', (event) => { if (event.isTrusted) changeCount++; });
    listen('scroll', (event) => {
      if (!event.isTrusted || document.hidden) return;
      checkRoute();
      const root = document.scrollingElement;
      const scroller = event.target instanceof Element ? event.target : root;
      if (!scroller) return;
      const y = scroller.scrollTop;
      const prior = positions.get(scroller);
      const now = performance.now();
      if (prior && now - prior.at < 90) return;
      positions.set(scroller, { y, at: now });
      const range = scroller.scrollHeight - scroller.clientHeight;
      emit('scroll', { scroll: Math.round(y), delta: prior ? Math.round(y - prior.y) : 0,
        depth: range > 0 ? Math.max(0, Math.min(1, y / range)) : 0, scroller: scroller === root ? 0 : id(scroller) });
    });
    listen('wheel', (event) => {
      if (!event.isTrusted || event.ctrlKey || document.hidden || performance.now() - lastWheel < 150) return;
      lastWheel = performance.now();
      emit('wheel', {});
    });
    listen('popstate', checkRoute);
    listen('pageshow', () => { checkRoute(); emit('visibility', { hidden: document.hidden }); });
    listen('pagehide', () => { closeHover(); emit('visibility', { hidden: true }); });
    listen('visibilitychange', () => {
      if (document.hidden) closeHover();
      emit('visibility', { hidden: document.hidden });
    }, document);
    listen('focusin', (event) => {
      if (event.isTrusted && event.target instanceof Element) {
        const control = event.target.closest(controls);
        if (control) emit('focus', { control: describe(control) });
      }
    });
    if (PerformanceObserver.supportedEntryTypes?.includes('event')) {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === 'click' && entry.interactionId && entry.startTime >= started) {
            emit('slow_input', { duration: Math.round(entry.duration) }, Math.round(performance.timeOrigin + entry.startTime));
          }
        }
      });
      observer.observe({ type: 'event', durationThreshold: 104 });
    }
    const started = performance.now();
    if (document.scrollingElement) positions.set(document.scrollingElement, { y: window.scrollY, at: -Infinity });
    globalThis[stopKey] = () => {
      closeHover();
      listeners.abort();
      mutations.disconnect();
      observer?.disconnect();
      timers.forEach(clearTimeout);
      timers.clear();
      delete globalThis[stopKey];
    };
    checkRoute();
    emit('visibility', { hidden: document.hidden });
  })()`;
}
