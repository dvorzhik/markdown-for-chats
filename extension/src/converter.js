/*
 * Markdown → чат-форматы.
 *
 * Один промежуточный формат (IR) и два рендера:
 *   - HTML  — rich-вставка для Telegram Desktop, Gmail, Docs, Slack
 *   - plain — нативный markup для WhatsApp
 *
 * Формат HTML подобран экспериментально (round2-telegram.html, тест T5):
 * заголовки жирным, абзацы через <br><br>, списки текстовыми маркерами,
 * таблица и код в <pre>. Такой набор переживает вставку во все три приложения.
 */
(function (root) {
  'use strict';

  var NS = {};

  /* ============================== utils ============================== */

  function assign(target) {
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src) continue;
      for (var k in src) {
        if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = src[k];
      }
    }
    return target;
  }

  function repeat(str, n) {
    var out = '';
    for (var i = 0; i < n; i++) out += str;
    return out;
  }

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function escAttr(s) {
    return esc(s).replace(/"/g, '&quot;');
  }

  // Разрешаем только безопасные схемы: иначе ссылка становится текстом.
  function safeUrl(url) {
    if (!url) return '';
    var u = String(url).trim().replace(/^<|>$/g, '');
    if (/^(https?:\/\/|mailto:)/i.test(u)) return u;
    return '';
  }

  function normText(s) {
    return String(s).replace(/\u00a0/g, ' ').replace(/[ \t\r\n]+/g, ' ');
  }

  function isBlank(line) {
    return /^\s*$/.test(line);
  }

  /* ======================= замена длинных тире ======================= */

  // —, –, ―, ‒, ⸺, ⸻, минус − и полноширинный дефис.
  // Внутри кода не трогаем: там это часть данных, а не пунктуация.
  var DASH_CHARS = /[\u2012\u2013\u2014\u2015\u2E3A\u2E3B\u2212\uFF0D]/g;

  function replaceDashes(text) {
    return String(text).replace(DASH_CHARS, '-');
  }

  function dashesInRuns(runs) {
    var changed = false;
    var out = [];

    for (var i = 0; i < runs.length; i++) {
      var run = runs[i];

      if (run.code || run.t === undefined) {
        out.push(run);
        continue;
      }

      var text = replaceDashes(run.t);
      if (text === run.t) {
        out.push(run);
        continue;
      }

      changed = true;
      out.push(assign({}, run, { t: text }));
    }

    return changed ? out : runs;
  }

  function dashesInList(list) {
    return assign({}, list, {
      items: list.items.map(function (item) {
        var next = {
          runs: dashesInRuns(item.runs),
          children: item.children.map(dashesInList)
        };
        if (item.checked !== undefined) next.checked = item.checked;
        return next;
      })
    });
  }

  function dashesInBlocks(blocks) {
    return blocks.map(function (block) {
      if (block.type === 'heading' || block.type === 'para') {
        return assign({}, block, { runs: dashesInRuns(block.runs) });
      }
      if (block.type === 'list') return dashesInList(block);
      if (block.type === 'quote') {
        return assign({}, block, { blocks: dashesInBlocks(block.blocks) });
      }
      if (block.type === 'table') {
        return assign({}, block, {
          head: block.head.map(dashesInRuns),
          rows: block.rows.map(function (row) {
            return row.map(dashesInRuns);
          })
        });
      }
      return block; // code и hr остаются как есть
    });
  }

  function wantsDashes(opts) {
    return !opts || opts.dashes !== false;
  }

  /* ============================ inline parser ============================ */

  var ESCAPABLE = /[\\`*_{}\[\]()#+\-.!~>|]/;

  function makeRun(t, ctx, extra) {
    var r = { t: t };
    if (ctx) {
      if (ctx.b) r.b = 1;
      if (ctx.i) r.i = 1;
      if (ctx.s) r.s = 1;
      if (ctx.code) r.code = 1;
      if (ctx.href) r.href = ctx.href;
    }
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) r[k] = extra[k];
      }
    }
    return r;
  }

  // src[start] === '[' → {text, url, end} либо null
  function readLink(src, start) {
    var depth = 0;
    var i = start;
    var text = '';

    for (; i < src.length; i++) {
      var c = src[i];
      if (c === '\\' && i + 1 < src.length) {
        text += src[i + 1];
        i++;
        continue;
      }
      if (c === '[') {
        depth++;
        if (depth === 1) continue;
      }
      if (c === ']') {
        depth--;
        if (depth === 0) break;
      }
      if (c === '\n') return null;
      text += c;
    }
    if (i >= src.length) return null;

    var j = i + 1;
    if (src[j] !== '(') return null;

    var pd = 0;
    var url = '';
    j++;
    for (; j < src.length; j++) {
      var ch = src[j];
      if (ch === '\\' && j + 1 < src.length) {
        url += src[j + 1];
        j++;
        continue;
      }
      if (ch === '(') {
        pd++;
        url += ch;
        continue;
      }
      if (ch === ')') {
        if (pd === 0) break;
        pd--;
        url += ch;
        continue;
      }
      url += ch;
    }
    if (j >= src.length) return null;

    var m = /^\s*(\S+?)(?:\s+["'][^"']*["'])?\s*$/.exec(url);
    if (!m) return null;

    return { text: text, url: m[1], end: j + 1 };
  }

  // Позиция закрывающего маркера курсива или -1.
  function findItalicClose(src, open, marker) {
    if (marker === '_' && open > 0 && /[A-Za-z0-9А-Яа-яЁё]/.test(src[open - 1])) return -1;

    for (var i = open + 1; i < src.length; i++) {
      var c = src[i];
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === marker) {
        if (marker === '*' && src[i + 1] === '*') {
          i++;
          continue;
        }
        if (i === open + 1) return -1;
        if (/\s/.test(src[i - 1])) return -1;
        if (marker === '_' && /[A-Za-z0-9А-Яа-яЁё]/.test(src[i + 1] || '')) continue;
        return i;
      }
      if (c === '\n') return -1;
    }
    return -1;
  }

  // Автоссылки: не захватываем хвостовую пунктуацию и несбалансированные скобки.
  var URL_RE = /(https?:\/\/[^\s<>"'`]+)/;

  function splitTrailingPunct(url) {
    var end = url.length;
    while (end > 0) {
      var ch = url.charAt(end - 1);
      if (/[.,;:!?]/.test(ch)) {
        end--;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        var open = ch === ')' ? '(' : (ch === ']' ? '[' : '{');
        var slice = url.slice(0, end);
        var opens = (slice.split(open).length - 1);
        var closes = (slice.split(ch).length - 1);
        if (closes > opens) {
          end--;
          continue;
        }
      }
      break;
    }
    return {
      url: url.slice(0, end),
      tail: url.slice(end)
    };
  }

  function linkify(runs) {
    var out = [];
    for (var i = 0; i < runs.length; i++) {
      var r = runs[i];
      if (r.br || r.code || r.href || r.image || !r.t || r.t.indexOf('http') === -1) {
        out.push(r);
        continue;
      }
      var parts = r.t.split(new RegExp(URL_RE.source, 'g'));
      for (var p = 0; p < parts.length; p++) {
        var piece = parts[p];
        if (!piece) continue;
        if (p % 2 === 1) {
          var split = splitTrailingPunct(piece);
          if (split.url) {
            var nr = assign({}, r);
            nr.t = split.url;
            nr.href = split.url;
            out.push(nr);
          }
          if (split.tail) {
            var tr = assign({}, r);
            tr.t = split.tail;
            out.push(tr);
          }
        } else {
          var pr = assign({}, r);
          pr.t = piece;
          out.push(pr);
        }
      }
    }
    return out;
  }

  // Позиция закрывающего парного маркера (** / __ / ~~ / *** / ___) или -1.
  function findDelimClose(src, open, marker) {
    var len = marker.length;
    var isUnder = marker.charAt(0) === '_';
    if (isUnder && open > 0 && /[A-Za-z0-9А-Яа-яЁё]/.test(src[open - 1])) return -1;
    if (/\s/.test(src[open + len] || '')) return -1;

    for (var i = open + len; i <= src.length - len; i++) {
      var c = src[i];
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === '\n') return -1;
      if (src.slice(i, i + len) === marker) {
        if (i === open + len) return -1;
        if (/\s/.test(src[i - 1])) continue;
        if (isUnder && /[A-Za-z0-9А-Яа-яЁё]/.test(src[i + len] || '')) continue;
        return i;
      }
    }
    return -1;
  }

  function parseInline(src, ctx) {
    ctx = ctx || {};
    var out = [];
    var buf = '';
    var i = 0;

    function flush() {
      if (buf) {
        out.push(makeRun(buf, ctx));
        buf = '';
      }
    }

    while (i < src.length) {
      var ch = src[i];

      // \* — литеральный символ
      if (ch === '\\' && i + 1 < src.length && ESCAPABLE.test(src[i + 1])) {
        buf += src[i + 1];
        i += 2;
        continue;
      }

      // жёсткий перенос, приходит из markdown «два пробела + \n»
      if (ch === '\u0000') {
        flush();
        out.push({ br: 1 });
        i++;
        continue;
      }

      // `код`
      if (ch === '`') {
        var tickLen = 1;
        while (src[i + tickLen] === '`') tickLen++;
        var fence = repeat('`', tickLen);
        var tickEnd = src.indexOf(fence, i + tickLen);
        if (tickEnd !== -1) {
          flush();
          out.push(makeRun(src.slice(i + tickLen, tickEnd), ctx, { code: 1 }));
          i = tickEnd + tickLen;
          continue;
        }
      }

      // ![alt](url)
      if (ch === '!' && src[i + 1] === '[') {
        var img = readLink(src, i + 1);
        if (img) {
          flush();
          var imgUrl = safeUrl(img.url);
          out.push(makeRun(img.text || 'изображение', ctx,
            imgUrl ? { href: imgUrl, image: 1 } : { image: 1 }));
          i = img.end;
          continue;
        }
      }

      // [текст](url)
      if (ch === '[') {
        var lnk = readLink(src, i);
        if (lnk) {
          var href = safeUrl(lnk.url);
          if (href) {
            var innerLink = parseInline(lnk.text, assign({}, ctx, { href: href }));
            flush();
            out.push.apply(out, innerLink);
            i = lnk.end;
            continue;
          }
        }
      }

      // ***жирный курсив*** / ___жирный курсив___
      if (src.slice(i, i + 3) === '***' || src.slice(i, i + 3) === '___') {
        var biMarker = src.slice(i, i + 3);
        var biEnd = findDelimClose(src, i, biMarker);
        if (biEnd !== -1) {
          var innerBI = parseInline(src.slice(i + 3, biEnd), assign({}, ctx, { b: 1, i: 1 }));
          flush();
          out.push.apply(out, innerBI);
          i = biEnd + 3;
          continue;
        }
      }

      // **жирный** / __жирный__
      if (src.slice(i, i + 2) === '**' || src.slice(i, i + 2) === '__') {
        var bMarker = src.slice(i, i + 2);
        var bEnd = findDelimClose(src, i, bMarker);
        if (bEnd !== -1) {
          var innerB = parseInline(src.slice(i + 2, bEnd), assign({}, ctx, { b: 1 }));
          flush();
          out.push.apply(out, innerB);
          i = bEnd + 2;
          continue;
        }
      }

      // ~~зачёркнутый~~
      if (src.slice(i, i + 2) === '~~') {
        var sEnd = findDelimClose(src, i, '~~');
        if (sEnd !== -1) {
          var innerS = parseInline(src.slice(i + 2, sEnd), assign({}, ctx, { s: 1 }));
          flush();
          out.push.apply(out, innerS);
          i = sEnd + 2;
          continue;
        }
      }

      // *курсив* / _курсив_
      if ((ch === '*' || ch === '_') && !/\s/.test(src[i + 1] || '')) {
        var iEnd = findItalicClose(src, i, ch);
        if (iEnd !== -1) {
          var innerI = parseInline(src.slice(i + 1, iEnd), assign({}, ctx, { i: 1 }));
          flush();
          out.push.apply(out, innerI);
          i = iEnd + 1;
          continue;
        }
      }

      // <https://...>
      if (ch === '<') {
        var am = /^<((?:https?:\/\/|mailto:)[^>\s]+)>/.exec(src.slice(i));
        if (am) {
          flush();
          out.push(makeRun(am[1], ctx, { href: am[1] }));
          i += am[0].length;
          continue;
        }
      }

      buf += ch;
      i++;
    }

    flush();
    return linkify(out);
  }

  /* ========================= markdown block parser ========================= */

  function isListLine(line) {
    return /^\s*([-*+]|\d{1,9}[.)])\s+\S/.test(line);
  }

  function matchListItem(line) {
    var m = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line);
    if (!m) return null;
    var ordered = /\d/.test(m[2]);
    return {
      indent: m[1].replace(/\t/g, '    ').length,
      ordered: ordered,
      num: ordered ? parseInt(m[2], 10) : 1,
      content: m[3]
    };
  }

  function splitRow(line) {
    var s = line.trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);

    var cells = [];
    var cur = '';
    var escNext = false;

    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      if (escNext) {
        cur += c;
        escNext = false;
        continue;
      }
      if (c === '\\') {
        escNext = true;
        continue;
      }
      if (c === '|') {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += c;
    }
    cells.push(cur.trim());
    return cells;
  }

  function isTableStart(lines, i) {
    if (i + 1 >= lines.length) return false;
    if (lines[i].indexOf('|') === -1) return false;
    return /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(lines[i + 1]);
  }

  function parseTable(lines, start) {
    var head = splitRow(lines[start]).map(function (cell) {
      return parseInline(cell, {});
    });

    var align = splitRow(lines[start + 1]).map(function (cell) {
      var left = cell.charAt(0) === ':';
      var right = cell.charAt(cell.length - 1) === ':';
      if (left && right) return 'center';
      if (right) return 'right';
      if (left) return 'left';
      return '';
    });

    var rows = [];
    var i = start + 2;
    while (i < lines.length && !isBlank(lines[i]) && lines[i].indexOf('|') !== -1) {
      rows.push(splitRow(lines[i]).map(function (cell) {
        return parseInline(cell, {});
      }));
      i++;
    }

    return {
      table: { type: 'table', head: head, align: align, rows: rows },
      next: i
    };
  }

  function startsBlock(lines, i) {
    var line = lines[i];
    if (isBlank(line)) return true;
    if (/^\s*(```|~~~)/.test(line)) return true;
    if (/^\s*#{1,6}\s+/.test(line)) return true;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s*>/.test(line)) return true;
    if (isListLine(line)) return true;
    if (isTableStart(lines, i)) return true;
    return false;
  }

  function parseList(lines, start) {
    var first = matchListItem(lines[start]);
    var baseIndent = first.indent;
    var items = [];
    var i = start;

    while (i < lines.length) {
      if (isBlank(lines[i])) {
        var j = i + 1;
        while (j < lines.length && isBlank(lines[j])) j++;
        var after = j < lines.length ? matchListItem(lines[j]) : null;
        if (after && after.indent === baseIndent && after.ordered === first.ordered) {
          i = j;
          continue;
        }
        break;
      }

      var m = matchListItem(lines[i]);
      if (!m) break;
      if (m.indent < baseIndent) break;
      // смена типа списка (нумерованный ↔ маркированный) — это уже другой список
      if (m.indent === baseIndent && m.ordered !== first.ordered) break;

      if (m.indent > baseIndent) {
        var sub = parseList(lines, i);
        if (items.length) items[items.length - 1].children.push(sub.list);
        i = sub.next;
        continue;
      }

      var content = m.content;
      i++;

      // строки продолжения пункта
      while (i < lines.length && !isBlank(lines[i])) {
        var cont = matchListItem(lines[i]);
        if (cont) break;
        if (startsBlock(lines, i)) break;
        content += ' ' + lines[i].trim();
        i++;
      }

      var taskMatch = !first.ordered && /^\[([ xX])\]\s+(.*)$/.exec(content);
      var checked = null;
      if (taskMatch) {
        checked = taskMatch[1].toLowerCase() === 'x';
        content = taskMatch[2];
      }

      var itemObj = { runs: parseInline(content, {}), children: [] };
      if (checked !== null) itemObj.checked = checked;
      items.push(itemObj);
    }

    return {
      list: {
        type: 'list',
        ordered: first.ordered,
        start: first.num || 1,
        items: items
      },
      next: i
    };
  }

  function joinParagraph(lines) {
    var out = '';
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/\s+$/, '');
      var hardBreak = /\s{2,}$/.test(lines[i]);
      out += line;
      if (i < lines.length - 1) out += hardBreak ? '\u0000' : ' ';
    }
    return out;
  }

  function parseBlocks(lines) {
    var blocks = [];
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      if (isBlank(line)) {
        i++;
        continue;
      }

      // ```code```
      var fenceMatch = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(line);
      if (fenceMatch) {
        var fence = fenceMatch[1];
        var fenceChar = fence.charAt(0);
        var fenceCloseRe = new RegExp('^\\s*' + fenceChar + '{' + fence.length + ',}\\s*$');
        var lang = fenceMatch[2] || '';
        var buf = [];
        i++;
        while (i < lines.length && !fenceCloseRe.test(lines[i])) {
          buf.push(lines[i]);
          i++;
        }
        i++;
        blocks.push({ type: 'code', lang: lang, text: buf.join('\n') });
        continue;
      }

      // # заголовок
      var headingMatch = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (headingMatch) {
        blocks.push({
          type: 'heading',
          level: headingMatch[1].length,
          runs: parseInline(headingMatch[2], {})
        });
        i++;
        continue;
      }

      // ---
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        blocks.push({ type: 'hr' });
        i++;
        continue;
      }

      // > цитата
      if (/^\s*>/.test(line)) {
        var quoteLines = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        blocks.push({ type: 'quote', blocks: parseBlocks(quoteLines) });
        continue;
      }

      // таблица
      if (isTableStart(lines, i)) {
        var tableResult = parseTable(lines, i);
        blocks.push(tableResult.table);
        i = tableResult.next;
        continue;
      }

      // список
      if (isListLine(line)) {
        var listResult = parseList(lines, i);
        blocks.push(listResult.list);
        i = listResult.next;
        continue;
      }

      // абзац
      var paraLines = [];
      while (i < lines.length && !startsBlock(lines, i)) {
        paraLines.push(lines[i]);
        i++;
      }
      if (paraLines.length) {
        blocks.push({ type: 'para', runs: parseInline(joinParagraph(paraLines), {}) });
      } else {
        // страховка от зацикливания
        blocks.push({ type: 'para', runs: parseInline(line, {}) });
        i++;
      }
    }

    return blocks;
  }

  /* ============================== DOM parser ============================== */

  var SKIP_TAGS = {
    SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, INPUT: 1,
    TEXTAREA: 1, SELECT: 1, OPTION: 1, IFRAME: 1, OBJECT: 1, EMBED: 1,
    VIDEO: 1, AUDIO: 1, CANVAS: 1, SVG: 1, PATH: 1, ANNOTATION: 1
  };

  var BLOCK_TAGS = {
    P: 1, DIV: 1, SECTION: 1, ARTICLE: 1, HEADER: 1, FOOTER: 1, MAIN: 1,
    NAV: 1, ASIDE: 1, FIGURE: 1, FIGCAPTION: 1, ADDRESS: 1, DETAILS: 1,
    SUMMARY: 1, DL: 1, DT: 1, DD: 1, FORM: 1, FIELDSET: 1, CENTER: 1, BODY: 1
  };

  function isBlockTag(tag) {
    return !!(BLOCK_TAGS[tag] || tag === 'UL' || tag === 'OL' || tag === 'TABLE' ||
      tag === 'PRE' || tag === 'BLOCKQUOTE' || tag === 'HR' || /^H[1-6]$/.test(tag));
  }

  // Кастомные обёртки вроде <message-content> не должны «схлопывать» содержимое
  // в инлайн-текст: если внутри есть блочные элементы — это контейнер.
  function containsBlock(el, depth) {
    if (depth > 2) return false;
    var kids = el.children;
    if (!kids) return false;

    for (var i = 0; i < kids.length; i++) {
      if (isBlockTag(kids[i].tagName)) return true;
      if (containsBlock(kids[i], (depth || 0) + 1)) return true;
    }
    return false;
  }

  function isHiddenEl(el) {
    if (el.hidden) return true;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;

    var cls = el.className;
    if (typeof cls === 'string' && /(?:^|\s)(sr-only|visually-hidden|katex-mathml)(?:\s|$)/.test(cls)) {
      return true;
    }
    var style = (el.getAttribute && el.getAttribute('style')) || '';
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
    return false;
  }

  function trimRuns(runs) {
    var out = runs.slice();

    while (out.length && out[0].t !== undefined && !String(out[0].t).trim() && !out[0].br) out.shift();
    while (out.length && out[out.length - 1].t !== undefined &&
           !String(out[out.length - 1].t).trim() && !out[out.length - 1].br) out.pop();

    if (out.length && out[0].t !== undefined) out[0].t = String(out[0].t).replace(/^\s+/, '');
    if (out.length && out[out.length - 1].t !== undefined) {
      out[out.length - 1].t = String(out[out.length - 1].t).replace(/\s+$/, '');
    }

    for (var i = 1; i < out.length; i++) {
      var prev = out[i - 1];
      var cur = out[i];
      if (prev.t !== undefined && cur.t !== undefined &&
          /\s$/.test(prev.t) && /^\s/.test(cur.t)) {
        cur.t = String(cur.t).replace(/^\s+/, '');
      }
    }

    return out.filter(function (r) {
      return r.br || (r.t !== undefined && String(r.t).length > 0);
    });
  }

  // Стили, которые добавляет сам элемент (нужно и для детей, и для точки входа).
  function styleContext(el, ctx) {
    var tag = el.tagName;

    if (tag === 'B' || tag === 'STRONG') return assign({}, ctx, { b: 1 });
    if (tag === 'I' || tag === 'EM') return assign({}, ctx, { i: 1 });
    if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') return assign({}, ctx, { s: 1 });
    if (tag === 'CODE' || tag === 'KBD' || tag === 'SAMP' || tag === 'TT') {
      return assign({}, ctx, { code: 1 });
    }
    if (tag === 'A') {
      var href = safeUrl(el.getAttribute('href') || '');
      return href ? assign({}, ctx, { href: href }) : ctx;
    }
    return ctx;
  }

  function inlineRuns(el, ctx) {
    ctx = ctx || {};
    var out = [];
    var kids = el.childNodes;

    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];

      if (ch.nodeType === 3) {
        var txt = normText(ch.nodeValue);
        if (txt) out.push(makeRun(txt, ctx));
        continue;
      }
      if (ch.nodeType !== 1) continue;

      var tag = ch.tagName;
      if (SKIP_TAGS[tag] || isHiddenEl(ch)) continue;

      if (tag === 'BR') {
        out.push({ br: 1 });
        continue;
      }

      if (tag === 'IMG') {
        out.push(imageRun(ch, ctx));
        continue;
      }

      var next = styleContext(ch, ctx);
      if (BLOCK_TAGS[tag]) out.push(makeRun(' ', ctx));

      out.push.apply(out, inlineRuns(ch, next));
    }

    return out;
  }

  function imageRun(el, ctx) {
    var alt = el.getAttribute('alt') || 'изображение';
    var src = safeUrl(el.getAttribute('src') || '');
    return makeRun(alt, ctx, src ? { href: src, image: 1 } : { image: 1 });
  }

  function codeTextOf(node) {
    var out = '';
    var kids = node.childNodes;
    if (!kids) return String(node.textContent || '');

    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (ch.nodeType === 3) {
        out += ch.nodeValue;
      } else if (ch.nodeType === 1) {
        if (SKIP_TAGS[ch.tagName] || isHiddenEl(ch)) continue;
        if (ch.tagName === 'BR') {
          out += '\n';
        } else {
          out += codeTextOf(ch);
        }
      }
    }
    return out;
  }

  function preFromDom(el) {
    var code = el.querySelector ? el.querySelector('code') : null;
    var lang = '';
    if (code && code.className) {
      var m = /(?:language|lang)-([\w+#.-]+)/.exec(String(code.className));
      if (m) lang = m[1];
    }
    var src = code || el;
    var text = src.childNodes && src.childNodes.length ? codeTextOf(src) : String(src.textContent || '');
    return {
      type: 'code',
      lang: lang,
      text: text.replace(/\n$/, '')
    };
  }

  function listItemFromDom(li) {
    var runs = [];
    var sublists = [];
    var checked = null;
    var nodes = li.childNodes;

    for (var j = 0; j < nodes.length; j++) {
      var node = nodes[j];

      if (node.nodeType === 1 && (node.tagName === 'UL' || node.tagName === 'OL')) {
        sublists.push(listFromDom(node));
        continue;
      }

      if (node.nodeType === 1 && node.tagName === 'INPUT' &&
          String(node.getAttribute && node.getAttribute('type') || node.type || '').toLowerCase() === 'checkbox') {
        checked = !!(node.checked || (node.hasAttribute && node.hasAttribute('checked')));
        continue;
      }

      if (node.nodeType === 1) {
        if (SKIP_TAGS[node.tagName] || isHiddenEl(node)) continue;
        if (checked === null && node.querySelector) {
          var cb = node.querySelector('input[type="checkbox"]');
          if (cb) checked = !!(cb.checked || (cb.hasAttribute && cb.hasAttribute('checked')));
        }
        var nodeCtx = styleContext(node, {});
        if (BLOCK_TAGS[node.tagName]) {
          var blockRuns = inlineRuns(node, nodeCtx);
          if (runs.length && blockRuns.length) runs.push(makeRun(' ', {}));
          runs.push.apply(runs, blockRuns);
          continue;
        }
        runs.push.apply(runs, inlineRuns(node, nodeCtx));
        continue;
      }

      if (node.nodeType === 3) {
        var t = normText(node.nodeValue);
        if (t) runs.push(makeRun(t, {}));
      }
    }

    var itemObj = { runs: trimRuns(runs), children: sublists };
    if (checked !== null) itemObj.checked = checked;
    return itemObj;
  }

  function listFromDom(el) {
    var items = [];
    var children = el.children;

    for (var i = 0; i < children.length; i++) {
      var li = children[i];
      if (li.tagName !== 'LI') continue;
      items.push(listItemFromDom(li));
    }

    return {
      type: 'list',
      ordered: el.tagName === 'OL',
      start: parseInt(el.getAttribute('start') || '1', 10) || 1,
      items: items
    };
  }

  function tableFromDom(el) {
    var trs = Array.prototype.slice.call(el.querySelectorAll('tr'));
    if (!trs.length) return null;

    function cellsOf(tr) {
      var out = [];
      var cells = tr.children;
      for (var i = 0; i < cells.length; i++) {
        var c = cells[i];
        if (c.tagName !== 'TD' && c.tagName !== 'TH') continue;
        out.push(trimRuns(inlineRuns(c, {})));
      }
      return out;
    }

    var thead = el.querySelector('thead');
    var headRow;
    var bodyRows;

    if (thead) {
      headRow = thead.querySelector('tr');
      bodyRows = trs.filter(function (tr) { return !thead.contains(tr); });
    } else {
      headRow = trs[0];
      bodyRows = trs.slice(1);
    }

    if (!headRow) return null;

    return {
      type: 'table',
      head: cellsOf(headRow),
      align: [],
      rows: bodyRows.map(cellsOf)
    };
  }

  // Таблица, свёрстанная дивами с ARIA-ролями (частое дело в веб-чатах).
  function tableFromRoles(el) {
    var rowEls = el.querySelectorAll('[role="row"]');
    if (!rowEls.length) return null;

    function cellsOf(row) {
      var list = row.querySelectorAll(
        '[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]'
      );
      if (!list.length) list = row.children;

      var out = [];
      for (var i = 0; i < list.length; i++) {
        out.push(trimRuns(inlineRuns(list[i], {})));
      }
      return out;
    }

    var all = [];
    for (var i = 0; i < rowEls.length; i++) {
      all.push(cellsOf(rowEls[i]));
    }
    if (!all.length) return null;

    return {
      type: 'table',
      head: all[0],
      align: [],
      rows: all.slice(1)
    };
  }

  function parseContainer(node) {
    var out = [];
    var inline = [];

    function flush() {
      var runs = trimRuns(inline);
      inline = [];
      if (runs.length) out.push({ type: 'para', runs: runs });
    }

    function visit(el) {
      var tag = el.tagName;

      if (SKIP_TAGS[tag] || isHiddenEl(el)) return;

      if (tag === 'BR') {
        inline.push({ br: 1 });
        return;
      }
      if (tag === 'IMG') {
        inline.push(imageRun(el, {}));
        return;
      }
      if (tag === 'HR') {
        flush();
        out.push({ type: 'hr' });
        return;
      }
      if (tag === 'UL' || tag === 'OL') {
        flush();
        out.push(listFromDom(el));
        return;
      }
      // Частичное выделение внутри списка: осиротевшие <li> без <ul>/<ol>.
      if (tag === 'LI') {
        flush();
        var item = listItemFromDom(el);
        var prevBlock = out.length ? out[out.length - 1] : null;
        if (prevBlock && prevBlock.type === 'list' && !prevBlock.ordered && prevBlock._orphan) {
          prevBlock.items.push(item);
        } else {
          out.push({ type: 'list', ordered: false, start: 1, items: [item], _orphan: true });
        }
        return;
      }
      if (tag === 'TABLE' || tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        var table = tableFromDom(el);
        if (table) {
          flush();
          out.push(table);
        }
        return;
      }
      // Частичное выделение строк таблицы: осиротевшие <tr> без <table>.
      if (tag === 'TR') {
        flush();
        var rowCells = [];
        var trKids = el.children || [];
        for (var ci = 0; ci < trKids.length; ci++) {
          var cellEl = trKids[ci];
          if (cellEl.tagName === 'TD' || cellEl.tagName === 'TH') {
            rowCells.push(trimRuns(inlineRuns(cellEl, {})));
          }
        }
        if (rowCells.length) {
          var lastTbl = out.length ? out[out.length - 1] : null;
          if (lastTbl && lastTbl.type === 'table' && lastTbl._orphan) {
            lastTbl.rows.push(rowCells);
          } else {
            out.push({ type: 'table', head: rowCells, align: [], rows: [], _orphan: true });
          }
        }
        return;
      }
      if (tag === 'TD' || tag === 'TH') {
        flush();
        var cellRuns = trimRuns(inlineRuns(el, {}));
        if (cellRuns.length) out.push({ type: 'para', runs: cellRuns });
        return;
      }

      var role = el.getAttribute ? el.getAttribute('role') : '';
      if (role === 'table' || role === 'grid') {
        var roleTable = tableFromRoles(el);
        if (roleTable) {
          flush();
          out.push(roleTable);
          return;
        }
      }
      if (tag === 'PRE') {
        flush();
        out.push(preFromDom(el));
        return;
      }
      if (tag === 'BLOCKQUOTE') {
        flush();
        out.push({ type: 'quote', blocks: parseContainer(el) });
        return;
      }
      if (/^H[1-6]$/.test(tag)) {
        flush();
        out.push({ type: 'heading', level: parseInt(tag.charAt(1), 10), runs: trimRuns(inlineRuns(el, {})) });
        return;
      }
      if (BLOCK_TAGS[tag]) {
        flush();
        out.push.apply(out, parseContainer(el));
        return;
      }

      // Незнакомая обёртка, внутри которой есть блочное содержимое
      // (например, <message-content> у Gemini) — это контейнер, а не инлайн.
      if (containsBlock(el, 0)) {
        flush();
        out.push.apply(out, parseContainer(el));
        return;
      }

      inline.push.apply(inline, inlineRuns(el, styleContext(el, {})));
    }

    var kids = node.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];

      if (ch.nodeType === 3) {
        var t = normText(ch.nodeValue);
        if (t) inline.push(makeRun(t, {}));
        continue;
      }
      if (ch.nodeType !== 1) continue;

      visit(ch);
    }

    flush();
    return out;
  }

  /* ============================== renderers ============================== */

  // Склеиваем смежные runs с одинаковыми стилями — меньше мусорных тегов
  // и корректнее маркеры WhatsApp (например, <b>раз</b><b> два</b> → *раз два*).
  function sameStyle(a, b) {
    return !!a.b === !!b.b && !!a.i === !!b.i && !!a.s === !!b.s &&
      !!a.code === !!b.code && !!a.image === !!b.image && (a.href || '') === (b.href || '');
  }

  function mergeRuns(runs) {
    var out = [];
    for (var i = 0; i < runs.length; i++) {
      var r = runs[i];
      if (!r) continue;
      if (r.br) {
        out.push(r);
        continue;
      }
      var prev = out.length ? out[out.length - 1] : null;
      if (prev && !prev.br && prev.t !== undefined && r.t !== undefined && sameStyle(prev, r)) {
        out[out.length - 1] = assign({}, prev, { t: prev.t + r.t });
      } else {
        out.push(r);
      }
    }
    return out;
  }

  function runsToHtml(runs) {
    var merged = mergeRuns(runs);
    var out = '';

    for (var i = 0; i < merged.length; i++) {
      var r = merged[i];
      if (r.br) {
        out += '<br>';
        continue;
      }

      var t = esc(r.t);
      if (r.code) t = '<code>' + t + '</code>';
      if (r.s) t = '<s>' + t + '</s>';
      if (r.i) t = '<i>' + t + '</i>';
      if (r.b) t = '<b>' + t + '</b>';
      if (r.href) t = '<a href="' + escAttr(r.href) + '">' + t + '</a>';
      out += t;
    }

    return out;
  }

  // В WhatsApp маркеры (*жирный*, _курсив_, ~зачёркнутый~) не срабатывают,
  // если на краях внутри них стоят пробелы. Выносим крайние пробелы наружу.
  function wrapWhatsApp(text, r) {
    if (!r.s && !r.i && !r.b) return text;
    var lead = '';
    var trail = '';
    var mLead = /^(\s+)/.exec(text);
    if (mLead) {
      lead = mLead[1];
      text = text.slice(lead.length);
    }
    var mTrail = /(\s+)$/.exec(text);
    if (mTrail) {
      trail = mTrail[1];
      text = text.slice(0, text.length - trail.length);
    }
    if (!text) return lead + trail;
    if (r.s) text = '~' + text + '~';
    if (r.i) text = '_' + text + '_';
    if (r.b) text = '*' + text + '*';
    return lead + text + trail;
  }

  function runsToPlain(runs) {
    var merged = mergeRuns(runs);
    var out = '';

    for (var i = 0; i < merged.length; i++) {
      var r = merged[i];

      if (r.br) {
        out += '\n';
        continue;
      }

      var t = r.t;

      if (r.code) {
        out += '`' + t + '`';
        continue;
      }

      if (r.href) {
        if (!r.image && t.replace(/\s+/g, '') !== r.href.replace(/\s+/g, '')) {
          out += t + ' (' + r.href + ')';
        } else {
          out += r.href;
        }
        continue;
      }

      if (r.image) {
        out += t;
        continue;
      }

      out += wrapWhatsApp(t, r);
    }

    return out;
  }

  // Для ячеек таблицы: только текст, без маркеров разметки.
  function runsToText(runs) {
    return runs.map(function (r) {
      return r.br ? ' ' : (r.t === undefined ? '' : r.t);
    }).join('');
  }

  function alignColumn(values, explicit) {
    if (explicit) return explicit;

    var numeric = true;
    var seen = false;

    for (var i = 0; i < values.length; i++) {
      var v = String(values[i] || '').trim();
      if (!v) continue;
      seen = true;
      if (!/^[+\-−]?[\d\s.,%()₽$€]*$/.test(v)) {
        numeric = false;
        break;
      }
    }

    return seen && numeric ? 'right' : '';
  }

  var graphemeSegmenter = (typeof Intl !== 'undefined' && Intl.Segmenter)
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

  function isWideGrapheme(g) {
    var cp = g.codePointAt(0);
    if (!cp) return false;
    // Эмодзи, пиктограммы, CJK и полноширинные символы занимают ~2 ячейки в моноширинном шрифте.
    if (cp >= 0x1F300) return true;
    if ((cp >= 0x2600 && cp <= 0x27BF) && (g.indexOf('\uFE0F') !== -1 || cp === 0x2705 || cp === 0x274C || cp === 0x26A0 || cp === 0x2B50)) {
      return true;
    }
    if ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF) ||
        (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF) ||
        (cp >= 0xFF00 && cp <= 0xFF60) || (cp >= 0xFFE0 && cp <= 0xFFE6)) {
      return true;
    }
    return false;
  }

  function displayWidth(str) {
    var s = String(str);
    if (!graphemeSegmenter) return s.length;
    var w = 0;
    var it = graphemeSegmenter.segment(s);
    for (var seg of it) {
      w += isWideGrapheme(seg.segment) ? 2 : 1;
    }
    return w;
  }

  function padCell(value, width, align) {
    var s = String(value);
    var diff = Math.max(0, width - displayWidth(s));
    if (align === 'right') return repeat(' ', diff) + s;
    if (align === 'center') {
      var left = Math.floor(diff / 2);
      return repeat(' ', left) + s + repeat(' ', diff - left);
    }
    return s + repeat(' ', diff);
  }

  // Таблица → сетка с выровненными колонками (для <pre>).
  function tableToGrid(table) {
    var head = table.head.map(runsToText);
    var rows = table.rows.map(function (row) {
      return row.map(runsToText);
    });

    var cols = head.length;
    rows.forEach(function (row) {
      if (row.length > cols) cols = row.length;
    });
    if (!cols) return '';

    var widths = [];
    var aligns = [];

    for (var c = 0; c < cols; c++) {
      var column = rows.map(function (row) { return row[c] || ''; });
      aligns[c] = alignColumn(column, table.align && table.align[c]);

      var width = displayWidth(head[c] || '');
      for (var r = 0; r < column.length; r++) {
        width = Math.max(width, displayWidth(column[r]));
      }
      widths[c] = width;
    }

    function line(cells) {
      var parts = [];
      for (var c = 0; c < cols; c++) {
        parts.push(padCell(cells[c] === undefined ? '' : cells[c], widths[c], aligns[c]));
      }
      return parts.join('  ').replace(/\s+$/, '');
    }

    var lines = [line(head)];
    for (var i = 0; i < rows.length; i++) lines.push(line(rows[i]));
    return lines.join('\n');
  }

  // Помещается ли таблица в моноширинный блок без мучительных переносов.
  function tableFitsPre(table) {
    var grid = tableToGrid(table);
    var widest = grid.split('\n').reduce(function (max, l) {
      return Math.max(max, displayWidth(l));
    }, 0);
    return widest <= 60;
  }

  function stripBold(runs) {
    return runs.map(function (r) {
      if (!r.b) return r;
      var copy = assign({}, r);
      delete copy.b;
      return copy;
    });
  }

  // Широкая таблица → карточки: первая колонка заголовком, остальные полями.
  function tableToRichHtml(table) {
    var head = table.head;

    return table.rows.map(function (row) {
      var lines = ['<b>' + runsToHtml(stripBold(row[0] || [])) + '</b>'];

      for (var c = 1; c < row.length; c++) {
        var key = head[c] ? esc(runsToText(head[c])) + ': ' : '';
        lines.push(key + runsToHtml(row[c] || []));
      }

      return lines.join('<br>');
    }).join('<br><br>');
  }

  function tableToRichPlain(table) {
    var head = table.head;

    return table.rows.map(function (row) {
      var lines = ['*' + runsToPlain(stripBold(row[0] || [])) + '*'];

      for (var c = 1; c < row.length; c++) {
        var key = head[c] ? runsToText(head[c]) + ': ' : '';
        lines.push(key + runsToPlain(row[c] || []));
      }

      return lines.join('\n');
    }).join('\n\n');
  }

  function listMarker(list, item, index, depth) {
    if (item.checked === true) return '☑ ';
    if (item.checked === false) return '☐ ';
    return list.ordered
      ? ((list.start || 1) + index) + (depth > 0 ? ')' : '.') + ' '
      : '• ';
  }

  function listHtml(list, depth) {
    var lines = [];

    for (var i = 0; i < list.items.length; i++) {
      var item = list.items[i];
      var marker = listMarker(list, item, i, depth);

      lines.push(repeat('&nbsp;&nbsp;&nbsp;&nbsp;', depth) + marker + runsToHtml(item.runs));

      for (var j = 0; j < item.children.length; j++) {
        lines.push(listHtml(item.children[j], depth + 1));
      }
    }

    return lines.join('<br>');
  }

  function listPlain(list, depth) {
    var lines = [];

    for (var i = 0; i < list.items.length; i++) {
      var item = list.items[i];
      var marker = listMarker(list, item, i, depth);

      lines.push((depth ? repeat('   ', depth) : '') + marker + runsToPlain(item.runs));

      for (var j = 0; j < item.children.length; j++) {
        lines.push(listPlain(item.children[j], depth + 1));
      }
    }

    return lines.join('\n');
  }

  function blockToHtml(block) {
    switch (block.type) {
      case 'heading':
        return '<b>' + runsToHtml(stripBold(block.runs)) + '</b>';
      case 'para':
        return runsToHtml(block.runs);
      case 'hr':
        return '──────────';
      case 'code':
        return '<pre>' + esc(block.text) + '</pre>';
      case 'quote':
        return '<blockquote>' + block.blocks.map(blockToHtml).join('<br>') + '</blockquote>';
      case 'list':
        return listHtml(block, 0);
      case 'table':
        return tableFitsPre(block)
          ? '<pre>' + esc(tableToGrid(block)) + '</pre>'
          : tableToRichHtml(block);
      default:
        return '';
    }
  }

  function blockToPlain(block) {
    switch (block.type) {
      case 'heading':
        return '*' + runsToPlain(stripBold(block.runs)) + '*';
      case 'para':
        return runsToPlain(block.runs);
      case 'hr':
        return '──────────';
      case 'code':
        return '```\n' + block.text + '\n```';
      case 'quote':
        return block.blocks.map(blockToPlain).join('\n')
          .split('\n')
          .map(function (line) { return '> ' + line; })
          .join('\n');
      case 'list':
        return listPlain(block, 0);
      case 'table':
        return tableFitsPre(block)
          ? '```\n' + tableToGrid(block) + '\n```'
          : tableToRichPlain(block);
      default:
        return '';
    }
  }

  /* ================= профиль «Документы / Почта» (семантический HTML) ================= */

  function listDocsHtml(list) {
    var tag = list.ordered ? 'ol' : 'ul';
    var startAttr = (list.ordered && list.start && list.start !== 1)
      ? ' start="' + list.start + '"'
      : '';
    var itemsHtml = list.items.map(function (item) {
      var prefix = item.checked === true ? '☑ ' : (item.checked === false ? '☐ ' : '');
      var inner = prefix + runsToHtml(item.runs);
      if (item.children && item.children.length) {
        inner += item.children.map(listDocsHtml).join('');
      }
      return '<li>' + inner + '</li>';
    }).join('');
    return '<' + tag + startAttr + '>' + itemsHtml + '</' + tag + '>';
  }

  function tableDocsHtml(table) {
    var cols = table.head.length;
    table.rows.forEach(function (row) {
      if (row.length > cols) cols = row.length;
    });
    if (!cols) return '';

    var aligns = [];
    for (var c = 0; c < cols; c++) {
      var colVals = table.rows.map(function (r) { return runsToText(r[c] || []); });
      aligns[c] = alignColumn(colVals, table.align && table.align[c]);
    }

    function cellStyle(align, isHead) {
      var base = 'border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;';
      if (isHead) base += 'background:#f6f8fa;font-weight:600;';
      base += 'text-align:' + (align || 'left') + ';';
      return base;
    }

    var headCells = '';
    for (var h = 0; h < cols; h++) {
      headCells += '<th style="' + cellStyle(aligns[h], true) + '">' +
        runsToHtml(stripBold(table.head[h] || [])) + '</th>';
    }

    var bodyRows = table.rows.map(function (row) {
      var tds = '';
      for (var k = 0; k < cols; k++) {
        tds += '<td style="' + cellStyle(aligns[k], false) + '">' +
          runsToHtml(row[k] || []) + '</td>';
      }
      return '<tr>' + tds + '</tr>';
    }).join('');

    return '<table style="border-collapse:collapse;margin:8px 0;">' +
      '<thead><tr>' + headCells + '</tr></thead>' +
      '<tbody>' + bodyRows + '</tbody></table>';
  }

  function blockToDocsHtml(block) {
    switch (block.type) {
      case 'heading': {
        var lvl = Math.min(Math.max(block.level || 2, 1), 6);
        return '<h' + lvl + '>' + runsToHtml(stripBold(block.runs)) + '</h' + lvl + '>';
      }
      case 'para':
        return '<p>' + runsToHtml(block.runs) + '</p>';
      case 'hr':
        return '<hr>';
      case 'code':
        return '<pre style="background:#f5f6f8;padding:10px 12px;border-radius:6px;' +
          'font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;' +
          'white-space:pre-wrap;"><code>' + esc(block.text) + '</code></pre>';
      case 'quote':
        return '<blockquote style="margin:8px 0;padding:4px 0 4px 12px;' +
          'border-left:3px solid #cfd5dd;color:#4a535e;">' +
          block.blocks.map(blockToDocsHtml).join('') + '</blockquote>';
      case 'list':
        return listDocsHtml(block);
      case 'table':
        return tableDocsHtml(block);
      default:
        return '';
    }
  }

  function blocksToHtmlDocument(blocks, opts) {
    var isDocs = opts && opts.profile === 'docs';
    var body = isDocs
      ? blocks.map(blockToDocsHtml).filter(function (chunk) { return chunk !== ''; }).join('')
      : blocks.map(blockToHtml).filter(function (chunk) { return chunk !== ''; }).join('<br><br>');

    return '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' +
      body + '</body></html>';
  }

  function blocksToWhatsApp(blocks) {
    return blocks
      .map(blockToPlain)
      .filter(function (chunk) { return chunk !== ''; })
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* ============================== API ============================== */

  function isWorthConverting(blocks) {
    if (!blocks || !blocks.length) return false;

    var blockFormat = false;
    var inlineFormat = false;
    var textLength = 0;

    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];

      if (block.type !== 'para') blockFormat = true;

      var runs = block.runs || [];
      for (var j = 0; j < runs.length; j++) {
        var r = runs[j];
        if (r.b || r.i || r.s || r.code || r.href) inlineFormat = true;
        if (r.t) textLength += r.t.length;
      }
    }

    if (blockFormat) return true;
    return inlineFormat && textLength > 40;
  }

  NS.markdownToBlocks = parseBlocks;
  NS.domToBlocks = parseContainer;
  NS.blocksToHtmlDocument = blocksToHtmlDocument;
  NS.blocksToWhatsApp = blocksToWhatsApp;
  NS.isWorthConverting = isWorthConverting;

  NS.convertMarkdown = function (markdown, opts) {
    var blocks = parseBlocks(String(markdown).replace(/\r\n?/g, '\n').split('\n'));
    if (wantsDashes(opts)) blocks = dashesInBlocks(blocks);

    return {
      blocks: blocks,
      html: blocksToHtmlDocument(blocks, opts),
      plain: blocksToWhatsApp(blocks)
    };
  };

  NS.convertDom = function (node, opts) {
    var blocks = parseContainer(node);
    if (wantsDashes(opts)) blocks = dashesInBlocks(blocks);

    return {
      blocks: blocks,
      html: blocksToHtmlDocument(blocks, opts),
      plain: blocksToWhatsApp(blocks)
    };
  };

  root.MDConv = NS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
