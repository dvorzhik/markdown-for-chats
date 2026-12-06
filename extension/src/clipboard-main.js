/*
 * Перехват кнопок «Скопировать» (MAIN world).
 *
 * Кнопка копирования не вызывает событие `copy` — она пишет в буфер напрямую
 * через navigator.clipboard.writeText / write. Ставим свою обёртку над этими
 * методами и, если в буфер кладут документ, подменяем содержимое на наши
 * два формата.
 *
 * Скрипт работает в контексте страницы (world: MAIN), поэтому converter.js
 * подключается рядом — MDConv должен быть доступен в этом же мире.
 *
 * Осторожность важнее охвата: при любом сомнении вызывается оригинальный
 * метод, чтобы не сломать копирование на сайте.
 */
(function () {
  'use strict';

  var clip = navigator.clipboard;
  if (!clip || !window.MDConv) return;

  var MDConv = window.MDConv;

  // Убираем глобал из MAIN world, чтобы не светить расширение на странице.
  try {
    delete window.MDConv;
  } catch (err) { /* ignore */ }

  var origWriteText = clip.writeText;
  var origWrite = clip.write;

  if (typeof origWriteText !== 'function' || typeof origWrite !== 'function') return;

  // Один блок кода — это копирование фрагмента кода, а не документа.
  // Такое не трогаем: иначе «копировать код» начнёт отдавать размеченный документ.
  function isDocumentLike(blocks) {
    if (!blocks || !blocks.length) return false;
    if (blocks.length === 1 && blocks[0].type === 'code') return false;
    return MDConv.isWorthConverting(blocks);
  }

  // Настройки сюда приносит content.js через атрибуты на <html>:
  // у MAIN-world скрипта нет доступа к chrome.storage.
  function isEnabled() {
    var el = document.documentElement;
    var flag = el && el.dataset ? el.dataset.mdconvEnabled : '';
    return flag !== '0';
  }

  var lastOriginal = null;

  function convOptions() {
    var el = document.documentElement;
    var ds = el && el.dataset ? el.dataset : {};
    return {
      dashes: ds.mdconvDashes !== '0',
      profile: ds.mdconvProfile === 'docs' ? 'docs' : 'chat'
    };
  }

  function notifyCopied(source, blocks) {
    try {
      var types = [];
      for (var i = 0; i < blocks.length; i++) {
        if (types.indexOf(blocks[i].type) === -1) types.push(blocks[i].type);
      }
      window.dispatchEvent(new CustomEvent('mdconv:copied', {
        detail: { source: source, count: blocks.length, types: types, hasRaw: !!lastOriginal }
      }));
    } catch (err) { /* ignore */ }
  }

  window.addEventListener('mdconv:restore-raw', function () {
    if (!lastOriginal) return;
    var saved = lastOriginal;
    lastOriginal = null;

    var job;
    try {
      if (saved.kind === 'text') {
        job = Promise.resolve(origWriteText.call(clip, saved.text));
      } else if (saved.kind === 'raw') {
        var payload = {};
        if (saved.plain) payload['text/plain'] = new Blob([saved.plain], { type: 'text/plain' });
        if (saved.html) payload['text/html'] = new Blob([saved.html], { type: 'text/html' });
        job = Object.keys(payload).length
          ? Promise.resolve(origWrite.call(clip, [new ClipboardItem(payload)]))
          : Promise.resolve();
      } else {
        job = Promise.resolve();
      }
    } catch (err) {
      return;
    }

    job.then(function () {
      try {
        window.dispatchEvent(new CustomEvent('mdconv:restored'));
      } catch (err) { /* ignore */ }
    }).catch(function () { /* ignore */ });
  });

  function buildItem(result) {
    return new ClipboardItem({
      'text/plain': new Blob([result.plain], { type: 'text/plain' }),
      'text/html': new Blob([result.html], { type: 'text/html' })
    });
  }

  function convertHtmlString(html) {
    if (!html || html.length < 20) return null;

    var doc;
    try {
      doc = new DOMParser().parseFromString(html, 'text/html');
    } catch (err) {
      return null;
    }
    if (!doc || !doc.body) return null;

    var result;
    try {
      result = MDConv.convertDom(doc.body, convOptions());
    } catch (err) {
      return null;
    }

    return isDocumentLike(result.blocks) ? result : null;
  }

  function convertMarkdownString(text) {
    if (!text || text.length < 40) return null;

    var result;
    try {
      result = MDConv.convertMarkdown(text, convOptions());
    } catch (err) {
      return null;
    }

    return isDocumentLike(result.blocks) ? result : null;
  }

  // ---------- write(items) — кнопки, которые кладут HTML ----------

  clip.write = function (items) {
    if (!isEnabled()) return origWrite.call(clip, items);

    try {
      if (items && items.length === 1 && items[0] && items[0].getType) {
        var types = items[0].types || [];

        // Картинки и прочие форматы не трогаем.
        var onlyText = types.every(function (t) {
          return t === 'text/html' || t === 'text/plain';
        });

        if (onlyText && types.indexOf('text/html') !== -1) {
          var readHtml = Promise.resolve(items[0].getType('text/html')).then(function (b) {
            return b.text();
          });
          var readPlain = types.indexOf('text/plain') !== -1
            ? Promise.resolve(items[0].getType('text/plain')).then(function (b) {
                return b.text();
              }).catch(function () { return ''; })
            : Promise.resolve('');

          return Promise.all([readHtml, readPlain]).then(function (parts) {
            var html = parts[0];
            var plain = parts[1];
            var result = convertHtmlString(html);
            if (!result) return origWrite.call(clip, items);
            lastOriginal = { kind: 'raw', html: html, plain: plain };
            return Promise.resolve(origWrite.call(clip, [buildItem(result)])).then(function (res) {
              notifyCopied('button-html', result.blocks);
              return res;
            });
          }).catch(function () {
            return origWrite.call(clip, items);
          });
        }
      }
    } catch (err) {
      /* падаем в оригинальный вызов */
    }

    return origWrite.call(clip, items);
  };

  // ---------- writeText(text) — кнопки, которые кладут markdown ----------

  clip.writeText = function (text) {
    if (!isEnabled()) return origWriteText.call(clip, text);

    try {
      if (typeof text === 'string') {
        var result = convertMarkdownString(text);
        if (result) {
          lastOriginal = { kind: 'text', text: text };
          return Promise.resolve(origWrite.call(clip, [buildItem(result)])).then(function (res) {
            notifyCopied('button-markdown', result.blocks);
            return res;
          });
        }
      }
    } catch (err) {
      /* падаем в оригинальный вызов */
    }

    return origWriteText.call(clip, text);
  };
})();
