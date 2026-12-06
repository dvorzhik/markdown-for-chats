/*
 * Попап: превью, профили вывода и ручной конвертер (Markdown + HTML из буфера).
 */
(function () {
  'use strict';

  var md = document.getElementById('md');
  var rich = document.getElementById('rich');
  var plain = document.getElementById('plain');
  var statusEl = document.getElementById('status');
  var hint = document.getElementById('source-hint');
  var clearBtn = document.getElementById('clear');
  var copyBtn = document.getElementById('copy');
  var enabled = document.getElementById('enabled');
  var dashes = document.getElementById('dashes');
  var tabRich = document.getElementById('tab-rich');
  var siteDot = document.getElementById('site-dot');
  var siteStatus = document.getElementById('site-status');
  var profileBtns = document.querySelectorAll('.seg[data-profile]');

  var current = { html: '', plain: '', blocks: [] };
  var profile = 'chat';
  var sourceHtml = '';
  var activeSiteName = null;
  var renderTimer = null;
  var statusTimer = null;

  var KNOWN_HOSTS = [
    { re: /(^|\.)chatgpt\.com$/, name: 'ChatGPT' },
    { re: /(^|\.)chat\.openai\.com$/, name: 'ChatGPT' },
    { re: /(^|\.)gemini\.google\.com$/, name: 'Gemini' },
    { re: /(^|\.)claude\.ai$/, name: 'Claude' },
    { re: /(^|\.)chat\.deepseek\.com$/, name: 'DeepSeek' },
    { re: /(^|\.)perplexity\.ai$/, name: 'Perplexity' },
    { re: /(^|\.)grok\.com$/, name: 'Grok' },
    { re: /(^|\.)copilot\.microsoft\.com$/, name: 'Copilot' },
    { re: /(^|\.)chat\.mistral\.ai$/, name: 'Mistral' },
    { re: /(^|\.)aistudio\.google\.com$/, name: 'AI Studio' },
    { re: /(^|\.)notebooklm\.google\.com$/, name: 'NotebookLM' }
  ];

  /* --------------------------- бейдж и статус --------------------------- */

  function updateBadge(isEnabled) {
    try {
      if (!chrome.action) return;
      chrome.action.setBadgeText({ text: isEnabled ? '' : 'OFF' });
      if (!isEnabled) {
        chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
      }
    } catch (err) { /* ignore */ }
  }

  function updateSiteStatus() {
    if (!enabled.checked) {
      siteDot.className = 'dot off';
      siteStatus.textContent = 'Перехват выключен · ручной режим работает';
      return;
    }
    if (activeSiteName) {
      siteDot.className = 'dot';
      siteStatus.textContent = 'Активно на вкладке: ' + activeSiteName;
      return;
    }
    siteDot.className = 'dot manual';
    siteStatus.textContent = 'Ручной режим · на любом сайте доступно ПКМ → «Скопировать для чата»';
  }

  function detectActiveTab() {
    try {
      if (!chrome.tabs || !chrome.tabs.query) return;
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        var tab = tabs && tabs[0];
        var url = tab && tab.url ? tab.url : '';
        activeSiteName = null;
        if (url) {
          try {
            var host = new URL(url).hostname;
            for (var i = 0; i < KNOWN_HOSTS.length; i++) {
              if (KNOWN_HOSTS[i].re.test(host)) {
                activeSiteName = KNOWN_HOSTS[i].name;
                break;
              }
            }
          } catch (err) { /* ignore */ }
        }
        updateSiteStatus();
      });
    } catch (err) { /* ignore */ }
  }

  /* --------------------------- настройки и профиль --------------------------- */

  function applyProfileUi() {
    Array.prototype.forEach.call(profileBtns, function (btn) {
      var active = btn.dataset.profile === profile;
      btn.classList.toggle('on', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    tabRich.textContent = profile === 'docs' ? 'Gmail / Docs' : 'Telegram / Gmail';
    copyBtn.textContent = profile === 'docs' ? 'Скопировать для доков' : 'Скопировать для чата';
  }

  function convOptions() {
    return { dashes: dashes.checked, profile: profile };
  }

  try {
    chrome.storage.sync.get({ enabled: true, dashes: true, profile: 'chat' }, function (cfg) {
      enabled.checked = cfg.enabled !== false;
      dashes.checked = cfg.dashes !== false;
      profile = cfg.profile === 'docs' ? 'docs' : 'chat';
      applyProfileUi();
      updateBadge(enabled.checked);
      updateSiteStatus();
      render();
    });
  } catch (err) { /* ignore */ }

  enabled.addEventListener('change', function () {
    updateBadge(enabled.checked);
    updateSiteStatus();
    try {
      chrome.storage.sync.set({ enabled: enabled.checked });
    } catch (err) { /* ignore */ }
  });

  dashes.addEventListener('change', function () {
    try {
      chrome.storage.sync.set({ dashes: dashes.checked });
    } catch (err) { /* ignore */ }
    render();
  });

  Array.prototype.forEach.call(profileBtns, function (btn) {
    btn.addEventListener('click', function () {
      var next = btn.dataset.profile === 'docs' ? 'docs' : 'chat';
      if (next === profile) return;
      profile = next;
      applyProfileUi();
      try {
        chrome.storage.sync.set({ profile: profile });
      } catch (err) { /* ignore */ }
      render();
    });
  });

  /* --------------------------- черновик (session) --------------------------- */

  function saveDraft() {
    try {
      if (chrome.storage && chrome.storage.session) {
        chrome.storage.session.set({
          draftText: md.value,
          draftHtml: sourceHtml
        });
      }
    } catch (err) { /* ignore */ }
  }

  function loadDraft() {
    return new Promise(function (resolve) {
      try {
        if (!chrome.storage || !chrome.storage.session) {
          resolve(false);
          return;
        }
        chrome.storage.session.get({ draftText: '', draftHtml: '' }, function (data) {
          if (data && (data.draftText || data.draftHtml)) {
            md.value = data.draftText || '';
            sourceHtml = data.draftHtml || '';
            render();
            resolve(true);
          } else {
            resolve(false);
          }
        });
      } catch (err) {
        resolve(false);
      }
    });
  }

  /* --------------------------- рендер --------------------------- */

  function bodyOf(html) {
    return html.replace(/^[\s\S]*?<body>/, '').replace(/<\/body>[\s\S]*$/, '');
  }

  function convertFromHtml(html) {
    if (!html || html.length < 15) return null;
    try {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      if (!doc || !doc.body) return null;
      return MDConv.convertDom(doc.body, convOptions());
    } catch (err) {
      return null;
    }
  }

  function render() {
    var text = md.value;
    var hasContent = !!(text.trim() || sourceHtml.trim());
    clearBtn.classList.toggle('hidden', !hasContent);

    if (!hasContent) {
      current = { html: '', plain: '', blocks: [] };
      rich.innerHTML = '<span class="empty">Пока пусто</span>';
      plain.textContent = '';
      hint.textContent = '';
      return;
    }

    var usedHtml = false;
    if (sourceHtml) {
      var domRes = convertFromHtml(sourceHtml);
      if (domRes && domRes.blocks && domRes.blocks.length) {
        current = domRes;
        usedHtml = true;
      }
    }

    if (!usedHtml) {
      current = MDConv.convertMarkdown(text, convOptions());
    }

    rich.innerHTML = bodyOf(current.html);
    plain.textContent = current.plain;
    hint.textContent = usedHtml
      ? 'HTML · ' + current.blocks.length + ' бл.'
      : text.length + ' симв.';
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(function () {
      render();
      saveDraft();
    }, 120);
  }

  md.addEventListener('input', function () {
    sourceHtml = '';
    scheduleRender();
  });

  md.addEventListener('paste', function (e) {
    var dt = e.clipboardData;
    if (!dt) return;
    var html = dt.getData('text/html') || '';
    var text = dt.getData('text/plain') || '';
    if (!html) return;

    var domRes = convertFromHtml(html);
    var mdRes = text ? MDConv.convertMarkdown(text, convOptions()) : null;
    var domHasStruct = !!(domRes && MDConv.isWorthConverting(domRes.blocks));
    var mdHasStruct = !!(mdRes && MDConv.isWorthConverting(mdRes.blocks));

    if (domHasStruct && !mdHasStruct) {
      e.preventDefault();
      sourceHtml = html;
      md.value = text || (domRes.plain || '');
      render();
      saveDraft();
    }
  });

  clearBtn.addEventListener('click', function () {
    md.value = '';
    sourceHtml = '';
    render();
    saveDraft();
    md.focus();
  });

  /* --------------------------- буфер --------------------------- */

  function setStatus(ok, text) {
    statusEl.textContent = text;
    statusEl.className = 'status ' + (ok ? 'ok' : 'bad');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(function () {
      statusEl.textContent = '';
      statusEl.className = 'status';
    }, 2400);
  }

  function legacyCopy(plainText, htmlText) {
    var ta = document.createElement('textarea');
    ta.value = plainText || ' ';
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);

    function onCopy(e) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.clipboardData.setData('text/plain', plainText || '');
      if (htmlText) e.clipboardData.setData('text/html', htmlText);
    }

    document.addEventListener('copy', onCopy, true);

    var ok = false;
    try {
      ta.focus();
      ta.select();
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }

    document.removeEventListener('copy', onCopy, true);
    ta.remove();
    return ok;
  }

  function copyForChat() {
    if (!current.html && !current.plain) {
      setStatus(false, 'нечего копировать');
      return;
    }

    if (legacyCopy(current.plain, current.html)) {
      setStatus(true, '✓ в буфере');
      return;
    }

    if (navigator.clipboard && window.ClipboardItem) {
      navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([current.plain], { type: 'text/plain' }),
        'text/html': new Blob([current.html], { type: 'text/html' })
      })]).then(function () {
        setStatus(true, '✓ в буфере');
      }).catch(function () {
        setStatus(false, '✕ не удалось');
      });
      return;
    }

    setStatus(false, '✕ не удалось');
  }

  function applyClipboardPayload(html, text) {
    var cleanText = text || '';
    var domRes = html ? convertFromHtml(html) : null;
    var mdRes = cleanText ? MDConv.convertMarkdown(cleanText, convOptions()) : null;

    var domWorth = !!(domRes && MDConv.isWorthConverting(domRes.blocks));
    var mdWorth = !!(mdRes && MDConv.isWorthConverting(mdRes.blocks));

    if (domWorth && !mdWorth) {
      sourceHtml = html;
      md.value = cleanText || domRes.plain || '';
      render();
      saveDraft();
      return true;
    }

    if (cleanText.trim()) {
      sourceHtml = '';
      md.value = cleanText;
      render();
      saveDraft();
      return true;
    }

    if (domRes && domRes.blocks && domRes.blocks.length) {
      sourceHtml = html;
      md.value = domRes.plain || '';
      render();
      saveDraft();
      return true;
    }

    return false;
  }

  function readClipboard() {
    if (!navigator.clipboard) return Promise.resolve(false);

    if (navigator.clipboard.read) {
      return navigator.clipboard.read().then(function (items) {
        if (!items || !items.length) return false;
        var item = items[0];
        var types = item.types || [];
        var pHtml = types.indexOf('text/html') !== -1
          ? item.getType('text/html').then(function (b) { return b.text(); }).catch(function () { return ''; })
          : Promise.resolve('');
        var pPlain = types.indexOf('text/plain') !== -1
          ? item.getType('text/plain').then(function (b) { return b.text(); }).catch(function () { return ''; })
          : Promise.resolve('');

        return Promise.all([pHtml, pPlain]).then(function (parts) {
          return applyClipboardPayload(parts[0], parts[1]);
        });
      }).catch(function () {
        if (!navigator.clipboard.readText) return false;
        return navigator.clipboard.readText().then(function (text) {
          return applyClipboardPayload('', text);
        }).catch(function () {
          return false;
        });
      });
    }

    if (navigator.clipboard.readText) {
      return navigator.clipboard.readText().then(function (text) {
        return applyClipboardPayload('', text);
      }).catch(function () {
        return false;
      });
    }

    return Promise.resolve(false);
  }

  copyBtn.addEventListener('click', copyForChat);

  document.getElementById('paste').addEventListener('click', function () {
    readClipboard().then(function (ok) {
      if (!ok) setStatus(false, 'буфер пуст или нет доступа');
    });
  });

  /* --------------------------- вкладки --------------------------- */

  var tabs = document.querySelectorAll('.tab');

  Array.prototype.forEach.call(tabs, function (tab) {
    tab.addEventListener('click', function () {
      Array.prototype.forEach.call(tabs, function (t) {
        t.classList.toggle('on', t === tab);
      });
      var richPane = document.getElementById('pane-rich');
      var plainPane = document.getElementById('pane-plain');
      var isRich = tab.dataset.tab === 'rich';
      richPane.classList.toggle('hidden', !isRich);
      plainPane.classList.toggle('hidden', isRich);
    });
  });

  /* --------------------------- старт --------------------------- */

  applyProfileUi();
  detectActiveTab();

  // Восстанавливаем черновик из текущей сессии; если пуст — подхватываем буфер.
  loadDraft().then(function (hasDraft) {
    if (hasDraft) return;
    readClipboard().then(function (ok) {
      if (!ok) render();
    });
  });
})();
