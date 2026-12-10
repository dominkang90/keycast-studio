// Small interface motions that explain a change: the selection capsule slides to the choice,
// panels slide in from the side of their tab, windows grow to their new content and fade out
// when they close. Short (under 0.4 s), driven by the user, and switched off with the system's
// "reduce motion" setting. Uses the Web Animations API only; nothing waits for an animation.

/** A quick start with a small settle past the end, like a light spring. */
export const SPRING = 'cubic-bezier(0.34, 1.36, 0.64, 1)';
/** Fast out, long soft landing (no overshoot): sheets, panels, heights. */
export const GLIDE = 'cubic-bezier(0.32, 0.72, 0, 1)';

const reduceQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
export const reduced = () => !!reduceQuery?.matches;

// ------------------------------------------------------------------ selection capsule
// Controls are often drawn again from scratch after a click (the whole panel is rebuilt), so the
// capsule's last place is remembered by a key, and only a click on that control makes it move.
let armed = null; // { key, from: {x,y,w,h}, t }

function geometry(el) {
  return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
}

/**
 * Puts a sliding capsule behind the selected child (`.on`) of a segmented control.
 * Call it every time the control's buttons are drawn. `bar`: a thin line under the choice
 * (tab strips) instead of a filled capsule.
 * @param {HTMLElement} wrap the control (its children are the buttons)
 * @param {string} key the same for this control across redraws
 */
export function glide(wrap, key, { bar = false } = {}) {
  wrap.classList.add('glide');
  if (bar) wrap.classList.add('glide-bar');
  if (!wrap.dataset.glideArmed) {
    wrap.dataset.glideArmed = '1';
    // Remember where the capsule is before the click redraws anything.
    wrap.addEventListener('click', (e) => {
      if (!e.target.closest('button')) return;
      const pill = wrap.querySelector(':scope > .pill');
      if (pill && pill.offsetWidth) armed = { key, from: geometry(pill), t: performance.now() };
    }, true);
  }
  let pill = wrap.querySelector(':scope > .pill');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'pill';
    pill.setAttribute('aria-hidden', 'true');
    pill.style.opacity = '0'; // until it has been measured into place
  }
  wrap.prepend(pill);
  const place = () => {
    const on = wrap.querySelector(':scope > .on');
    if (!on || !wrap.isConnected) { pill.style.opacity = '0'; return; }
    const to = geometry(on);
    pill.style.opacity = '';
    Object.assign(pill.style, { left: `${to.x}px`, width: `${to.w}px`, top: bar ? '' : `${to.y}px`, height: bar ? '' : `${to.h}px` });
    const a = armed;
    if (!a || a.key !== key || performance.now() - a.t > 900 || reduced()) return;
    armed = null;
    const from = a.from;
    if (Math.abs(from.x - to.x) < 1 && Math.abs(from.y - to.y) < 1 && Math.abs(from.w - to.w) < 1) return;
    // The edge in front arrives first and the back edge follows: the capsule stretches a little
    // on the way, then settles to the new width.
    // Front edge 85% of the way, back edge half way: a gentle stretch, not a rubber band.
    const right = to.x + to.w >= from.x + from.w;
    const part = (a, b, k) => a + (b - a) * k;
    const lead = right
      ? { l: part(from.x, to.x, 0.5), r: part(from.x + from.w, to.x + to.w, 0.85) }
      : { l: part(from.x, to.x, 0.85), r: part(from.x + from.w, to.x + to.w, 0.5) };
    const frames = [
      { left: `${from.x}px`, width: `${from.w}px`, top: `${from.y}px`, height: `${from.h}px` },
      { left: `${lead.l}px`, width: `${Math.max(to.w, lead.r - lead.l)}px`, top: `${from.y + (to.y - from.y) * 0.6}px`, height: `${to.h}px`, offset: 0.42 },
      { left: `${to.x}px`, width: `${to.w}px`, top: `${to.y}px`, height: `${to.h}px` },
    ];
    if (bar) frames.forEach((f) => { delete f.top; delete f.height; });
    pill.animate(frames, { duration: 380, easing: GLIDE });
    // The buttons are often new elements, so their text colour would flip at once: on a light
    // capsule the new choice would vanish until the capsule arrives. Hand the colour over with it.
    const off = [...wrap.children].find((c) => c.tagName === 'BUTTON' && !c.classList.contains('on'));
    if (off) {
      const offC = getComputedStyle(off).color;
      const onC = getComputedStyle(on).color;
      if (offC !== onC) {
        on.animate([{ color: offC }, { color: offC, offset: 0.25 }, { color: onC }], { duration: 380, easing: GLIDE });
        const left = [...wrap.children].find((c) => c !== on && c.tagName === 'BUTTON' && Math.abs(c.offsetLeft - from.x) < 2 && Math.abs(c.offsetTop - from.y) < 2);
        left?.animate([{ color: onC }, { color: offC }], { duration: 220, easing: 'ease-out' });
      }
    }
  };
  // The control may not be on the page yet (a panel is built, then mounted in the same click):
  // measure once the click is handled, or on the next frame.
  if (wrap.isConnected) place();
  else queueMicrotask(() => (wrap.isConnected ? place() : requestAnimationFrame(place)));
}

// ------------------------------------------------------------------ panels and sizes
/** New panel content comes in from the side its tab is on (dir -1 left, 1 right, 0 fade). */
export function slideIn(el, dir = 0) {
  if (reduced()) return;
  el.animate([
    { opacity: 0, transform: `translateX(${dir * 18}px)` },
    { opacity: 1, transform: 'none' },
  ], { duration: 280, easing: GLIDE });
}

/** Grows or shrinks an element to its new height after `change()` swaps what is inside. */
export function morphHeight(el, change) {
  const before = el.offsetHeight;
  change();
  if (reduced() || !el.isConnected) return;
  const after = el.offsetHeight;
  if (Math.abs(after - before) < 2) return;
  const overflow = el.style.overflow;
  el.style.overflow = 'hidden';
  const anim = el.animate([{ height: `${before}px` }, { height: `${after}px` }], { duration: 300, easing: GLIDE });
  anim.onfinish = anim.oncancel = () => { el.style.overflow = overflow; };
}

/** A switch knob slides from where it was when the row has just been drawn again. */
export function flipSwitch(sw, on) {
  if (reduced() || !sw) return;
  sw.animate([{ left: on ? '2px' : '16px' }, { left: on ? '16px' : '2px' }], { duration: 320, easing: SPRING, pseudoElement: '::after' });
  sw.animate([{ backgroundColor: on ? 'rgba(120, 120, 128, 0.36)' : getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(), offset: 0 }], { duration: 220, easing: 'ease-out' });
}

// ------------------------------------------------------------------ leaving
/**
 * Plays a short exit on a copy of something that was just taken off the page (a window, a
 * message), so the code that closed it does not have to wait. The copy cannot be used.
 */
export function fadeOutCopy(node, frames, duration = 180) {
  if (reduced() || !node || node.querySelector?.('canvas, video')) return;
  const ghost = node.cloneNode(true);
  ghost.classList.add('closing');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  ghost.style.pointerEvents = 'none';
  document.body.append(ghost);
  const anim = ghost.animate(frames, { duration, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' });
  anim.onfinish = anim.oncancel = () => ghost.remove();
  // Animations stop while the window is hidden: never leave the copy behind.
  setTimeout(() => ghost.remove(), duration + 200);
  return ghost;
}
