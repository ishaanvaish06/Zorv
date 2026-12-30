export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'break' }
  | { type: 'code'; text: string }
  | { type: 'del'; text: string }
  | { type: 'task'; checked: boolean }
  | { type: 'strong'; text: string }
  | { type: 'em'; text: string }
  | { type: 'link'; text: string; href: string };

export type Block =
  | { type: 'code'; text: string }
  | { type: 'hr' }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; content: InlineNode[] }
  | { type: 'blockquote'; content: InlineNode[] }
  | { type: 'ul'; items: InlineNode[][] }
  | { type: 'ol'; items: InlineNode[][] }
  | { type: 'paragraph'; content: InlineNode[] };

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('#');
}

function parseInline(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  const tokenRegex = /(~~[^~]+~~|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push({ type: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('~~')) {
      nodes.push({ type: 'del', text: token.slice(2, -2) });
    } else if (token.startsWith('**')) {
      nodes.push({ type: 'strong', text: token.slice(2, -2) });
    } else if (token.startsWith('*')) {
      nodes.push({ type: 'em', text: token.slice(1, -1) });
    } else {
      const closeBracket = token.indexOf('](');
      const label = token.slice(1, closeBracket);
      const href = token.slice(closeBracket + 2, -1);
      nodes.push(isSafeUrl(href) ? { type: 'link', text: label, href } : { type: 'text', text: label });
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: 'text', text: text.slice(lastIndex) });
  }
  return nodes;
}

function isBlockquoteLine(line: string): boolean {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  return normalized === '>' || normalized.startsWith('> ');
}

export function parseMarkdown(text: string): Block[] {
  const lines = text.split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ type: 'code', text: codeLines.join('\n') });
      continue;
    }

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    if (/^(---|\*\*\*)$/.test(line.trim())) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: 'heading', level, content: parseInline(headingMatch[2]) });
      i += 1;
      continue;
    }

    if (isBlockquoteLine(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && isBlockquoteLine(lines[i])) {
        const quoteLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
        quoteLines.push(quoteLine === '>' ? '' : quoteLine.slice(2));
        i += 1;
      }
      const quoteContent: InlineNode[] = [];
      for (const quoteLine of quoteLines) {
        if (quoteLine === '') {
          if (quoteContent.length > 0 && quoteContent[quoteContent.length - 1].type !== 'break') {
            quoteContent.push({ type: 'break' });
          }
          quoteContent.push({ type: 'break' });
          continue;
        }
        if (quoteContent.length > 0 && quoteContent[quoteContent.length - 1].type !== 'break') {
          quoteContent.push({ type: 'text', text: ' ' });
        }
        quoteContent.push(...parseInline(quoteLine));
      }
      blocks.push({ type: 'blockquote', content: quoteContent });
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      const items: InlineNode[][] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        const item = lines[i].replace(/^[-*]\s+/, '');
        const task = /^\[([ xX])\](?=\s|$)/.exec(item);
        items.push(task
          ? [{ type: 'task', checked: task[1] !== ' ' }, ...parseInline(item.slice(3))]
          : parseInline(item));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: InlineNode[][] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(parseInline(lines[i].replace(/^\d+\.\s+/, '')));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Always take the first line, so a line no rule accepts (like "# a\r") cannot loop forever.
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].startsWith('```') &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !isBlockquoteLine(lines[i]) &&
      !/^[-*]\s+/.test(lines[i]) &&
      !/^\d+\.\s+/.test(lines[i]) &&
      !/^(---|\*\*\*)$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', content: parseInline(paraLines.join(' ')) });
  }

  return blocks;
}
