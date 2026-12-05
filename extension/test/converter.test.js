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
