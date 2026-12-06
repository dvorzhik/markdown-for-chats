/*
 * Service worker (MV3):
 *  - поддерживает бейдж OFF на иконке, когда перехват выключен;
 *  - добавляет пункт контекстного меню «Скопировать для чата» на любом сайте
 *    (работает через activeTab + scripting, без лишних host_permissions).
 */
'use strict';

var MENU_ID = 'mdconv-copy-selection';

function syncBadge(isEnabled) {
  try {
    chrome.action.setBadgeText({ text: isEnabled ? '' : 'OFF' });
    if (!isEnabled) {
      chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
    }
  } catch (err) { /* ignore */ }
}

function refreshBadge() {
  chrome.storage.sync.get({ enabled: true }, function (cfg) {
    syncBadge(cfg.enabled !== false);
  });
}

function ensureContextMenu() {
  chrome.contextMenus.removeAll(function () {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Скопировать для чата',
      contexts: ['selection']
    }, function () {
      void chrome.runtime.lastError;
    });
  });
}

chrome.runtime.onInstalled.addListener(function () {
  ensureContextMenu();
  refreshBadge();
});

chrome.runtime.onStartup.addListener(function () {
  ensureContextMenu();
  refreshBadge();
});

chrome.storage.onChanged.addListener(function (changes, area) {
  if (area === 'sync' && changes.enabled) {
    syncBadge(changes.enabled.newValue !== false);
  }
});

// Выполняется в изолированном мире активной вкладки после инжекта converter.js.
function copySelectionInPage(opts) {
  if (!window.MDConv) return;

  var dashes = opts.dashes !== false;
  var profile = opts.profile === 'docs' ? 'docs' : 'chat';
  var convOpts = { dashes: dashes, profile: profile };

  function wrapFragment(fragment, range) {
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
      if (wrapTag === 'A' && cur.getAttribute('href')) box.setAttribute('href', cur.getAttribute('href'));
      if (wrapTag === 'OL' && cur.getAttribute('start')) box.setAttribute('start', cur.getAttribute('start'));
      if (wrapTag === 'CODE' && cur.className) box.className = cur.className;
      box.appendChild(wrapped);

      var nextFrag = document.createDocumentFragment();
      nextFrag.appendChild(box);
      wrapped = nextFrag;
    }
    return wrapped;
  }

  function score(result) {
    if (!result || !result.blocks) return -1;
    var total = 0;
    result.blocks.forEach(function (b) {
      if (b.type === 'table') total += 10;
      else if (b.type === 'code') total += 5;
      else if (b.type === 'list') total += 4;
      else if (b.type === 'quote') total += 3;
      else if (b.type === 'heading') total += 2;
      else total += 1;
    });
    return total;
  }

  var selection = window.getSelection();
  var rawText = (selection ? String(selection.toString() || '') : '') || opts.selectionText || '';
  var domResult = null;

  if (selection && selection.rangeCount && !selection.isCollapsed) {
    try {
      var range = selection.getRangeAt(0);
      var frag = wrapFragment(range.cloneContents(), range);
      domResult = window.MDConv.convertDom(frag, convOpts);
    } catch (err) {
      domResult = null;
    }
  }

  var mdResult = null;
  if (rawText.trim()) {
    try {
      mdResult = window.MDConv.convertMarkdown(rawText, convOpts);
    } catch (err) {
      mdResult = null;
    }
  }

  var chosen = domResult;
  if (!chosen || !chosen.blocks || !chosen.blocks.length ||
      (mdResult && score(mdResult) > score(chosen))) {
    chosen = mdResult;
  }
  if (!chosen || (!chosen.html && !chosen.plain)) return;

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

  function showMiniToast() {
    var id = '__mdconv_ctx_toast';
    var host = document.getElementById(id);
    if (!host) {
      host = document.createElement('div');
      host.id = id;
      host.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;pointer-events:none;';
      var shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML =
        '<style>' +
        '.t{display:flex;gap:10px;align-items:center;padding:10px 14px;border-radius:12px;' +
        'background:rgba(17,20,24,.95);color:#fff;' +
        'font:500 13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;' +
        'box-shadow:0 10px 30px rgba(0,0,0,.3);opacity:0;transform:translateY(10px);' +
        'transition:opacity .18s ease,transform .18s ease;max-width:320px;}' +
        '.t.on{opacity:1;transform:none;}' +
        '.ic{width:18px;height:18px;border-radius:50%;background:#22c55e;color:#06240f;' +
        'display:grid;place-items:center;font-size:11px;font-weight:800;flex:0 0 auto;}' +
        '.sub{color:#9aa5b1;font-weight:400;font-size:11.5px;margin-top:2px;}' +
        '</style>' +
        '<div class="t"><span class="ic">✓</span><div><div>Скопировано с форматированием</div>' +
        '<div class="sub"></div></div></div>';
      document.documentElement.appendChild(host);
    }
    var box = host.shadowRoot.querySelector('.t');
    var sub = host.shadowRoot.querySelector('.sub');
    sub.textContent = profile === 'docs'
      ? 'документы · Gmail · Docs · Notion'
      : 'rich HTML · Telegram · Gmail · WhatsApp';
    box.classList.add('on');
    clearTimeout(host.__timer);
    host.__timer = setTimeout(function () {
      box.classList.remove('on');
    }, 2200);
  }

  if (navigator.clipboard && window.ClipboardItem) {
    navigator.clipboard.write([new ClipboardItem({
      'text/plain': new Blob([chosen.plain], { type: 'text/plain' }),
      'text/html': new Blob([chosen.html], { type: 'text/html' })
    })]).then(function () {
      showMiniToast();
    }).catch(function () {
      if (legacyCopy(chosen.plain, chosen.html)) showMiniToast();
    });
    return;
  }

  if (legacyCopy(chosen.plain, chosen.html)) showMiniToast();
}

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (info.menuItemId !== MENU_ID || !tab || !tab.id) return;

  chrome.storage.sync.get({ dashes: true, profile: 'chat' }, function (cfg) {
    var target = { tabId: tab.id };
    if (typeof info.frameId === 'number' && info.frameId >= 0) {
      target.frameIds = [info.frameId];
    }

    chrome.scripting.executeScript({
      target: target,
      files: ['src/converter.js']
    }).then(function () {
      return chrome.scripting.executeScript({
        target: target,
        func: copySelectionInPage,
        args: [{
          dashes: cfg.dashes !== false,
          profile: cfg.profile === 'docs' ? 'docs' : 'chat',
          selectionText: info.selectionText || ''
        }]
      });
    }).catch(function () {
      /* системные страницы chrome:// и защищённые вкладки не допускают инжект */
    });
  });
});
