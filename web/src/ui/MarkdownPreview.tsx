import { memo, startTransition, useEffect, useRef, useState, type ReactNode } from 'react';
import { createLatestWinsQueue, type LatestWinsQueue } from './latestWins';
import { parseMarkdown, type Block, type InlineNode } from './markdown';

function renderInline(nodes: InlineNode[]): ReactNode[] {
  return nodes.map((node, key) => {
    switch (node.type) {
      case 'text':
        return node.text;
      case 'code':
        return <code key={key}>{node.text}</code>;
      case 'strong':
        return <strong key={key}>{node.text}</strong>;
      case 'em':
        return <em key={key}>{node.text}</em>;
      case 'link':
        return (
          <a key={key} href={node.href} target="_blank" rel="noreferrer noopener">
            {node.text}
          </a>
        );
    }
  });
}

function renderBlock(block: Block, key: number): ReactNode {
  switch (block.type) {
    case 'code':
      return (
        <pre key={key}>
          <code>{block.text}</code>
        </pre>
      );
    case 'hr':
      return <hr key={key} />;
    case 'heading': {
      const Tag = `h${block.level}` as const;
      return <Tag key={key}>{renderInline(block.content)}</Tag>;
    }
    case 'blockquote':
      return <blockquote key={key}>{renderInline(block.content)}</blockquote>;
    case 'ul':
    case 'ol': {
      const Tag = block.type;
      return (
        <Tag key={key}>
          {block.items.map((item, index) => (
            <li key={index}>{renderInline(item)}</li>
          ))}
        </Tag>
      );
    }
    case 'paragraph':
      return <p key={key}>{renderInline(block.content)}</p>;
function isSafeUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('#')
  );
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRegex =
    /(`[^`]+`|~~[^~]+~~|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];

    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(<del key={key++}>{token.slice(2, -2)}</del>);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('[')) {
      const closeBracket = token.indexOf('](');
      const label = token.slice(1, closeBracket);
      const href = token.slice(closeBracket + 2, -1);

      if (isSafeUrl(href)) {
        nodes.push(
          <a key={key++} href={href} target="_blank" rel="noreferrer noopener">
            {label}
          </a>,
        );
      } else {
        nodes.push(label);
      }
    }

    lastIndex = tokenRegex.lastIndex;
  }
}

// memo: typing re-renders the parent, but the blocks only change when the worker answers.
const PreviewBlocks = memo(function PreviewBlocks({ blocks }: { blocks: Block[] }) {
  if (blocks.length === 0) {
    return <p style={{ color: 'var(--text-muted)' }}>Empty document.</p>;
  }
  return <>{blocks.map(renderBlock)}</>;
});

  return nodes;
}

export function MarkdownPreview({ text }: { text: string }) {
  const [blocks, setBlocks] = useState<Block[] | null>(null);
  const queueRef = useRef<LatestWinsQueue<string> | null>(null);

  useEffect(() => {
    const worker = new Worker(new URL('../worker/markdown.worker.ts', import.meta.url), {
      type: 'module',
    });
    let failed = false;
    let lastSent = '';

    const queue = createLatestWinsQueue<string>((value) => {
      lastSent = value;
      if (failed) {
        setBlocks(parseMarkdown(value));
        queue.done();
      } else {
        worker.postMessage(value);
      }
    });

    worker.onmessage = (event: MessageEvent<Block[]>) => {
      startTransition(() => setBlocks(event.data));
      queue.done();
    };

    // If the worker cannot run, parse on the main thread so the preview still works.
    worker.onerror = () => {
      if (failed) return;
      failed = true;
      worker.terminate();
      setBlocks(parseMarkdown(lastSent));
      queue.done();
    };

    queueRef.current = queue;
    return () => {
      queueRef.current = null;
      worker.terminate();
    };
  }, []);

  useEffect(() => {
    queueRef.current?.push(text);
  }, [text]);
    // Fenced code blocks
    if (line.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;

      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }

      i += 1;

      blocks.push(
        <pre key={key++}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );

      continue;
    }

    // Empty lines
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Horizontal rules
    if (/^(---|\*\*\*)$/.test(line.trim())) {
      blocks.push(<hr key={key++} />);
      i += 1;
      continue;
    }

    // Headings: H1 through H6
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);

    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInline(headingMatch[2]);

      switch (level) {
        case 1:
          blocks.push(<h1 key={key++}>{content}</h1>);
          break;
        case 2:
          blocks.push(<h2 key={key++}>{content}</h2>);
          break;
        case 3:
          blocks.push(<h3 key={key++}>{content}</h3>);
          break;
        case 4:
          blocks.push(<h4 key={key++}>{content}</h4>);
          break;
        case 5:
          blocks.push(<h5 key={key++}>{content}</h5>);
          break;
        case 6:
          blocks.push(<h6 key={key++}>{content}</h6>);
          break;
      }

      i += 1;
      continue;
    }

    // Blockquotes
    if (line.startsWith('> ')) {
      const quoteLines: string[] = [];

      while (i < lines.length && lines[i].startsWith('> ')) {
        quoteLines.push(lines[i].slice(2));
        i += 1;
      }

      blocks.push(
        <blockquote key={key++}>
          {renderInline(quoteLines.join(' '))}
        </blockquote>,
      );

      continue;
    }

    // Unordered lists and task lists
    if (/^[-*]\s+/.test(line)) {
      const items: ReactNode[] = [];

      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^[-*]\s+/, '');
        const taskMatch = /^\[([ xX])\]\s*(.*)$/.exec(itemText);

        if (taskMatch) {
          const isChecked = taskMatch[1].toLowerCase() === 'x';

          items.push(
            <li key={items.length}>
              <input
                type="checkbox"
                checked={isChecked}
                disabled
                readOnly
              />{' '}
              {renderInline(taskMatch[2])}
            </li>,
          );
        } else {
          items.push(
            <li key={items.length}>{renderInline(itemText)}</li>,
          );
        }

        i += 1;
      }

      blocks.push(<ul key={key++}>{items}</ul>);
      continue;
    }

    // Ordered lists
    if (/^\d+\.\s+/.test(line)) {
      const items: ReactNode[] = [];

      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(
          <li key={items.length}>
            {renderInline(lines[i].replace(/^\d+\.\s+/, ''))}
          </li>,
        );

        i += 1;
      }

      blocks.push(<ol key={key++}>{items}</ol>);
      continue;
    }

    // Paragraphs
    const paraLines: string[] = [];

    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].startsWith('```') &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !lines[i].startsWith('> ') &&
      !/^[-*]\s+/.test(lines[i]) &&
      !/^\d+\.\s+/.test(lines[i]) &&
      !/^(---|\*\*\*)$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }

    blocks.push(<p key={key++}>{renderInline(paraLines.join(' '))}</p>);
  }

  return (
    <div className="preview-pane">
      <div className="pane-header">
        <span>Markdown Preview</span>
        <span>Read-Only</span>
      </div>
      <div className="preview-content">{blocks !== null && <PreviewBlocks blocks={blocks} />}</div>

      <div className="preview-content">
        {blocks.length > 0 ? (
          blocks
        ) : (
          <p style={{ color: 'var(--text-muted)' }}>Empty document.</p>
        )}
      </div>
    </div>
  );
}
