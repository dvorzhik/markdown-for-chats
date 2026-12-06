/*
 * Перехват копирования на страницах ИИ-чатов.
 *
 * Пользователь выделяет ответ и жмёт Ctrl+C. Мы забираем выделение и кладём
 * в буфер сразу два формата:
 *   text/html  — rich-вставка (Telegram Desktop, Gmail, Docs, Slack)
 *   text/plain — нативный markup (WhatsApp)
 *
 * Три источника, по порядку надёжности:
 *   1. живой DOM выделения (range.cloneContents)
 *   2. HTML, который Chrome положил в буфер (спасает при shadow DOM)
 *   3. markdown в plain-тексте
 *
 * Если ни один не дал структуры — не мешаем странице копировать как обычно.
 */
(function () {
  'use strict';

  if (!window.MDConv) return;

  var enabled = true;
  var dashes = true;
  var profile = 'chat';
  var bypassSelfCopy = false;
  var lastRaw = null;
  var toastHost = null;
  var toastBox = null;
  var toastTitle = null;
  var toastSub = null;
  var toastUndo = null;
  var toastTimer = null;
  var toastHover = false;

  try {
    chrome.storage.sync.get({ enabled: true, dashes: true, profile: 'chat' }, function (cfg) {
      enabled = cfg.enabled !== false;
      dashes = cfg.dashes !== false;
      profile = cfg.profile === 'docs' ? 'docs' : 'chat';
      syncFlags();
    });
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'sync') return;
      if (changes.enabled) enabled = changes.enabled.newValue !== false;
      if (changes.dashes) dashes = changes.dashes.newValue !== false;
      if (changes.profile) profile = changes.profile.newValue === 'docs' ? 'docs' : 'chat';
      syncFlags();
    });
  } catch (err) {
    /* страница вне контекста расширения — работаем с настройками по умолчанию */
  }

  // Скрипт в MAIN world не имеет доступа к chrome.storage, поэтому узнаёт
  // настройки через атрибуты на <html>.
  function syncFlags() {
    try {
      if (document.documentElement) {
        document.documentElement.dataset.mdconvEnabled = enabled ? '1' : '0';
        document.documentElement.dataset.mdconvDashes = dashes ? '1' : '0';
        document.documentElement.dataset.mdconvProfile = profile;
      }
    } catch (err) { /* ignore */ }
  }

  function convOptions() {
    return { dashes: dashes, profile: profile };
  }

  syncFlags();
  document.addEventListener('DOMContentLoaded', syncFlags);

  function log() {
    try {
      var args = Array.prototype.slice.call(arguments);
      console.info.apply(console, ['%c[Markdown для чатов]', 'color:#4f46e5;font-weight:600'].concat(args));
    } catch (err) { /* ignore */ }
  }

  function isEditable(node) {
    var el = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);

    for (; el; el = el.parentElement) {
      if (el.isContentEditable) return true;
      var tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    }
    return false;
  }

  function isUsable(result) {
    return !!(result && window.MDConv.isWorthConverting(result.blocks) &&
      (result.plain || result.html));
  }

  // Чем больше структуры — тем ценнее результат. Таблица весит больше всего:
  // именно её потеря выглядит как каша из склеенных ячеек.
  function score(result) {
    if (!result || !result.blocks) return -1;

    var total = 0;
    result.blocks.forEach(function (block) {
      if (block.type === 'table') total += 10;
      else if (block.type === 'code') total += 5;
      else if (block.type === 'list') total += 4;
      else if (block.type === 'quote') total += 3;
      else if (block.type === 'heading') total += 2;
      else total += 1;
    });
    return total;
  }

  function fromFragment(fragment) {
    if (!fragment) return null;
    try {
      return window.MDConv.convertDom(fragment, convOptions());
    } catch (err) {
      return null;
    }
  }

  // Список тегов в выделении — чтобы по консоли было видно,
  // из чего вообще состоит разметка чата.
  function collectTags(node) {
    var seen = {};
    var list = [];

    (function walk(current) {
      var kids = current.childNodes;
      if (!kids) return;

      for (var i = 0; i < kids.length; i++) {
        var kid = kids[i];
        if (kid.nodeType !== 1) continue;

        var tag = kid.tagName.toLowerCase();
        if (!seen[tag]) {
          seen[tag] = 1;
          if (list.length < 18) list.push(tag);
        }
        walk(kid);
      }
    })(node);

    return list.join(',');
  }

  function fromClipboardHtml(html) {
    if (!html || html.length < 20) return null;
    try {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      if (!doc || !doc.body) return null;
      return window.MDConv.convertDom(doc.body, convOptions());
    } catch (err) {
      return null;
    }
  }

  function fromPlainText(text) {
    if (!text || text.length < 40) return null;
    try {
      return window.MDConv.convertMarkdown(text, convOptions());
    } catch (err) {
      return null;
    }
  }

  // Если выделение целиком внутри семантического элемента (заголовка, цитаты,
  // кода, списка или таблицы), range.cloneContents() теряет внешнюю обёртку.
  // Аккуратно восстанавливаем контекст предков.
  function wrapSelectionFragment(fragment, range) {
    if (!fragment || !range) return fragment;

    var cur = range.commonAncestorContainer;
    if (cur && cur.nodeType !== 1) cur = cur.parentElement;
    if (!cur) return fragment;

    var hasLi = !!(fragment.querySelector && fragment.querySelector('li'));
    var hasTr = !!(fragment.querySelector && fragment.querySelector('tr, thead, tbody, tfoot'));

    var wrapped = fragment;
    for (var depth = 0; cur && depth < 6; depth++, cur = cur.parentElement) {
      var tag = cur.tagName;
      if (!tag || tag === 'BODY' || tag === 'HTML') break;

      var wrapTag = null;
      if (tag === 'B' || tag === 'STRONG' || tag === 'I' || tag === 'EM' ||
          tag === 'S' || tag === 'DEL' || tag === 'STRIKE' || tag === 'CODE' ||
          tag === 'A' || tag === 'PRE' || tag === 'BLOCKQUOTE' || /^H[1-6]$/.test(tag)) {
        wrapTag = tag;
      } else if ((tag === 'UL' || tag === 'OL') && hasLi) {
        wrapTag = tag;
        hasLi = false;
      } else if (tag === 'TABLE' && hasTr) {
        wrapTag = tag;
        hasTr = false;
      }

      if (!wrapTag) continue;

      var box = document.createElement(wrapTag.toLowerCase());
      if (wrapTag === 'A' && cur.getAttribute('href')) {
        box.setAttribute('href', cur.getAttribute('href'));
      }
      if (wrapTag === 'OL' && cur.getAttribute('start')) {
        box.setAttribute('start', cur.getAttribute('start'));
      }
      if (wrapTag === 'CODE' && cur.className) {
        box.className = cur.className;
      }
      box.appendChild(wrapped);

      var nextFrag = document.createDocumentFragment();
      nextFrag.appendChild(box);
      wrapped = nextFrag;
    }

    return wrapped;
  }

  function onCopy(e) {
    if (bypassSelfCopy || !enabled) return;

    var clipboard = e.clipboardData;
    if (!clipboard) return;

    var selection = window.getSelection();
    if (!selection || !selection.rangeCount || selection.isCollapsed) return;

    var range;
    try {
      range = selection.getRangeAt(0);
    } catch (err) {
      return;
    }

    if (isEditable(range.commonAncestorContainer)) return;
    if (!String(selection.toString() || '').trim()) return;

    var fragment = null;

    try {
      fragment = wrapSelectionFragment(range.cloneContents(), range);
    } catch (err) {
      fragment = null;
    }

    var tags = fragment ? collectTags(fragment) : '';

    var domResult = fromFragment(fragment);

    var html = '';
    try {
      html = clipboard.getData('text/html');
    } catch (err) {
      html = '';
    }

    var text = '';
    try {
      text = clipboard.getData('text/plain');
    } catch (err) {
      text = '';
    }

    var candidates = [
      { result: domResult, source: 'dom' },
      { result: fromClipboardHtml(html), source: 'html' },
      { result: fromPlainText(text || selection.toString()), source: 'markdown' }
    ].filter(function (item) {
      return isUsable(item.result);
    });

    if (!candidates.length) {
      log('копирование пропущено: в выделении нет структуры', '| теги:', tags || '(пусто)');
      return;
    }

    // При равенстве выигрывает более ранний источник: dom → html → markdown.
    var best = candidates[0];
    for (var c = 1; c < candidates.length; c++) {
      if (score(candidates[c].result) > score(best.result)) best = candidates[c];
    }

    var result = best.result;
    var source = best.source;

    try {
      clipboard.setData('text/plain', result.plain);
      clipboard.setData('text/html', result.html);
    } catch (err) {
      log('не удалось записать буфер:', err);
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();

    var rawText = text || String(selection.toString() || '');
    lastRaw = rawText ? { source: 'content', plain: rawText } : null;

    var types = [];
    result.blocks.forEach(function (b) {
      if (types.indexOf(b.type) === -1) types.push(b.type);
    });
    log('скопировано через ' + source + ': ' + result.blocks.length +
      ' блоков [' + types.join(', ') + ']', '| теги:', tags || '(пусто)');

    showToast({ canUndo: !!lastRaw });
  }

  /* ---------- спасение кнопки «Скопировать ответ» ---------- */

  // Кнопка копирования у Gemini кладёт в буфер уже плоский текст, поэтому
  // разметку из неё не достать. Вместо этого перехватываем сам клик и берём
  // содержимое ответа прямо из DOM.
  var RESCUE_HOST = /(^|\.)gemini\.google\.com$/.test(location.hostname) ||
    window.__MDCONV_FORCE_RESCUE === true;

  var CONTENT_SELECTOR = 'message-content, [class*="markdown"], [class*="response-content"]';

  function buttonLabel(el) {
    if (!el || !el.getAttribute) return '';

    var aria = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
    if (aria) return aria.replace(/\s+/g, ' ');

    var tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'A' || el.getAttribute('role') === 'button') {
      return (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    }

    return '';
  }

  // Кнопка копирования: любая с подписью «скопировать / copy», кроме копирования
  // кода, ссылок и собственного запроса пользователя. Подпись может висеть на
  // самой кнопке, на иконке или на обёртке, поэтому поднимаемся по дереву.
  function asCopyButton(target) {
    var el = target;

    for (var depth = 0; el && depth < 6; depth++, el = el.parentElement) {
      var label = buttonLabel(el);
      if (!label) continue;
      if (!/(скопир|копир|copy)/i.test(label)) continue;
      if (/(код|code|ссылк|link|url|запрос|промпт|prompt|query)/i.test(label)) return null;
      if (el.closest && el.closest(
        'pre, code, [class*="code-block"], [class*="codeblock"], ' +
        'user-query, [class*="user-query"], [class*="query-content"], [data-test-id*="user"]'
      )) {
        return null;
      }
      return el;
    }

    return null;
  }

  function findResponseContainer(btn) {
    // 1) ближайший предок, внутри которого лежит блок ответа
    var el = btn.parentElement;
    for (var depth = 0; el && depth < 14; depth++, el = el.parentElement) {
      var found = el.querySelector(CONTENT_SELECTOR);
      if (found && !found.contains(btn) && (found.textContent || '').trim().length > 40) {
        return { el: found, how: 'ancestor' };
      }
    }

    // 2) последний блок ответа перед кнопкой в порядке документа
    var nodes = document.querySelectorAll(CONTENT_SELECTOR);
    var best = null;

    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.contains(btn)) continue;
      if ((node.textContent || '').trim().length < 40) continue;
      if (node.compareDocumentPosition(btn) & 4) best = node;
    }

    return best ? { el: best, how: 'document-order' } : null;
  }

  function safeConvert(el) {
    try {
      return window.MDConv.convertDom(el, convOptions());
    } catch (err) {
      return null;
    }
  }

  function writeClipboard(result) {
    var html = result.html;
    var plain = result.plain;

    function legacy() {
      var ta = document.createElement('textarea');
      ta.value = plain || ' ';
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);

      function onLegacyCopy(e) {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.clipboardData.setData('text/plain', plain || '');
        if (html) e.clipboardData.setData('text/html', html);
      }

      document.addEventListener('copy', onLegacyCopy, true);
      bypassSelfCopy = true;

      var ok = false;
      try {
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
      } catch (err) {
        ok = false;
      }

      bypassSelfCopy = false;
      document.removeEventListener('copy', onLegacyCopy, true);
      ta.remove();
      return ok;
    }

    if (navigator.clipboard && window.ClipboardItem) {
      navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([plain], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' })
      })]).then(function () {
        showToast({ canUndo: !!lastRaw });
      }).catch(function () {
        if (legacy()) showToast({ canUndo: !!lastRaw });
        else log('кнопка: не удалось записать буфер');
      });
      return;
    }

    if (legacy()) showToast({ canUndo: !!lastRaw });
  }

  function writePlainClipboard(text) {
    function legacyPlain() {
      var ta = document.createElement('textarea');
      ta.value = text || '';
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      bypassSelfCopy = true;
      var ok = false;
      try {
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
      } catch (err) {
        ok = false;
      }
      bypassSelfCopy = false;
      ta.remove();
      return ok;
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text || '').catch(function () {
        legacyPlain();
      });
    }
    legacyPlain();
    return Promise.resolve();
  }

  function restoreRaw() {
    if (!lastRaw) return;
    var saved = lastRaw;
    lastRaw = null;

    if (saved.source === 'main') {
      try {
        window.dispatchEvent(new CustomEvent('mdconv:restore-raw'));
      } catch (err) { /* ignore */ }
      return;
    }

    writePlainClipboard(saved.plain).then(function () {
      showRestoredToast();
    });
  }

  // Готовим результат ещё на pointerdown и гасим событие до обработчика Gemini:
  // иначе он успевает показать свою плашку и положить плоский текст.
  var pendingCopy = null;

  function onPointerDown(e) {
    if (!enabled || !RESCUE_HOST) return;
    if (e.button !== undefined && e.button !== 0) return;

    var btn = asCopyButton(e.target);
    if (!btn) return;

    var found = findResponseContainer(btn);
    if (!found) return;

    var result = safeConvert(found.el);
    if (!isUsable(result)) return;

    var rawElText = String(found.el.innerText || found.el.textContent || '').trim();
    pendingCopy = { btn: btn, result: result, raw: rawElText, at: Date.now() };
    e.stopImmediatePropagation();
  }

  function onClickCopyResponse(e) {
    if (!enabled || !RESCUE_HOST) return;

    var btn = asCopyButton(e.target);

    if (!btn) {
      // диагностика: видно, какую кнопку нажали, если перехват не случился
      var any = e.target && e.target.closest
        ? e.target.closest('button, [role="button"], a')
        : null;
      var anyLabel = any ? buttonLabel(any) : '';

      if (anyLabel && /(скопир|копир|copy)/i.test(anyLabel)) {
        log('кнопка с копированием не перехвачена: «' + anyLabel + '»');
      }
      return;
    }

    var result = null;
    var rawText = '';

    if (pendingCopy && pendingCopy.btn === btn && Date.now() - pendingCopy.at < 3000) {
      result = pendingCopy.result;
      rawText = pendingCopy.raw || '';
    } else {
      var found = findResponseContainer(btn);
      if (!found) {
        log('кнопка «скопировать ответ»: не найден блок ответа');
        return;
      }
      result = safeConvert(found.el);
      rawText = String(found.el.innerText || found.el.textContent || '').trim();
    }

    pendingCopy = null;

    if (!isUsable(result)) {
      log('кнопка «скопировать ответ»: в блоке нет структуры');
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();

    lastRaw = rawText ? { source: 'content', plain: rawText } : null;
    writeClipboard(result);
    log('кнопка «скопировать ответ» перехвачена: ' + result.blocks.length + ' блоков');
  }

  function ensureToast() {
    if (toastHost) return;

    toastHost = document.createElement('div');
    toastHost.style.cssText =
      'position:fixed;z-index:2147483647;right:16px;bottom:16px;pointer-events:none;';

    var shadow = toastHost.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<style>' +
      '.t{display:flex;gap:10px;align-items:center;padding:10px 13px 11px 14px;border-radius:12px;' +
      'background:rgba(17,20,24,.95);color:#fff;pointer-events:none;' +
      'font:500 13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;' +
      'box-shadow:0 10px 30px rgba(0,0,0,.32);opacity:0;transform:translateY(10px);' +
      'transition:opacity .18s ease,transform .18s ease;max-width:360px;}' +
      '.t.on{opacity:1;transform:none;pointer-events:auto;}' +
      '.ic{width:18px;height:18px;border-radius:50%;background:#22c55e;color:#06240f;' +
      'display:grid;place-items:center;font-size:11px;font-weight:800;flex:0 0 auto;}' +
      '.msg{min-width:0;flex:1 1 auto;}' +
      '.sub{color:#9aa5b1;font-weight:400;font-size:11.5px;margin-top:2px;letter-spacing:.01em;}' +
      '.undo{appearance:none;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.08);' +
      'color:#e5e9f0;border-radius:7px;padding:5px 9px;font:600 11.5px/1 inherit;cursor:pointer;' +
      'flex:0 0 auto;white-space:nowrap;transition:background .14s ease,border-color .14s ease;}' +
      '.undo:hover{background:rgba(255,255,255,.18);border-color:rgba(255,255,255,.38);}' +
      '.undo.hide{display:none;}' +
      '</style>' +
      '<div class="t">' +
        '<span class="ic">✓</span>' +
        '<div class="msg">' +
          '<div class="title">Скопировано с форматированием</div>' +
          '<div class="sub"></div>' +
        '</div>' +
        '<button type="button" class="undo">Как есть</button>' +
      '</div>';

    document.documentElement.appendChild(toastHost);
    toastBox = shadow.querySelector('.t');
    toastTitle = shadow.querySelector('.title');
    toastSub = shadow.querySelector('.sub');
    toastUndo = shadow.querySelector('.undo');

    toastBox.addEventListener('mouseenter', function () {
      toastHover = true;
      clearTimeout(toastTimer);
    });
    toastBox.addEventListener('mouseleave', function () {
      toastHover = false;
      scheduleToastHide(1800);
    });
    toastUndo.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      restoreRaw();
    });
  }

  function scheduleToastHide(ms) {
    clearTimeout(toastTimer);
    if (toastHover) return;
    toastTimer = setTimeout(function () {
      if (toastBox) toastBox.classList.remove('on');
    }, ms);
  }

  function showToast(opts) {
    ensureToast();
    var canUndo = !!(opts && opts.canUndo);
    toastTitle.textContent = 'Скопировано с форматированием';
    toastSub.textContent = profile === 'docs'
      ? 'документы · Gmail · Docs · Notion'
      : 'rich HTML · Telegram · Gmail · WhatsApp';
    toastUndo.classList.toggle('hide', !canUndo);
    toastBox.classList.add('on');
    scheduleToastHide(canUndo ? 3400 : 2100);
  }

  function showRestoredToast() {
    ensureToast();
    toastTitle.textContent = 'Скопировано как есть';
    toastSub.textContent = 'оригинальный текст в буфере';
    toastUndo.classList.add('hide');
    toastBox.classList.add('on');
    scheduleToastHide(1600);
  }

  // window + capture: регистрируемся раньше самой страницы, чтобы её
  // собственный обработчик копирования не успел перехватить событие.
  window.addEventListener('copy', onCopy, true);

  // Кнопку «Скопировать ответ» обрабатываем на pointerdown + click: если дать
  // ей сработать, в буфер уйдёт плоский текст, а из него разметку не вернуть.
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('click', onClickCopyResponse, true);

  // Обратная связь от clipboard-main.js (MAIN world) при перехвате кнопок Copy.
  window.addEventListener('mdconv:copied', function (e) {
    if (!enabled) return;
    var detail = e && e.detail ? e.detail : null;
    if (detail) {
      var types = Array.isArray(detail.types) ? detail.types.join(', ') : '';
      log('кнопка «скопировать» перехвачена (' + (detail.source || 'button') + '): ' +
        (detail.count || 0) + ' блоков' + (types ? ' [' + types + ']' : ''));
      lastRaw = detail.hasRaw ? { source: 'main' } : null;
    } else {
      lastRaw = null;
    }
    showToast({ canUndo: !!lastRaw });
  });

  window.addEventListener('mdconv:restored', function () {
    showRestoredToast();
  });
})();
