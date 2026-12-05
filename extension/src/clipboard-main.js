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

  // Настройку «тире → дефис» сюда приносит content.js через атрибут на <html>:
  // у MAIN-world скрипта нет доступа к chrome.storage.
  function dashOption() {
    var el = document.documentElement;
    var flag = el && el.dataset ? el.dataset.mdconvDashes : '';
    return { dashes: flag !== '0' };
  }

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
      result = MDConv.convertDom(doc.body, dashOption());
    } catch (err) {
      return null;
    }

    return isDocumentLike(result.blocks) ? result : null;
  }

  function convertMarkdownString(text) {
    if (!text || text.length < 40) return null;

    var result;
    try {
      result = MDConv.convertMarkdown(text, dashOption());
    } catch (err) {
      return null;
    }

    return isDocumentLike(result.blocks) ? result : null;
  }

  // ---------- write(items) — кнопки, которые кладут HTML ----------

  clip.write = function (items) {
    try {
      if (items && items.length === 1 && items[0] && items[0].getType) {
        var types = items[0].types || [];

        // Картинки и прочие форматы не трогаем.
        var onlyText = types.every(function (t) {
          return t === 'text/html' || t === 'text/plain';
        });

        if (onlyText && types.indexOf('text/html') !== -1) {
          return Promise.resolve(items[0].getType('text/html')).then(function (blob) {
            return blob.text();
          }).then(function (html) {
            var result = convertHtmlString(html);
            if (!result) return origWrite.call(clip, items);
            return origWrite.call(clip, [buildItem(result)]);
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
    try {
      if (typeof text === 'string') {
        var result = convertMarkdownString(text);
        if (result) return origWrite.call(clip, [buildItem(result)]);
      }
    } catch (err) {
      /* падаем в оригинальный вызов */
    }

    return origWriteText.call(clip, text);
  };
})();
