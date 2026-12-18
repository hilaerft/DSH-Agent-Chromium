/**
 * The agent cursor: a translucent glass pointer that glides to whatever the
 * agent is about to touch, presses in on a click and drops a soft ripple, so a
 * human watching the headed browser can see the machine act instead of only
 * finding out afterwards.
 *
 * Deliberately no text label: the pointer says it alone, and a pill floating
 * next to the arrow covers the very thing the person is trying to watch.
 *
 * Constraints this file respects:
 *  - It must never steal a hit: the overlay host is `pointer-events: none`
 *    and sits on `document.documentElement`, not `document.body`, so a page
 *    that swaps its body does not remove it and `snapshot`/`text` (which walk
 *    the body) never report it.
 *  - It must survive CSP: everything is built with DOM APIs and CSSOM style
 *    assignments, animated with the Web Animations API. No <style>, no
 *    inline-style attributes, no inline <script>.
 *  - It must survive navigation: the source is registered with
 *    `Page.addScriptToEvaluateOnNewDocument`, and re-applied to the current
 *    document.
 */

const HOST_ID = 'dsh-agent-cursor-root';

/**
 * The arrow outline, 24x24, measured off the reference the overlay is modelled
 * on: four vertices only — tip, heel, notch, barb — so it reads as one broad
 * arrowhead with a single pointed heel, not a pointer with a two-pronged foot.
 * Stroke over a translucent fill: the interior stays see-through (the page
 * shows through the glass) while the rim keeps it legible on both white and
 * black pages — a second, whiter stroke underneath acts as the glass edge and
 * the only thing visible on dark sites.
 */
const ARROW_PATH = 'M2.4 2.3 L4.6 21.9 L9.2 15.3 L16.9 13.7 Z';

