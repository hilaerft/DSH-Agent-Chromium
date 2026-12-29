window.__ModuleLoader__.load({
  id: 'dsh-agent-chromium',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const SECTION_ID = 'dsh-agent-chromium';
    const NS = 'dsh-agent-chromium';
    const BRIDGE_PATH = 'api/dsh-agent-chromium-settings';

    const zh = {
      nav: 'Agent Chromium',
      title: 'Agent Chromium',
      intro: '选择这个插件驱动的浏览器。检查本机浏览器不会启动它，也不会影响正在运行的页面。',
      current: '当前使用的浏览器',
      source_bundled: '随插件内置',
      source_config: '手动指定',
      source_system: '自动探测',
      source_missing: '未找到',
      configured: '手动指定',
      auto: '自动选择',
      bundledYes: '已携带内置 Chromium',
      bundledNo: '精简版（不含内置浏览器）— 请选择本机浏览器或手动指定',
      configuredMissing: '手动指定的路径不存在，已回退到自动选择。',
      autoHint: '未手动指定，正在使用自动解析的结果。',
      browserRunning: '浏览器运行中',
      browserStopped: '浏览器未运行',
      browserRunningDetail: 'pid {pid} · 端口 {port}',
      scanTitle: '本机检测到的 Chromium 系浏览器',
      scanHint: '扫描常见安装位置、注册表 App Paths，以及本插件自带或当前配置的浏览器。',
      scan: '检查本机浏览器',
      scanning: '正在检查…',
      scanEmpty: '没有找到基于 Chromium 的浏览器。请在下方手动填写 .exe 路径。',
      use: '使用',
      inUse: '当前',
      kind_bundled: '内置',
      kind_configured: '当前配置',
      kind_detected: '已检测',
      manualTitle: '手动指定浏览器',
      manualHint: '填写基于 Chromium 的浏览器 .exe 完整路径。保存后插件会重新加载，浏览器会在下次使用时按新路径启动。',
      placeholder: '例如 D:\\Program Files\\Supermium\\chrome.exe',
      save: '保存',
      saving: '保存中…',
      reset: '恢复自动选择',
      saved: '已保存。插件正在重新加载，浏览器会在下次使用时按新路径启动。',
      unchanged: '路径没有变化。',
      pathRequired: '请填写路径，或点击“恢复自动选择”。',
      loading: '正在读取…',
      loadFailed: '无法读取插件设置',
      scanFailed: '检查失败',
      saveFailed: '保存失败',
      retry: '重试',
      note: 'dsh_chromium_status 返回的 binary 与 source 与这里保持一致。',
    };
    const en = {
      nav: 'Agent Chromium',
      title: 'Agent Chromium',
      intro: 'Choose the browser this plugin drives. Checking the machine never starts it or disturbs a running page.',
      current: 'Browser in use',
      source_bundled: 'Bundled with the plugin',
      source_config: 'Pinned by hand',
      source_system: 'Auto-detected',
      source_missing: 'Not found',
      configured: 'Pinned',
      auto: 'Automatic',
      bundledYes: 'Bundles its own Chromium',
      bundledNo: 'Slim build (no bundled browser) — pick a local browser or enter one by hand',
      configuredMissing: 'The pinned path no longer exists; the automatic choice is being used.',
      autoHint: 'Nothing is pinned; the resolver picked this.',
      browserRunning: 'Browser running',
      browserStopped: 'Browser stopped',
      browserRunningDetail: 'pid {pid} · port {port}',
      scanTitle: 'Chromium-family browsers on this machine',
      scanHint: 'Scans common install locations, the registry App Paths, and any browser bundled with or configured for this plugin.',
      scan: 'Check this machine',
      scanning: 'Checking…',
      scanEmpty: 'No Chromium-family browser was found. Enter an .exe path below.',
      use: 'Use',
      inUse: 'In use',
      kind_bundled: 'Bundled',
      kind_configured: 'Configured',
      kind_detected: 'Detected',
      manualTitle: 'Pick a browser by hand',
      manualHint: 'Enter the full path to a Chromium-family browser .exe. Saving reloads the plugin; the browser launches from the new path on its next use.',
      placeholder: 'e.g. D:\\Program Files\\Supermium\\chrome.exe',
      save: 'Save',
      saving: 'Saving…',
      reset: 'Use automatic choice',
      saved: 'Saved. The plugin is reloading; the browser will use the new path next time.',
      unchanged: 'The path did not change.',
      pathRequired: 'Enter a path, or use "Use automatic choice".',
      loading: 'Reading settings…',
      loadFailed: 'Could not read the plugin settings',
      scanFailed: 'Check failed',
      saveFailed: 'Save failed',
      retry: 'Retry',
      note: 'dsh_chromium_status reports the same binary and source values.',
    };

    const CSS = `
.ach-page{display:flex;flex-direction:column;gap:14px;padding:4px 4px 24px;max-width:820px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.5;box-sizing:border-box}
.ach-title{margin:0;font-size:20px;font-weight:600;letter-spacing:-.01em}
.ach-sub{margin:4px 0 0;font-size:13px;color:var(--dsw-alias-label-secondary)}
.ach-card{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);box-sizing:border-box;min-width:0}
.ach-cardTitle{font-size:13px;font-weight:600}
.ach-path{font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all;color:var(--dsw-alias-label-primary)}
.ach-hint{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.ach-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
.ach-between{justify-content:space-between}
.ach-badges{display:flex;flex-wrap:wrap;gap:6px}
.ach-badge{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;line-height:1.6;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.ach-badge.good{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:currentColor}
.ach-badge.warn{color:var(--dsw-alias-state-warn-primary,#d97706);border-color:currentColor}
.ach-badge.accent{color:var(--dsw-alias-brand-primary,#4d6bfe);border-color:currentColor}
.ach-state{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.ach-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#94a3b8)}
.ach-dot.on{background:var(--dsw-alias-state-success-primary,#16a34a)}
.ach-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;white-space:nowrap;transition:border-color .15s,background .15s,opacity .15s}
.ach-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.ach-btn:disabled{opacity:.5;cursor:default}
.ach-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ach-btn.primary{background:var(--dsw-alias-brand-primary,#4d6bfe);border-color:transparent;color:#fff}
.ach-btn.primary:hover:not(:disabled){color:#fff;filter:brightness(1.06)}
.ach-input{flex:1;min-width:220px;height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:12.5px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;box-sizing:border-box}
.ach-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.ach-list{display:flex;flex-direction:column;gap:8px;min-width:0}
.ach-item{display:flex;align-items:center;gap:10px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);min-width:0}
.ach-item.current{border-color:var(--dsw-alias-brand-primary)}
.ach-itemMain{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.ach-itemName{font-size:12.5px;font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ach-version{font-weight:400;font-size:11px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.ach-msg{margin:0;font-size:12px}
.ach-msg.error{color:var(--dsw-alias-state-error-primary,#dc2626)}
.ach-msg.ok{color:var(--dsw-alias-state-success-primary,#16a34a)}
.ach-note{margin:0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
@media (max-width:640px){.ach-item{flex-wrap:wrap}.ach-itemMain{flex-basis:100%}}
`;

    function delay(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function bridgeUrl(endpoint) {
      try {
        return new URL(`${BRIDGE_PATH}/${endpoint}`, document.baseURI).toString();
      } catch {
        return `/${BRIDGE_PATH}/${endpoint}`;
      }
    }

    async function callBridge(endpoint, payload) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const response = await fetch(bridgeUrl(endpoint), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload || {}),
          credentials: 'same-origin',
          signal: controller.signal,
        });
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (!response.ok) {
          return {
            ok: false,
            message: (data && data.message) || `HTTP ${response.status}`,
          };
        }
        if (!data || data.ok !== true) {
          return {
            ok: false,
            message: (data && data.message) || 'unexpected bridge response',
          };
        }
        return { ok: true, value: data.value };
      } catch (error) {
        return {
          ok: false,
          message: error && error.name === 'AbortError' ? 'request timed out' : String((error && error.message) || error),
        };
      } finally {
        clearTimeout(timer);
      }
    }

    function fallbackTranslate(key, params) {
      const languages = typeof navigator !== 'undefined' && Array.isArray(navigator.languages)
        ? navigator.languages
        : [typeof navigator !== 'undefined' ? navigator.language : 'en'];
      const chinese = languages.some((language) => /^zh/i.test(String(language || '')));
      const template = (chinese ? zh : en)[key] || zh[key] || key;
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
    }

    function badge(text, tone, key) {
      return h('span', { key, className: `ach-badge${tone ? ` ${tone}` : ''}` }, text);
    }

    function SettingsPage(props) {
      const translate = typeof props.t === 'function' ? props.t : fallbackTranslate;
      const [info, setInfo] = useState(null);
      const [loaded, setLoaded] = useState(false);
      const [loadError, setLoadError] = useState('');
      const [error, setError] = useState('');
      const [message, setMessage] = useState('');
      const [scan, setScan] = useState(null);
      const [scanning, setScanning] = useState(false);
      const [input, setInput] = useState('');
      const [saving, setSaving] = useState(false);
      const mounted = useRef(true);
      const inputTouched = useRef(false);

      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
        };
      }, []);

      const loadInfo = useCallback(async (attempts) => {
        const tries = attempts || 1;
        let result = null;
        for (let i = 0; i < tries; i += 1) {
          result = await callBridge('describe');
          if (result.ok) break;
          if (i + 1 < tries) await delay(400);
        }
        if (!mounted.current) return result;
        if (result && result.ok) {
          setInfo(result.value);
          setLoadError('');
        } else {
          setLoadError((result && result.message) || 'load failed');
        }
        setLoaded(true);
        return result;
      }, []);

      useEffect(() => {
        loadInfo(1);
      }, [loadInfo]);

      useEffect(() => {
        if (info && !inputTouched.current) setInput(info.configuredPath || '');
      }, [info]);

      const runScan = async () => {
        setScanning(true);
        setError('');
        setMessage('');
        const result = await callBridge('scan');
        if (!mounted.current) return;
        if (result.ok) setScan(result.value);
        else setError(result.message || translate('scanFailed'));
        setScanning(false);
      };

      const savePath = async (nextPath, fromInput) => {
        const value = String(nextPath || '').trim();
        if (fromInput && !value) {
          setError(translate('pathRequired'));
          setMessage('');
          return;
        }
        setSaving(true);
        setError('');
        setMessage('');
        const result = await callBridge('set-browser', { chromePath: value });
        if (!mounted.current) return;
        if (!result.ok) {
          setError(result.message || translate('saveFailed'));
          setSaving(false);
          return;
        }
        inputTouched.current = false;
        setInput(result.value.chromePath || '');
        setMessage(result.value.changed ? translate('saved') : translate('unchanged'));
        if (result.value.changed) {
          await delay(450);
          await loadInfo(4);
          if (mounted.current) setScan(null);
        }
        if (mounted.current) setSaving(false);
      };

      const source = info && info.resolved ? info.resolved.source || 'missing' : 'missing';
      const currentPath = info && info.resolved ? info.resolved.path || '' : '';
      const sourceTone = source === 'missing' ? 'warn' : source === 'config' ? 'accent' : '';
      const kindLabel = (kind) => translate(`kind_${kind}`);

      const currentCard = info
        ? h(
            'section',
            { className: 'ach-card' },
            h('div', { className: 'ach-cardTitle' }, translate('current')),
            h('div', { className: 'ach-path' }, currentPath || translate('source_missing')),
            h(
              'div',
              { className: 'ach-badges' },
              badge(translate(`source_${source}`), sourceTone, 'source'),
              badge(info.configuredPath ? translate('configured') : translate('auto'), info.configuredPath ? 'accent' : '', 'mode'),
              info.bundled ? badge(translate('bundledYes'), '', 'bundled') : badge(translate('bundledNo'), 'warn', 'bundled'),
            ),
            h(
              'div',
              { className: 'ach-state' },
              h('span', { className: `ach-dot${info.browser && info.browser.running ? ' on' : ''}` }),
              info.browser && info.browser.running
                ? translate('browserRunning')
                : translate('browserStopped'),
              info.browser && info.browser.running
                ? h(
                    'span',
                    { className: 'ach-version' },
                    translate('browserRunningDetail', { pid: info.browser.pid, port: info.browser.port }),
                  )
                : null,
              info.browser && info.browser.version ? h('span', { className: 'ach-version' }, info.browser.version) : null,
            ),
            !info.configuredPath ? h('p', { className: 'ach-hint' }, translate('autoHint')) : null,
            info.configuredMissing ? h('p', { className: 'ach-msg error' }, translate('configuredMissing')) : null,
          )
        : h(
            'section',
            { className: 'ach-card' },
            h(
              'div',
              { className: 'ach-row ach-between' },
              h('p', { className: 'ach-hint' }, loaded ? loadError || translate('loadFailed') : translate('loading')),
              loaded && !info
                ? h(
                    'button',
                    { className: 'ach-btn', type: 'button', onClick: () => { setLoaded(false); setLoadError(''); loadInfo(2); } },
                    translate('retry'),
                  )
                : null,
            ),
          );

      const scanCard = h(
        'section',
        { className: 'ach-card' },
        h(
          'div',
          { className: 'ach-row ach-between' },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('div', { className: 'ach-cardTitle' }, translate('scanTitle')),
            h('p', { className: 'ach-hint' }, translate('scanHint')),
          ),
          h(
            'button',
            { className: 'ach-btn', type: 'button', disabled: scanning || saving, onClick: runScan },
            scanning ? translate('scanning') : translate('scan'),
          ),
        ),
        scan
          ? scan.candidates.length
            ? h(
                'div',
                { className: 'ach-list' },
                scan.candidates.map((candidate) => {
                  const isCurrent = Boolean(
                    currentPath && candidate.path && candidate.path.toLowerCase() === currentPath.toLowerCase(),
                  );
                  return h(
                    'div',
                    { key: candidate.path, className: `ach-item${isCurrent ? ' current' : ''}` },
                    h(
                      'div',
                      { className: 'ach-itemMain' },
                      h(
                        'div',
                        { className: 'ach-itemName' },
                        h('span', null, candidate.name),
                        candidate.version ? h('span', { className: 'ach-version' }, candidate.version) : null,
                        badge(kindLabel(candidate.kind), candidate.kind === 'bundled' ? 'good' : candidate.kind === 'configured' ? 'accent' : '', `kind-${candidate.kind}`),
                      ),
                      h('div', { className: 'ach-path' }, candidate.path),
                    ),
                    h(
                      'button',
                      {
                        className: `ach-btn${isCurrent ? '' : ' primary'}`,
                        type: 'button',
                        disabled: saving || isCurrent,
                        onClick: () => savePath(candidate.path, false),
                      },
                      isCurrent ? translate('inUse') : translate('use'),
                    ),
                  );
                }),
              )
            : h('p', { className: 'ach-hint' }, translate('scanEmpty'))
          : null,
      );

      const manualCard = h(
        'section',
        { className: 'ach-card' },
        h('div', { className: 'ach-cardTitle' }, translate('manualTitle')),
        h('p', { className: 'ach-hint' }, translate('manualHint')),
        h(
          'div',
          { className: 'ach-row' },
          h('input', {
            className: 'ach-input',
            type: 'text',
            value: input,
            placeholder: translate('placeholder'),
            spellCheck: false,
            autoComplete: 'off',
            'aria-label': translate('manualTitle'),
            onChange: (event) => {
              inputTouched.current = true;
              setInput(event.target.value);
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !saving) savePath(input, true);
            },
          }),
          h(
            'button',
            { className: 'ach-btn primary', type: 'button', disabled: saving, onClick: () => savePath(input, true) },
            saving ? translate('saving') : translate('save'),
          ),
          info && info.configuredPath
            ? h(
                'button',
                { className: 'ach-btn', type: 'button', disabled: saving, onClick: () => savePath('', false) },
                translate('reset'),
              )
            : null,
        ),
      );

      return h(
        React.Fragment,
        null,
        h('style', { key: 'style' }, CSS),
        h(
          'div',
          { className: 'ach-page' },
          h(
            'div',
            null,
            h('h2', { className: 'ach-title' }, translate('title')),
            h('p', { className: 'ach-sub' }, translate('intro')),
          ),
          error ? h('p', { className: 'ach-msg error', role: 'alert' }, error) : null,
          message ? h('p', { className: 'ach-msg ok', role: 'status' }, message) : null,
          currentCard,
          scanCard,
          manualCard,
          h('p', { className: 'ach-note' }, translate('note')),
        ),
      );
    }

    function NavIcon(props) {
      const size = props && props.size ? props.size : 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('circle', { cx: 12, cy: 12, r: 8.2, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('circle', { cx: 12, cy: 12, r: 2.6, fill: 'currentColor' }),
        h('path', {
          d: 'M12 3.8v5.6M4.6 15.6l5.2-2.6M19.4 15.6l-5.2-2.6',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
        }),
      );
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS);
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-agent-chromium: copy dictionaries');
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: SECTION_ID,
            order: 30,
            label: () => t('nav'),
            locale: NS,
          },
          SettingsPage,
        ),
      );
      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register(
          {
            name: 'settings.section.icon',
            id: SECTION_ID,
          },
          NavIcon,
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    };
  },
});
