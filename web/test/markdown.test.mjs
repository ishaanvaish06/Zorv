import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkdown } from '../.test-dist/ui/markdown.js';

test('parseMarkdown turns each block type into plain data', () => {
  const text = [
    '# Title',
    'one',
    'two',
    '---',
    '> quote',
    '- a',
    '- b',
    '1. first',
    '```js',
    '# not a heading',
    '```',
  ].join('\n');
  const t = (value) => [{ type: 'text', text: value }];
  const blocks = parseMarkdown(text);

  assert.deepEqual(blocks, [
    { type: 'heading', level: 1, content: t('Title') },
    { type: 'paragraph', content: t('one two') },
    { type: 'hr' },
    { type: 'blockquote', content: t('quote') },
    { type: 'ul', items: [t('a'), t('b')] },
    { type: 'ol', items: [t('first')] },
    { type: 'code', text: '# not a heading' },
  ]);
  assert.deepEqual(structuredClone(blocks), blocks);
  assert.deepEqual(parseMarkdown(''), []);
});

test('parseMarkdown handles inline styles', () => {
  assert.deepEqual(parseMarkdown('a `b` **c** *d*'), [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'a ' },
        { type: 'code', text: 'b' },
        { type: 'text', text: ' ' },
        { type: 'strong', text: 'c' },
        { type: 'text', text: ' ' },
        { type: 'em', text: 'd' },
      ],
    },
  ]);
});

test('parseMarkdown keeps safe links and turns unsafe ones into text', () => {
  assert.deepEqual(parseMarkdown('[ok](https://example.com)')[0].content, [
    { type: 'link', text: 'ok', href: 'https://example.com' },
  ]);
  assert.deepEqual(parseMarkdown('[bad](javascript:alert)')[0].content, [
    { type: 'text', text: 'bad' },
  ]);
});

test('parseMarkdown finishes on a heading with a Windows line ending', () => {
  const blocks = parseMarkdown('# a\r\nb');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'paragraph');
});
