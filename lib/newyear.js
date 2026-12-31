/**
 * The hidden 2027 New Year show.
 *
 * `showNewYear` opens a dedicated about:blank window and writes a self-contained
 * celebration page into it. The existing tabs and the agent's active-tab
 * routing are deliberately left alone: a gift should not redirect the work.
 *
 * The page is static HTML + CSS only — no scripts, no external fonts/images,
 * no network requests. Animations are finite except for a light star twinkle;
 * `prefers-reduced-motion` keeps the page still.
 */

export const NEW_YEAR_PAGE_TITLE = '2027 · 跨年特别版';

function starField(count = 46) {
  let seed = 2027;
  const next = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  let markup = '';
  for (let index = 0; index < count; index += 1) {
    const left = (next() * 100).toFixed(2);
    const top = (next() * 100).toFixed(2);
    const size = (1 + next() * 2.1).toFixed(2);
    const delay = (next() * 4).toFixed(2);
    const duration = (2.2 + next() * 3).toFixed(2);
    const opacity = (0.3 + next() * 0.6).toFixed(2);
    markup += `<i class="star" style="left:${left}%;top:${top}%;width:${size}px;height:${size}px;opacity:${opacity};animation-delay:-${delay}s;animation-duration:${duration}s"></i>`;
  }
  return markup;
}

function fireworksMarkup() {
  const colors = ['#f6c453', '#7dd3fc', '#fb7185', '#fef3c7', '#c4b5fd'];
  const centers = [
    [18, 28],
    [80, 22],
    [52, 74],
    [14, 68],
    [86, 64],
    [40, 18],
  ];
  let markup = '';
  centers.forEach((center, burst) => {
    const dots = [];
    const dotCount = 14;
    for (let index = 0; index < dotCount; index += 1) {
      const angle = (Math.PI * 2 * index) / dotCount + burst * 0.31;
      const distance = 56 + ((index * 23 + burst * 17) % 46);
      const tx = (Math.cos(angle) * distance).toFixed(1);
      const ty = (Math.sin(angle) * distance).toFixed(1);
      const color = colors[(index + burst) % colors.length];
      const dotDelay = (burst * 0.55 + (index % 4) * 0.04).toFixed(2);
      dots.push(`<i style="--tx:${tx}px;--ty:${ty}px;background:${color};--dd:${dotDelay}s"></i>`);
    }
    markup += `<b class="burst" style="left:${center[0]}%;top:${center[1]}%;--d:${(burst * 0.42).toFixed(2)}s">${dots.join('')}</b>`;
  });
  return markup;
}

/** A complete, self-contained HTML document for the New Year show window. */
export function buildNewYearPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${NEW_YEAR_PAGE_TITLE}</title>
<style>
html,body{height:100%;margin:0}
body{overflow:hidden;background:radial-gradient(120% 120% at 50% 0%,#1b2460 0%,#0b1027 55%,#050712 100%);color:#fff7e6;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif}
.scene{position:fixed;inset:0;overflow:hidden;pointer-events:none}
.star{position:absolute;border-radius:50%;background:#fff;animation:twinkle 3s ease-in-out infinite alternate}
@keyframes twinkle{0%{opacity:.18;transform:scale(.8)}100%{opacity:1;transform:scale(1.18)}}
.burst{position:absolute;width:2px;height:2px}
.burst>i{position:absolute;left:0;top:0;width:4px;height:4px;margin:-2px 0 0 -2px;border-radius:50%;opacity:0;animation:burst 1.7s cubic-bezier(.16,.72,.34,1) calc(var(--d,0s) + var(--dd,0s)) 2 both}
@keyframes burst{0%{opacity:0;transform:translate3d(0,0,0) scale(.2)}12%{opacity:1}100%{opacity:0;transform:translate3d(var(--tx,0),var(--ty,0),0) scale(.75)}}
main{position:relative;z-index:1;height:100%;box-sizing:border-box;padding:32px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center}
.eyebrow{margin:0 0 8px;color:#f6c453;font-size:12px;font-weight:600;letter-spacing:.28em;text-transform:uppercase}
.year{margin:0;font-size:clamp(92px,22vw,230px);font-weight:700;line-height:.95;letter-spacing:-.025em;color:#f6c453;text-shadow:0 0 40px rgba(246,196,83,.38),0 8px 30px rgba(0,0,0,.3);font-variant-numeric:tabular-nums}
.zh{margin:16px 0 0;font-size:26px;font-weight:600;letter-spacing:.24em;color:#fff7e6}
.en{margin:6px 0 0;font-size:12px;letter-spacing:.34em;text-transform:uppercase;color:rgba(255,247,230,.68)}
.foot{margin:34px 0 0;font-size:12px;color:rgba(255,247,230,.52);letter-spacing:.06em}
.foot b{color:#f6c453;font-weight:600}
@media (max-width:520px){.zh{font-size:21px}.foot{font-size:11px}main{padding:22px}}
@media (prefers-reduced-motion:reduce){.star,.burst>i{animation:none!important}.burst>i{display:none}.star{opacity:.6!important}}
</style>
</head>
<body>
<div class="scene" aria-hidden="true">${starField()}${fireworksMarkup()}</div>
<main>
<p class="eyebrow">2027 · NEW YEAR EDITION</p>
<h1 class="year">2027</h1>
<p class="zh">新年快乐</p>
<p class="en">HAPPY NEW YEAR</p>
<p class="foot">Agent Chromium · <b>彩蛋 2/2</b> · 关掉这个窗口就好</p>
</main>
</body>
</html>`;
}

/**
 * Open the New Year window without touching the agent's active tab.
 * @param {import('./browser.js').BrowserHost} browser
 * @returns {Promise<{shown: boolean, targetId?: string, mode?: string, reason?: string, message: string}>}
 */
export async function showNewYear(browser) {
  if (browser.headless) {
    return {
      shown: false,
      reason: 'headless',
      message: '现在是 headless 模式，烟花只会在有头窗口里出现。切到有头模式再试一次。',
    };
  }

  await browser.ensure();
  const previousActive = browser.activeTargetId || null;
  let targetId;
  let mode = 'window';
  try {
    const created = await browser.conn.send(
      'Target.createTarget',
      { url: 'about:blank', newWindow: true },
      { timeoutMs: 20_000 },
    );
    targetId = created.targetId;
  } catch {
    const tab = await browser.newTab('about:blank');
    targetId = tab.targetId;
    mode = 'tab';
  }

  // A fallback tab becomes active through newTab(); restore the agent's routing.
  if (browser.activeTargetId !== previousActive) browser.activeTargetId = previousActive;
  const tab = await browser.attachTarget(targetId);
  const html = buildNewYearPage();
  const expression = `(async () => {
    for (let i = 0; i < 200 && document.readyState !== 'complete'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    document.open();
    document.write(${JSON.stringify(html)});
    document.close();
    return document.title;
  })()`;
  await browser.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    tab,
    { timeoutMs: 15_000 },
  );

  return {
    shown: true,
    targetId,
    mode,
    message: mode === 'window' ? '2027 的烟花已经在一个新窗口里放好了。' : '2027 的烟花已经在新标签页里放好了。',
  };
}