/** Evaluated inside the page. Idempotent: a second run finds the singleton. */
export const CURSOR_SCRIPT = `(function () {
  if (window.__dshCursor) return;
  var HOST_ID = '${HOST_ID}';
  var SVGNS = 'http://www.w3.org/2000/svg';
  var ARROW_PATH = '${ARROW_PATH}';
  var host = null, arrow = null, group = null, lastX = 0, lastY = 0;

  function ensure() {
    if (host && host.isConnected) return host;
    host = document.getElementById(HOST_ID);
    if (host) {
      arrow = host.firstChild;
      group = arrow && arrow.firstChild && arrow.querySelector ? arrow.querySelector('g') : null;
      return host;
    }
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-dsh-overlay', '1');
    host.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647;contain:layout style;';
    (document.documentElement || document.body).appendChild(host);

    arrow = document.createElementNS(SVGNS, 'svg');
    arrow.setAttribute('width', '38');
    arrow.setAttribute('height', '38');
    arrow.setAttribute('viewBox', '0 0 24 24');
    arrow.setAttribute('data-dsh-overlay', '1');
    arrow.style.cssText =
      'position:absolute;left:0;top:0;overflow:visible;will-change:transform;' +
      'transition:transform .16s cubic-bezier(.22,.61,.36,1);' +
      'filter:drop-shadow(0 1px 2.5px rgba(15,23,42,.45)) drop-shadow(0 0 1px rgba(255,255,255,.95));';

    // The glass body: near-transparent at the tip, a touch more opaque at the
    // tail, so it reads as a pane rather than a solid sticker.
    var defs = document.createElementNS(SVGNS, 'defs');
    var grad = document.createElementNS(SVGNS, 'linearGradient');
    grad.setAttribute('id', 'dsh-cursor-glass');
    grad.setAttribute('x1', '0');
    grad.setAttribute('y1', '0');
    grad.setAttribute('x2', '0.45');
    grad.setAttribute('y2', '1');
    [
      ['0', 'rgba(255,255,255,.34)'],
      ['.55', 'rgba(255,255,255,.10)'],
      ['1', 'rgba(255,255,255,.02)'],
    ].forEach(function (pair) {
      var stop = document.createElementNS(SVGNS, 'stop');
      stop.setAttribute('offset', pair[0]);
      stop.setAttribute('stop-color', pair[1]);
      grad.appendChild(stop);
    });
    defs.appendChild(grad);
    arrow.appendChild(defs);

    // The <g> carries the press-in animation; the <svg> carries the position,
    // so a scale never fights the translate.
    group = document.createElementNS(SVGNS, 'g');
    group.style.transformBox = 'fill-box';
    group.style.transformOrigin = '16% 14%';

    var rim = document.createElementNS(SVGNS, 'path');
    rim.setAttribute('d', ARROW_PATH);
    rim.setAttribute('fill', 'none');
    rim.setAttribute('stroke', 'rgba(255,255,255,.72)');
    rim.setAttribute('stroke-width', '2.9');
    rim.setAttribute('stroke-linejoin', 'round');
    rim.setAttribute('stroke-linecap', 'round');
    group.appendChild(rim);

    var body = document.createElementNS(SVGNS, 'path');
    body.setAttribute('d', ARROW_PATH);
    body.setAttribute('fill', 'url(#dsh-cursor-glass)');
    body.setAttribute('stroke', 'rgba(15,23,42,.9)');
    body.setAttribute('stroke-width', '2.0');
    body.setAttribute('stroke-linejoin', 'round');
    body.setAttribute('stroke-linecap', 'round');
    group.appendChild(body);

    arrow.appendChild(group);
    host.appendChild(arrow);
    host.style.display = 'none';
    return host;
  }

  function place(x, y) {
    lastX = x;
    lastY = y;
    arrow.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
  }

  /** The press: the arrow springs in toward its tip, then settles back. */
  function press() {
    if (!group || !group.animate) return;
    try {
      group.animate(
        [{ transform: 'scale(.86)' }, { transform: 'scale(.92)' }, { transform: 'scale(1)' }],
        { duration: 260, easing: 'cubic-bezier(.3,.7,.35,1)' }
      );
    } catch (e) { /* older engines: the ripple alone still reads as a click */ }
  }

  /** The click ripple: a soft translucent disc, not a hard ring to outline. */
  function ripple(x, y) {
    ensure();
    var disc = document.createElement('div');
    disc.setAttribute('data-dsh-overlay', '1');
    disc.style.cssText =
      'position:absolute;left:' + x + 'px;top:' + y + 'px;width:52px;height:52px;' +
      'margin:-26px 0 0 -26px;border-radius:50%;pointer-events:none;' +
      'background:radial-gradient(circle,rgba(37,99,235,.34) 0%,rgba(37,99,235,.14) 42%,' +
      'rgba(37,99,235,0) 70%);';
    host.appendChild(disc);
    var drop = function () { if (disc.parentNode) disc.parentNode.removeChild(disc); };
    try {
      var anim = disc.animate(
        [{ transform: 'scale(.42)', opacity: .95 }, { transform: 'scale(1.35)', opacity: 0 }],
        { duration: 540, easing: 'cubic-bezier(.22,.61,.36,1)' }
      );
      anim.onfinish = drop;
    } catch (e) {
      setTimeout(drop, 560);
    }
  }

  function ensureBanner() {
    var el = document.getElementById('dsh-agent-banner');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'dsh-agent-banner';
    el.setAttribute('data-dsh-overlay', '1');
    el.style.cssText =
      'position:fixed;left:50%;top:12px;transform:translateX(-50%);max-width:70vw;padding:7px 14px;' +
      'border-radius:10px;font:600 12.5px/1.5 "Segoe UI",system-ui,-apple-system,sans-serif;' +
      'color:#1f2937;background:#fde68a;border:1px solid #d97706;' +
      'box-shadow:0 3px 10px rgba(0,0,0,.28);pointer-events:none;z-index:2147483647;' +
      'white-space:pre-wrap;text-align:center;';
    (document.documentElement || document.body).appendChild(el);
    return el;
  }

  window.__dshCursor = {
    at: function (x, y, doPulse) {
      ensure();
      host.style.display = '';
      place(x, y);
      if (doPulse) { press(); ripple(x, y); }
      return { x: x, y: y };
    },
    pulse: function () {
      ensure();
      host.style.display = '';
      press();
      ripple(lastX, lastY);
      return { x: lastX, y: lastY };
    },
    setVisible: function (visible) {
      ensure();
      host.style.display = visible === false ? 'none' : '';
      return visible !== false;
    },
    banner: function (text) {
      var el = ensureBanner();
      if (!text) {
        el.style.display = 'none';
        el.textContent = '';
        return '';
      }
      el.textContent = text;
      el.style.display = '';
      return text;
    },
    bannerText: function () {
      var el = document.getElementById('dsh-agent-banner');
      return el && el.style.display !== 'none' ? el.textContent || '' : '';
    },
    state: function () {
      ensure();
      return { visible: host.style.display !== 'none', x: lastX, y: lastY };
    },
    destroy: function () {
      if (host && host.parentNode) host.parentNode.removeChild(host);
      host = null; arrow = null; group = null;
      try { delete window.__dshCursor; } catch (e) { window.__dshCursor = undefined; }
    }
  };
})();`;

