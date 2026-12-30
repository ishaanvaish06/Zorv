
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownPreview } from '../.test-dist/ui/MarkdownPreview.js';

function renderMarkdown(text) {
  return renderToStaticMarkup(
    createElement(MarkdownPreview, { text }),
  );
}

test('renders H5 and H6 headings', () => {
  const html = renderMarkdown('##### Heading Five\n###### Heading Six');

  assert.match(html, /<h5>Heading Five<\/h5>/);
  assert.match(html, /<h6>Heading Six<\/h6>/);
});

test('renders strikethrough text using del', () => {
  const html = renderMarkdown('This is ~~deleted text~~.');

  assert.match(html, /<del>deleted text<\/del>/);
});

test('renders unchecked task items as disabled checkboxes', () => {
  const html = renderMarkdown('- [ ] Pending task');

  assert.match(html, /type="checkbox"/);
  assert.match(html, /disabled=""/);
  assert.doesNotMatch(html, /checked=""/);
  assert.match(html, /Pending task/);
});

test('renders checked task items as disabled checked checkboxes', () => {
  const html = renderMarkdown('- [x] Completed task');

  assert.match(html, /type="checkbox"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /checked=""/);
  assert.match(html, /Completed task/);
});

test('preserves existing heading and paragraph rendering', () => {
  const html = renderMarkdown('# Main Heading\n\nThis is a paragraph.');

  assert.match(html, /<h1>Main Heading<\/h1>/);
  assert.match(html, /<p>This is a paragraph\.<\/p>/);
});

test('preserves existing unordered and ordered lists', () => {
  const html = renderMarkdown('- First item\n- Second item\n\n1. First\n2. Second');

  assert.match(html, /<ul>/);
  assert.match(html, /<ol>/);
  assert.match(html, /First item/);
  assert.match(html, /Second item/);
});

test('escapes raw HTML inside fenced code and in ordinary text', () => {
  const html = renderMarkdown('```html\n<b>literal</b>\n```\n\n<i>text</i>');
  assert.ok(html.includes('<pre><code>&lt;b&gt;literal&lt;/b&gt;</code></pre>'));
  assert.ok(html.includes('<p>&lt;i&gt;text&lt;/i&gt;</p>'));
});

test('renders safe links and keeps only the label for unsupported schemes', () => {
  const html = renderMarkdown('[docs](https://example.org) [other](custom:page)');
  assert.ok(html.includes('<a href="https://example.org"'));
  assert.ok(html.includes('>docs</a> other'));
  assert.doesNotMatch(html, /custom:page/);
});
