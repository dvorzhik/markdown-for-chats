/*
 * Попап: превью и ручной конвертер.
 * Нужен, когда ответ скопирован кнопкой «Copy» (async clipboard, без события copy)
 * или когда текст пришёл из другого источника.
 */
(function () {
  'use strict';

  var md = document.getElementById('md');
  var rich = document.getElementById('rich');
  var plain = document.getElementById('plain');
  var statusEl = document.getElementById('status');
  var hint = document.getElementById('source-hint');
  var enabled = document.getElementById('enabled');
  var dashes = document.getElementById('dashes');

  var current = { html: '', plain: '' };
  var renderTimer = null;
  var statusTimer = null;

  /* --------------------------- настройки --------------------------- */

  try {
    chrome.storage.sync.get({ enabled: true, dashes: true }, function (cfg) {
      enabled.checked = cfg.enabled !== false;
      dashes.checked = cfg.dashes !== false;
      render();
    });
  } catch (err) { /* ignore */ }

  enabled.addEventListener('change', function () {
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

  /* --------------------------- рендер --------------------------- */

  function bodyOf(html) {
    return html.replace(/^[\s\S]*?<body>/, '').replace(/<\/body>[\s\S]*$/, '');
  }

  function render() {
    var text = md.value;

    if (!text.trim()) {
      current = { html: '', plain: '' };
      rich.innerHTML = '<span class="empty">Пока пусто</span>';
      plain.textContent = '';
      hint.textContent = '';
      return;
    }

    current = MDConv.convertMarkdown(text, { dashes: dashes.checked });
    rich.innerHTML = bodyOf(current.html);
    plain.textContent = current.plain;
    hint.textContent = text.length + ' симв.';
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 120);
  }

  md.addEventListener('input', scheduleRender);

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

  function readClipboard() {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      return Promise.resolve(false);
    }
    return navigator.clipboard.readText().then(function (text) {
      if (!text || !text.trim()) return false;
      md.value = text;
      render();
      return true;
    }).catch(function () {
      return false;
    });
  }

  document.getElementById('copy').addEventListener('click', copyForChat);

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
      var rich_pane = document.getElementById('pane-rich');
      var plain_pane = document.getElementById('pane-plain');
      var isRich = tab.dataset.tab === 'rich';
      rich_pane.classList.toggle('hidden', !isRich);
      plain_pane.classList.toggle('hidden', isRich);
    });
  });

  /* --------------------------- старт --------------------------- */

  // Если попап открыли сразу после копирования — подхватываем буфер.
  readClipboard().then(function (ok) {
    if (!ok) render();
  });
})();
