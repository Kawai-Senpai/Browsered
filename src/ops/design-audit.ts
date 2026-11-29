import { DESIGN_GEOMETRY, type GeometryOptions } from './design-geometry.js';

export interface DesignAuditOptions {
  geometry?: boolean | GeometryOptions;
  allowed_font_sizes?: number[];
  allowed_button_heights?: number[];
  max_sizes_per_role?: number;
}

// Runs against computed styles in Chromium. It does not edit the page or install dependencies.
export const DESIGN_AUDIT = String.raw`(options, requestedWidth) => {
  const doc = document.documentElement;
  const live = options.live === true;
  const deadline = performance.now() + 100;
  const ignore = (options.ignore_selectors ?? []).filter(selector => {
    try { doc.matches(selector); return true; } catch { return false; }
  });
  const styleCache = new WeakMap();
  const styleOf = el => {
    if (!styleCache.has(el)) styleCache.set(el, getComputedStyle(el));
    return styleCache.get(el);
  };
  const locator = el => {
    const parts = [];
    for (let node = el; node; node = node.parentElement) {
      if (node.id) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      const siblings = node.parentElement?.children;
      const index = siblings ? Array.prototype.indexOf.call(siblings, node) + 1 : 0;
      parts.unshift(node.localName + (index ? ':nth-child(' + index + ')' : ''));
    }
    return parts.join(' > ');
  };
  let ctx;
  const colors = new Map();
  const rgba = color => {
    if (!colors.has(color)) {
      const reference = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(color);
      if (live && reference) {
        const [, r, g, b, a] = reference;
        const parsed = [Number(r)/255,Number(g)/255,Number(b)/255,a === undefined ? 1 : Number(a)];
        colors.set(color, parsed);
        return parsed;
      }
      if (live) return null;
      if (!ctx) {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        ctx = canvas.getContext('2d', {willReadFrequently:true});
      }
      ctx.clearRect(0,0,1,1);
      ctx.fillStyle = color;
      ctx.fillRect(0,0,1,1);
      const [r,g,b,a] = ctx.getImageData(0,0,1,1).data;
      colors.set(color,[r/255,g/255,b/255,a/255]);
    }
    return colors.get(color);
  };
  const over = (a,b) => {
    const alpha = a[3] + b[3] * (1-a[3]);
    return [
      ...a.slice(0,3).map((channel,i) => alpha ? (channel*a[3]+b[i]*b[3]*(1-a[3]))/alpha : 0),
      alpha,
    ];
  };
  const luminance = ([r,g,b]) => [r,g,b].reduce((value,c,i)=>
    value + [0.2126,0.7152,0.0722][i] * (c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4),0);
  const simpleSurface = el => {
    let combined = [0,0,0,0];
    for (let node = el; node; node = node.parentElement) {
      const style = styleOf(node);
      if (+style.opacity !== 1 || style.mixBlendMode !== 'normal' || style.filter !== 'none' ||
          style.backgroundBlendMode !== 'normal' || style.backdropFilter !== 'none') return null;
      if (combined[3] < 1) {
        if (style.backgroundImage !== 'none' || style.backgroundClip === 'text') return null;
        const fill = rgba(style.backgroundColor);
        if (!fill) return null;
        combined = over(combined,fill);
      }
    }
    const scheme = styleOf(doc).colorScheme.split(' ');
    const dark = scheme.includes('dark') && (!scheme.includes('light') || matchMedia('(prefers-color-scheme: dark)').matches);
    if (combined[3] === 1) return combined;
    return dark ? null : over(combined, [1,1,1,1]);
  };
  const formats = new Map();
  const buttonGroups = new Map();
  const findings = {};
  const counts = {};
  const sample = (code,row) => {
    counts[code] = (counts[code] || 0) + 1;
    const rows = findings[code] ??= [];
    if (rows.length < 12) rows.push(row);
  };
  const visible = el => {
    const style = styleOf(el);
    return style.visibility === 'visible' && el.getClientRects().length &&
      (!el.checkVisibility || el.checkVisibility({ opacityProperty: true }));
  };
  const button = 'button,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]';
  const otherControls = 'a[href],input,select,textarea,[role="link"]';
  const sizes = (key, size, selector) => {
    if (!formats.has(key)) formats.set(key,new Map());
    const family = formats.get(key);
    if (!family.has(size)) family.set(size,{px:size,count:0,selector});
    family.get(size).count++;
  };
  const matchSize = (allowed,size) => allowed.some(value => Math.abs(value-size) <= .5);
  const clippingAncestor = (start,rect,tolerance = 1) => {
    for (let parent = start; parent && parent !== doc; parent = parent.parentElement) {
      const {overflowX,overflowY} = styleOf(parent);
      if (!['hidden','clip'].includes(overflowX) && !['hidden','clip'].includes(overflowY)) continue;
      const box = parent.getBoundingClientRect();
      const left = box.left+parent.clientLeft, top = box.top+parent.clientTop;
      const clippedX = ['hidden','clip'].includes(overflowX) && (rect.left < left-tolerance || rect.right > left+parent.clientWidth+tolerance);
      const clippedY = ['hidden','clip'].includes(overflowY) && (rect.top < top-tolerance || rect.bottom > top+parent.clientHeight+tolerance);
      if (clippedX || clippedY) return parent;
    }
    return null;
  };
  const visuallyHidden = el => {
    for (let node = el; node && node !== doc; node = node.parentElement) {
      const style = styleOf(node);
      if ((style.position === 'absolute' || style.position === 'fixed') &&
          (style.clip !== 'auto' || style.clipPath !== 'none') &&
          node.offsetWidth <= 2 && node.offsetHeight <= 2) return true;
    }
    return false;
  };
  const paintBounds = [];
  const vw = doc.clientWidth;
  const vh = doc.clientHeight;
  const inView = rect => rect.right > 0 && rect.left < vw && rect.bottom > 0 && rect.top < vh;
  const insideHorizontalScroller = el => {
    for (let parent = el.parentElement; parent && parent !== document.scrollingElement; parent = parent.parentElement) {
      if (parent.scrollWidth > parent.clientWidth + 2 && ['auto','scroll'].includes(styleOf(parent).overflowX)) return true;
    }
    return false;
  };
  function* liveElements() {
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    for (let i = 0, el; i < 1500 && performance.now() < deadline && (el = walker.nextNode()); i++) yield el;
  }
  const coveredBy = (el, rect) => {
    const left = Math.max(0, rect.left), right = Math.min(vw, rect.right);
    const top = Math.max(0, rect.top), bottom = Math.min(vh, rect.bottom);
    if (right - left < 6 || bottom - top < 6) return null;
    const hits = [.25, .5, .75].map(fraction =>
      document.elementFromPoint(left + (right - left) * fraction, (top + bottom) / 2));
    if (hits.some(hit => !hit || hit.contains(el) || el.contains(hit) ||
        hit.closest('dialog[open],[aria-modal="true"]') || ignore.some(selector => hit.closest(selector)))) return null;
    return hits[1];
  };
  let contrastChecked = 0;
  let contrastUnknown = 0;
  let gradients = 0;
  const gradientSamples = [];
  if (live && doc.scrollWidth > vw + 2) sample('document_horizontal_overflow', {
    selector: 'html', viewport_width: vw, document_width: doc.scrollWidth,
  });
  for (const el of live ? liveElements() : (document.body?.querySelectorAll('*') || [])) {
    if (el.closest('script,style,template,svg,[inert]') || !visible(el) || visuallyHidden(el)) continue;
    if (ignore.some(selector => el.closest(selector))) continue;
    const style = styleOf(el);
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || (live && !inView(rect))) continue;
    const disabled = el.closest(':disabled,[aria-disabled="true"]');
    const isButton = el.matches(button);
    const isControl = isButton || el.matches(otherControls);
    const control = el.closest(button);
    const textNodes = [...el.childNodes].filter(node => node.nodeType === 3 && node.textContent.trim());
    const label = textNodes.map(node => node.textContent).join(' ').trim()
      || (isButton && el.localName === 'input' ? el.value : '');
    // Icon buttons sometimes keep their accessible label far outside the painted box.
    const indentedLabel = control && Math.abs(parseFloat(style.textIndent)) > Math.max(100, rect.width) &&
      ['hidden','clip'].includes(style.overflowX);
    if (label && !disabled && !indentedLabel) {
      const size = Math.round(parseFloat(style.fontSize)*10)/10;
      const semanticRole = control ? 'button' :
        el.closest('h1,h2,h3,h4,h5,h6')?.localName ??
        (el.closest('code,kbd,samp,pre') ? 'code' : el.closest('sup,sub') ? 'annotation' :
        el.closest('nav') ? 'navigation' : el.closest('small,figcaption,caption') ? 'caption' : 'body');
      if (!live) sizes(semanticRole,size,locator(el));
      if (options.allowed_font_sizes?.length && !matchSize(options.allowed_font_sizes,size)) {
        sample('off_scale_font_size',{selector:locator(el),role:semanticRole,font_size_px:size});
      }
      for (const node of textNodes) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const textRect = range.getBoundingClientRect();
        const clip = clippingAncestor(el,textRect,2);
        if (clip && styleOf(clip).textOverflow !== 'ellipsis' && !(parseInt(styleOf(clip).webkitLineClamp,10) > 0)) {
          sample('clipped_text_content',{selector:locator(el),clipped_by:locator(clip),...(live ? {} : {text:node.textContent.trim().slice(0,65)})});
          break;
        }
        if (live && !clip && paintBounds.length < 130) {
          for (const bounds of Array.from(range.getClientRects()).slice(0,4)) {
            if (inView(bounds) && bounds.width > 2 && bounds.height > 2) paintBounds.push({el,bounds});
          }
        }
      }
      const background = simpleSurface(el);
      const foreground = rgba(style.webkitTextFillColor || style.color);
      if (!background || !foreground) contrastUnknown++;
      else {
        contrastChecked++;
        const [light,dark] = [luminance(over(foreground,background)),luminance(background)].sort((a,b)=>b-a);
        const ratio = (light+.05)/(dark+.05);
        const min = size >= 24 || (size >= 18.6667 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
        if (ratio < min) sample('low_text_contrast',{
          selector:locator(el),...(live ? {} : {text:label.slice(0,65)}),ratio:Number(ratio.toFixed(3)),minimum:min,
          foreground:style.webkitTextFillColor || style.color,
          background:'rgb(' + background.slice(0,3).map(v=>Math.round(v*255)).join(', ') + ')',
        });
      }
    }
    if (!live && isButton && !disabled) {
      const height = Math.round(rect.height*10)/10;
      const selector = locator(el);
      if (options.allowed_button_heights?.length && !matchSize(options.allowed_button_heights,height)) {
        sample('off_scale_button_height',{selector,height_px:height});
      }
      const group = el.parentElement;
      const key = (el.textContent || el.value || '').trim() ? 'labelled' : 'icon_only';
      if (!buttonGroups.has(group)) buttonGroups.set(group,new Map());
      const peers = buttonGroups.get(group);
      if (!peers.has(key)) peers.set(key,[]);
      peers.get(key).push({selector,height_px:height,top:rect.top,bottom:rect.bottom});
    }
    if (isControl && !disabled) {
      const ancestor = clippingAncestor(el.parentElement,rect);
      const beyondViewport = rect.left < -1 || rect.right > vw + 1;
      const clippedBy = ancestor ? locator(ancestor) : beyondViewport && (!live || !insideHorizontalScroller(el)) ? 'viewport' : '';
      if (clippedBy) sample('clipped_control',{selector:locator(el),clipped_by:clippedBy});
      if (live && !clippedBy) {
        const cover = coveredBy(el,rect);
        if (cover) sample('covered_control',{selector:locator(el),covered_by:locator(cover),blocked_points:3});
      }
    }
    if (!live && style.backgroundImage.includes('gradient(') && rect.width >= 100 && rect.height >= 48) {
      gradients++;
      if (gradientSamples.length < 6) gradientSamples.push(locator(el));
    }
  }
  if (live) {
    const pairs = new Set();
    for (const [index, first] of paintBounds.entries()) {
      if (performance.now() > deadline + 20) break;
      const cover = coveredBy(first.el,first.bounds);
      if (cover) sample('covered_text',{selector:locator(first.el),covered_by:locator(cover),blocked_points:3});
      for (let i = index + 1; i < paintBounds.length; i++) {
        const second = paintBounds[i];
        if (first.el.contains(second.el) || second.el.contains(first.el)) continue;
        const width = Math.min(first.bounds.right,second.bounds.right) - Math.max(first.bounds.left,second.bounds.left);
        const height = Math.min(first.bounds.bottom,second.bounds.bottom) - Math.max(first.bounds.top,second.bounds.top);
        if (width < 6 || height < 5 || width * height < Math.min(first.bounds.width * first.bounds.height, second.bounds.width * second.bounds.height) * .18) continue;
        const selector = locator(first.el), overlaps = locator(second.el);
        const key = [selector,overlaps].sort().join('\u0000');
        if (pairs.has(key)) continue;
        pairs.add(key);
        sample('overlapping_text',{selector,overlaps,overlap_width_px:Math.round(width),overlap_height_px:Math.round(height)});
      }
    }
  }
  const typography = Object.fromEntries([...formats].map(([role,values]) => [role,[...values.values()].sort((a,b)=>a.px-b.px)]));
  for (const [role,values] of Object.entries(typography)) {
    const limit = options.max_sizes_per_role ?? 3;
    if (values.length > limit) sample('fragmented_typography',{role,distinct_sizes:values.length,review_threshold:limit,sizes:values.slice(0,16)});
  }
  for (const groups of buttonGroups.values()) for (const peers of groups.values()) {
    const rows = [];
    for (const peer of peers) {
      const row = rows.find(([first])=>Math.min(peer.bottom,first.bottom)-Math.max(peer.top,first.top) > Math.min(peer.height_px,first.height_px)/2);
      if (row) row.push(peer);
      else rows.push([peer]);
    }
    for (const row of rows) {
      const heights = row.map(b=>b.height_px);
      if (row.length > 1 && Math.max(...heights)-Math.min(...heights) >= 4) {
        sample('inconsistent_button_heights',{buttons:row.slice(0,8).map(({selector,height_px})=>({selector,height_px}))});
      }
    }
  }
  if (gradients >= 6) sample('repeated_gradient_surfaces',{count:gradients,selectors:gradientSamples});
  const viewportMeta = document.querySelector('meta[name="viewport" i]');
  const layoutWidth = doc.clientWidth;
  if (requestedWidth <= 480 && layoutWidth > requestedWidth * 1.15) {
    sample(viewportMeta ? 'mobile_layout_wider_than_device' : 'missing_mobile_viewport',{
      requested_width:requestedWidth,layout_width:layoutWidth,
      visual_scale:visualViewport ? Number(visualViewport.scale.toFixed(3)) : null,
      viewport_meta:viewportMeta?.content ?? null,
    });
  }
  const groupsChecked = options.geometry ? (${DESIGN_GEOMETRY})(
    document.body, options.geometry === true ? {} : options.geometry, styleOf, visible, locator, sample,
  ) : undefined;
  return {
    counts, findings, typography,
    ...(groupsChecked === undefined ? {} : { geometry_groups_checked: groupsChecked }),
    coverage:{contrast_text_runs_checked:contrastChecked,contrast_background_unresolved:contrastUnknown},
  };
}`;
