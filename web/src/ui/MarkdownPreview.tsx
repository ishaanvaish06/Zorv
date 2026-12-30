import { memo, startTransition, useEffect, useRef, useState, type ReactNode } from 'react';
import { createLatestWinsQueue, type LatestWinsQueue } from './latestWins.js';
import { parseMarkdown, type Block, type InlineNode } from './markdown.js';

function renderInline(nodes: InlineNode[]): ReactNode[] {
  return nodes.map((node, key) => {
    switch (node.type) {
      case 'text':
        return node.text;
      case 'break':
        return <br key={key} />;
      case 'code':
        return <code key={key}>{node.text}</code>;
      case 'del':
        return <del key={key}>{node.text}</del>;
      case 'task':
        return <input key={key} type="checkbox" checked={node.checked} disabled />;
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
  }
}

// memo: typing re-renders the parent, but the blocks only change when the worker answers.
const PreviewBlocks = memo(function PreviewBlocks({ blocks }: { blocks: Block[] }) {
  if (blocks.length === 0) {
    return <p style={{ color: 'var(--text-muted)' }}>Empty document.</p>;
  }
  return <>{blocks.map(renderBlock)}</>;
});

export function MarkdownPreview({ text }: { text: string }) {
  const [blocks, setBlocks] = useState<Block[] | null>(() => typeof window === 'undefined' ? parseMarkdown(text) : null);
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

  return (
    <div className="preview-pane">
      <div className="pane-header">
        <span>Markdown Preview</span>
        <span>Read-Only</span>
      </div>
      <div className="preview-content">{blocks !== null && <PreviewBlocks blocks={blocks} />}</div>
    </div>
  );
}