/** Minimal Runtime.evaluate so this module does not depend on page.js. */
async function run(browser, tab, expression) {
  const result = await browser.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true, userGesture: false },
    tab,
    { timeoutMs: 10_000 },
  );
  return result.result?.value;
}

export function cursorEnabled(browser) {
  return browser.cursorEnabled !== false;
}

/** Install once per tab, and once into the document that is already loaded. */
export async function installCursor(browser, tab) {
  if (!cursorEnabled(browser) || !browser.conn) return false;
  browser.cursorScripts ??= new Map();
  if (!browser.cursorScripts.has(tab.targetId)) {
    try {
      const { identifier } = await browser.conn.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: CURSOR_SCRIPT },
        { sessionId: tab.sessionId, timeoutMs: 10_000 },
      );
      browser.cursorScripts.set(tab.targetId, identifier);
    } catch {
      // Non-fatal: the overlay for the current document still works.
    }
  }
  await run(browser, tab, CURSOR_SCRIPT).catch(() => {});
  return true;
}

/** Glide the pointer to viewport coordinates, optionally pressing + rippling. */
export async function cursorAt(browser, tab, x, y, { pulse = false } = {}) {
  if (!cursorEnabled(browser) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  await installCursor(browser, tab);
  const expr = `window.__dshCursor ? window.__dshCursor.at(${Math.round(x)}, ${Math.round(y)}, ${
    pulse ? 'true' : 'false'
  }) : null`;
  await run(browser, tab, expr).catch(() => {});
  return true;
}

/** Press + ripple where the pointer already is (for actions with no target). */
export async function cursorPulse(browser, tab) {
  if (!cursorEnabled(browser)) return false;
  await installCursor(browser, tab);
  await run(browser, tab, 'window.__dshCursor ? window.__dshCursor.pulse() : null').catch(() => {});
  return true;
}

export async function setCursorVisible(browser, tab, visible) {
  if (!cursorEnabled(browser)) return false;
  await installCursor(browser, tab);
  await run(browser, tab, `window.__dshCursor ? window.__dshCursor.setVisible(${visible ? 'true' : 'false'}) : null`).catch(
    () => {},
  );
  return true;
}

/** The hand-off banner: tells the person at the keyboard that it is their turn. */
export async function setBanner(browser, tab, text) {
  await installCursor(browser, tab).catch(() => {});
  await run(browser, tab, `window.__dshCursor ? window.__dshCursor.banner(${JSON.stringify(text || '')}) : null`).catch(
    () => {},
  );
  return true;
}

export async function bannerText(browser, tab) {
  return run(browser, tab, 'window.__dshCursor ? window.__dshCursor.bannerText() : ""').catch(() => '');
}

/** Read the overlay's own state — used by the tests, not by the tools. */
export async function cursorState(browser, tab) {
  return run(browser, tab, 'window.__dshCursor ? window.__dshCursor.state() : null').catch(() => null);
}
