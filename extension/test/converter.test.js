/*
 * Юнит-тесты конвертера: node --test test/
 */
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

require(path.join(__dirname, '..', 'src', 'converter.js'));

const C = globalThis.MDConv;

function conv(md) {
  return C.convertMarkdown(md);
}

test('заголовки → жирная строка', () => {
  const { html, plain } = conv('# Первый\n\n## Второй\n\n### Третий');
  assert.equal((html.match(/<b>/g) || []).length, 3);
  assert.ok(html.includes('<b>Первый</b>'));
  assert.ok(!html.includes('<h1'));
  assert.equal(plain, '*Первый*\n\n*Второй*\n\n*Третий*');
});

test('инлайн-форматирование', () => {
  const { html, plain } = conv('Текст **жирный**, *курсив*, ~~зачёркнуто~~, `код` и [ссылка](https://example.com).');
  assert.ok(html.includes('<b>жирный</b>'));
  assert.ok(html.includes('<i>курсив</i>'));
  assert.ok(html.includes('<s>зачёркнуто</s>'));
  assert.ok(html.includes('<code>код</code>'));
  assert.ok(html.includes('<a href="https://example.com">ссылка</a>'));

  assert.ok(plain.includes('*жирный*'));
  assert.ok(plain.includes('_курсив_'));
  assert.ok(plain.includes('~зачёркнуто~'));
  assert.ok(plain.includes('`код`'));
  assert.ok(plain.includes('https://example.com'));
  // в plain не должно быть markdown-жирного
  assert.equal(plain.includes('**'), false);
});

test('нумерованный и маркированный списки не склеиваются', () => {
  const { html, plain } = conv('1. Раз\n2. Два\n\n- Буллет\n- Ещё');
  assert.ok(html.includes('1. Раз'));
  assert.ok(html.includes('2. Два'));
  assert.ok(html.includes('• Буллет'));
  assert.ok(!html.includes('3. Буллет'), 'маркированный пункт не должен получить номер');
  assert.equal(plain.includes('3. Буллет'), false);
});

test('вложенный список с отступом', () => {
  const { html } = conv('- Верх\n  - Вложенный\n    - Глубокий');
  assert.ok(html.includes('• Верх'));
  assert.ok(html.includes('&nbsp;&nbsp;&nbsp;&nbsp;• Вложенный'));
  assert.ok(html.includes('&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;• Глубокий'));
});

test('таблица выравнивается по колонкам', () => {
  const { html, plain } = conv(
    '| Метрика | План | Факт |\n|---|---:|---:|\n| Выручка | 1 200 000 | 1 350 000 |\n| NPS | 45 | 51 |'
  );
  assert.ok(html.includes('<pre>'));
  assert.ok(html.includes('Метрика'));
  // все строки одинаковой длины — значит колонки выровнены
  const block = html.split('<pre>')[1].split('</pre>')[0];
  const lines = block.split('\n');
  assert.equal(new Set(lines.map((l) => l.length)).size, 1);

  // в plain таблица уходит в моноширинный блок
  assert.ok(plain.includes('```\nМетрика'));
});

test('широкая таблица становится карточками, а не моноширинной кашей', () => {
  const wide = '| Метрика | Очень длинное название колонки | Ещё одно |\n|---|---|---|\n' +
    '| Выручка | 1234567890123456789012345 | 9876543210987654321098765 |';
  const { html, plain } = conv(wide);

  assert.equal(html.includes('<pre>'), false, 'широкая таблица не должна уходить в pre');
  assert.ok(html.includes('<b>Выручка</b>'));
  assert.ok(html.includes('Очень длинное название колонки: 1234567890123456789012345'));
  assert.ok(plain.includes('*Выручка*'));
});

test('таблица с прозой читается как карточки', () => {
  const fs = require('node:fs');
  const md = fs.readFileSync(path.join(__dirname, 'fixtures', 'prose-table.md'), 'utf8');
  const { html } = conv(md);

  assert.equal(html.includes('<pre>'), false);
  assert.ok(html.includes('<b>Архитектура, ТЗ и старт нового проекта</b>'));
  assert.ok(html.includes('Куда отдавать: <b>Antigravity</b>'));
  assert.ok(html.includes('Почему это эффективнее:'));
  assert.ok(html.includes('<code>implementation_plan.md</code>'));
});

