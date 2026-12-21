// Small shared UI helpers for side panels.

/** Escape text for safe use inside HTML text or a quoted attribute. Use for any value that came over the network. */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));
}

export const hmIst = t =>
  new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });

/**
 * Drag a right-hand drawer to the right to close it. Ignores form controls, and ignores
 * mostly-vertical drags so scrolling inside the drawer keeps working.
 */
export function attachDrawerSwipe(drawer, onClose) {
  let startX = null;
  let startY = null;
  let dx = 0;
  drawer.addEventListener('pointerdown', e => {
    if (e.target.closest('input, select, textarea, button, label, canvas')) return;
    startX = e.clientX;
    startY = e.clientY;
    dx = 0;
  });
  drawer.addEventListener('pointermove', e => {
    if (startX === null) return;
    dx = e.clientX - startX;
    if (Math.abs(e.clientY - startY) > Math.abs(dx)) return; // vertical scroll, not a swipe
    if (dx > 0) {
      drawer.classList.add('dragging');
      drawer.style.transform = `translateX(${dx}px)`;
    }
  });
  const end = () => {
    if (startX === null) return;
    const shouldClose = dx > 90;
    startX = null;
    drawer.classList.remove('dragging');
    drawer.style.transform = '';
    if (shouldClose) onClose();
  };
  drawer.addEventListener('pointerup', end);
  drawer.addEventListener('pointercancel', end);
}

const openers = new WeakMap(); // drawer -> what had the focus before it opened
/** Move the focus into a drawer when it opens, and back to where it was when it closes. Call after the class changed. */
export function moveDrawerFocus(drawer, open) {
  if (open) {
    if (!drawer.contains(document.activeElement)) openers.set(drawer, document.activeElement);
    drawer.querySelector('.ad-close, .trust-close')?.focus({ preventScroll: true });
    return;
  }
  const back = openers.get(drawer);
  openers.delete(drawer);
  if (back && back.isConnected && (drawer.contains(document.activeElement) || document.activeElement === document.body)) back.focus({ preventScroll: true });
}

// Only one side panel (alerts, strike detail) may be open at a time.
export function announcePanelOpen(name) {
  window.dispatchEvent(new CustomEvent('side-panel-open', { detail: name }));
}
export function onOtherPanelOpen(name, close) {
  window.addEventListener('side-panel-open', e => { if (e.detail !== name) close(); });
}