test('код экранируется и попадает в pre', () => {
  const { html, plain } = conv('```js\nif (a < b && c > d) {}\n```');
  assert.ok(html.includes('<pre>'));
  assert.ok(html.includes('&lt;'));
  assert.ok(html.includes('&amp;&amp;'));
  assert.ok(!html.includes('<script'));
  assert.ok(plain.includes('```\nif (a < b && c > d) {}\n```'));
  // язык из fence в plain не тащим
  assert.ok(!plain.includes('```js'));
});

test('html в тексте экранируется', () => {
  const { html } = conv('Смотри <script>alert(1)</script> и 5 < 6');
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('опасные ссылки не становятся ссылками', () => {
  const { html } = conv('[клик](javascript:alert(1))');
  assert.ok(!/<a\s/i.test(html), 'не должно быть тега ссылки');
  assert.ok(html.includes('клик'), 'текст ссылки сохраняется');
});

test('цитата', () => {
  const { html, plain } = conv('> Важно\n> очень');
  // по правилам markdown две строки одной цитаты — один абзац
  assert.ok(html.includes('<blockquote>Важно очень</blockquote>'));
  assert.ok(plain.startsWith('> '));
});

test('жёсткий перенос двумя пробелами', () => {
  const { html } = conv('Строка один  \nСтрока два');
  assert.ok(html.includes('Строка один<br>Строка два'));
});

test('документ обёрнут целиком', () => {
  const { html } = conv('привет');
  assert.ok(html.startsWith('<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>'));
  assert.ok(html.endsWith('</body></html>'));
});

test('пустой ввод не падает', () => {
  const { html, plain } = conv('');
  assert.equal(plain, '');
  assert.ok(html.includes('<body></body>'));
});

test('абзацы разделяются br-br', () => {
  const { html } = conv('Первый абзац.\n\nВторой абзац.');
  assert.ok(html.includes('Первый абзац.<br><br>Второй абзац.'));
});

test('isWorthConverting: обычный текст не трогаем', () => {
  const plainBlocks = C.markdownToBlocks(['Просто текст без разметки'])[0];
  assert.equal(C.isWorthConverting([plainBlocks]), false);

  const formatted = C.markdownToBlocks(['**жирный** текст в абзаце, достаточно длинный для конвертации'])[0];
  assert.equal(C.isWorthConverting([formatted]), true);

  const list = C.markdownToBlocks(['- пункт'])[0];
  assert.equal(C.isWorthConverting([list]), true);
});

test('длинные тире заменяются на дефис', () => {
  const { html, plain } = conv('Москва — Питер, 10–20, −5 градусов');
  assert.equal(plain.includes('—'), false);
  assert.ok(plain.includes('Москва - Питер'));
  assert.ok(plain.includes('10-20'));
  assert.ok(plain.includes('-5 градусов'));
  assert.equal(html.includes('—'), false);
});

test('в коде и инлайн-коде тире не трогаем', () => {
  const { html } = conv('Текст — тут\n\n```\nconst s = "a — b";\n```\n\nКод `x — y` тоже');
  assert.ok(html.includes('a — b'), 'блок кода не меняется');
  assert.ok(html.includes('x — y'), 'инлайн-код не меняется');
  assert.ok(html.includes('Текст - тут'));
});

test('в ссылке меняется текст, но не адрес', () => {
  const { html } = conv('[раз — два](https://example.com/a—b)');
  assert.ok(html.includes('href="https://example.com/a—b"'));
  assert.ok(html.includes('раз - два'));
});

test('замену тире можно выключить', () => {
  const { plain } = C.convertMarkdown('Москва — Питер', { dashes: false });
  assert.ok(plain.includes('—'));
});

test('код с решёткой не становится заголовком', () => {
  const { html } = conv('```\n# не заголовок\n```');
  assert.ok(html.includes('<pre># не заголовок</pre>'));
  assert.ok(!html.includes('<b># не заголовок</b>'));
});

test('заголовок с жирным текстом не даёт двойных звёздочек в WhatsApp', () => {
  const { html, plain } = conv('### **1. Архитектура**');
  assert.equal(plain, '*1. Архитектура*');
  assert.ok(html.includes('<b>1. Архитектура</b>'));
  assert.ok(!html.includes('<b><b>'));
});

test('жирный курсив ***текст*** и ___текст___', () => {
  const { html, plain } = conv('Это ***очень важно*** и ___тоже___.');
  assert.ok(html.includes('<b><i>очень важно</i></b>'));
  assert.ok(html.includes('<b><i>тоже</i></b>'));
  assert.ok(plain.includes('*_очень важно_*'));
  assert.ok(plain.includes('*_тоже_*'));
});

test('подчёркивания внутри идентификаторов (foo__bar__baz, my_var_name) не становятся форматированием', () => {
  const { html, plain } = conv('Переменные foo__bar__baz и my_var_name, а __жирный__ работает.');
  assert.ok(!html.includes('<b>bar</b>'));
  assert.ok(!html.includes('<i>var</i>'));
  assert.ok(html.includes('<b>жирный</b>'));
  assert.ok(plain.includes('foo__bar__baz'));
  assert.ok(plain.includes('my_var_name'));
  assert.ok(plain.includes('*жирный*'));
});

test('linkify не захватывает хвостовую пунктуацию и скобки', () => {
  const { html, plain } = conv('Смотри (https://example.com/path), а также https://example.com/a_(b).');
  assert.ok(html.includes('<a href="https://example.com/path">https://example.com/path</a>),'));
  assert.ok(html.includes('<a href="https://example.com/a_(b)">https://example.com/a_(b)</a>.'));
  assert.ok(plain.includes('(https://example.com/path),'));
});

test('таблица с разделителем из одного дефиса (GFM)', () => {
  const { html } = conv('| A | B |\n| - | - |\n| 1 | 2 |');
  assert.ok(html.includes('<pre>'));
  assert.ok(html.includes('A'));
});

test('строка с ```text внутри блока кода не закрывает fence раньше времени', () => {
  const { html } = conv('```\nпример\n```not-a-close\nконец\n```');
  assert.ok(html.includes('```not-a-close'));
  assert.ok(html.includes('конец'));
});

test('чекбоксы в markdown-списках превращаются в ☑ и ☐', () => {
  const { html, plain } = conv('- [x] Сделано\n- [ ] В работе');
  assert.ok(html.includes('☑ Сделано'));
  assert.ok(html.includes('☐ В работе'));
  assert.equal(plain, '☑ Сделано\n☐ В работе');
});

test('таблица с эмодзи в ячейках не разъезжается и не падает', () => {
  const { html } = conv('| Пункт | Статус |\n|---|---|\n| Жирный | ✅ |\n| Таблицы | ❌ |');
  assert.ok(html.includes('<pre>'));
  assert.ok(html.includes('✅'));
  assert.ok(html.includes('❌'));
});

/* ----------------------- DOM-парсер (без браузера) ----------------------- */

function textNode(value) {
  return { nodeType: 3, nodeValue: value, textContent: value };
}

function elNode(tag, attrs, kids) {
  if (Array.isArray(attrs)) {
    kids = attrs;
    attrs = {};
  }
  attrs = attrs || {};
  kids = (kids || []).map((k) => (typeof k === 'string' ? textNode(k) : k));
  const tagName = tag.toUpperCase();

  function allDescendants(node, pred, acc) {
    for (const ch of node.childNodes || []) {
      if (ch.nodeType === 1) {
        if (pred(ch)) acc.push(ch);
        allDescendants(ch, pred, acc);
      }
    }
    return acc;
  }

  function matchSimple(el, sel) {
    sel = sel.trim();
    if (sel === 'input[type="checkbox"]') {
      return el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox';
    }
    return el.tagName === sel.toUpperCase();
  }

  const node = {
    nodeType: 1,
    tagName,
    className: attrs.class || '',
    checked: !!attrs.checked,
    childNodes: kids,
    get children() {
      return kids.filter((k) => k.nodeType === 1);
    },
    get textContent() {
      return kids.map((k) => k.textContent).join('');
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? String(attrs[name]) : null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name);
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      return allDescendants(this, (el) => matchSimple(el, sel), []);
    },
    contains(other) {
      if (this === other) return true;
      return allDescendants(this, (el) => el === other, []).length > 0;
    }
  };
  return node;
}

test('DOM: pre с шапкой и кнопкой Copy берёт только содержимое <code>', () => {
  const root = elNode('div', [
    elNode('pre', [
      elNode('div', [elNode('span', ['js']), elNode('button', ['Copy code'])]),
      elNode('code', { class: 'language-js' }, ['const x = 1;\n'])
    ])
  ]);
  const { html, plain } = C.convertDom(root);
  assert.ok(html.includes('<pre>const x = 1;</pre>'));
  assert.ok(!html.includes('Copy code'));
  assert.ok(!html.includes('jsconst'));
  assert.equal(plain, '```\nconst x = 1;\n```');
});

test('DOM: хвостовой пробел внутри <strong> выносится наружу маркеров WhatsApp', () => {
  const root = elNode('div', [
    elNode('p', [elNode('strong', ['Важно: ']), 'проверить релиз'])
  ]);
  const { plain } = C.convertDom(root);
  assert.equal(plain, '*Важно:* проверить релиз');
});

test('DOM: смежные <b> склеиваются без разрыва звёздочек', () => {
  const root = elNode('div', [
    elNode('p', [elNode('b', ['раз']), elNode('b', [' два'])])
  ]);
  const { html, plain } = C.convertDom(root);
  assert.ok(html.includes('<b>раз два</b>'));
  assert.equal(plain, '*раз два*');
});

test('DOM: осиротевшие <li> и <tr> при частичном выделении сохраняют структуру', () => {
  const listFrag = elNode('div', [
    elNode('li', ['Первый']),
    elNode('li', ['Второй'])
  ]);
  const listRes = C.convertDom(listFrag);
  assert.equal(listRes.plain, '• Первый\n• Второй');

  const tableFrag = elNode('div', [
    elNode('tr', [elNode('td', ['Имя']), elNode('td', ['Значение'])]),
    elNode('tr', [elNode('td', ['NPS']), elNode('td', ['51'])])
  ]);
  const tableRes = C.convertDom(tableFrag);
  assert.ok(tableRes.html.includes('<pre>'));
  assert.ok(tableRes.plain.includes('NPS'));
});

test('DOM: чекбоксы в списке становятся ☑ и ☐', () => {
  const root = elNode('ul', [
    elNode('li', [elNode('input', { type: 'checkbox', checked: true }), ' Готово']),
    elNode('li', [elNode('input', { type: 'checkbox' }), ' Осталось'])
  ]);
  const { plain } = C.convertDom(root);
  assert.equal(plain, '☑ Готово\n☐ Осталось');
});

test('профиль docs: семантический HTML (h2, p, ul/ol, table) при сохранении WhatsApp plain', () => {
  const md = [
    '## **Итоги**',
    '',
    'Абзац с **жирным** текстом.',
    '',
    '3. Третий',
    '4. Четвёртый',
    '',
    '- [x] Готово',
    '- [ ] В работе',
    '',
    '| Метрика | Значение |',
    '|---|---:|',
    '| NPS | 51 |'
  ].join('\n');

  const { html, plain } = C.convertMarkdown(md, { profile: 'docs' });
  assert.ok(html.includes('<h2>Итоги</h2>'));
  assert.ok(html.includes('<p>Абзац с <b>жирным</b> текстом.</p>'));
  assert.ok(html.includes('<ol start="3"><li>Третий</li><li>Четвёртый</li></ol>'));
  assert.ok(html.includes('<ul><li>☑ Готово</li><li>☐ В работе</li></ul>'));
  assert.ok(html.includes('<table '));
  assert.ok(html.includes('<th '));
  assert.ok(html.includes('text-align:right;'));
  assert.ok(html.includes('51</td>'));
  assert.ok(plain.includes('*Итоги*'));
  assert.ok(plain.includes('☑ Готово'));
});

test('профиль docs для DOM: таблица не превращается в карточки и pre', () => {
  const root = elNode('div', [
    elNode('h3', ['Сравнение']),
    elNode('table', [
      elNode('thead', [elNode('tr', [elNode('th', ['Этап']), elNode('th', ['Очень подробное описание колонки'])])]),
      elNode('tbody', [elNode('tr', [elNode('td', ['Старт']), elNode('td', ['Длинный текст который в режиме chat ушёл бы в карточки вместо таблицы'])])])
    ])
  ]);
  const { html } = C.convertDom(root, { profile: 'docs' });
  assert.ok(html.includes('<h3>Сравнение</h3>'));
  assert.ok(html.includes('<table '));
  assert.ok(!html.includes('<pre'));
});
