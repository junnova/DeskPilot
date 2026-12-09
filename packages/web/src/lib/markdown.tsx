import React, { useMemo, useState } from 'react';
import { Check, Copy, FileCode2, Image as ImageIcon } from 'lucide-react';
import { tr, useI18n } from './i18n';

interface InlineRenderOptions {
  mediaResolver?: (rawSrc: string) => string | null;
  onPreviewImage?: (src: string, alt?: string) => void;
  onPreviewFile?: (rawPath: string, label?: string) => void;
  canPreviewFile?: (rawPath: string) => boolean;
}

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|avif|ico)(#.*)?$/i;

const MarkdownImage: React.FC<{
  src: string;
  alt: string;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = ({ src, alt, onPreviewImage }) => {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <span className="md-file-chip md-img-broken" title={alt || src}>
        <ImageIcon size={12} />
        <span>{alt || t('Failed to load image', '图片加载失败')}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="md-image-btn"
      onClick={() => onPreviewImage?.(src, alt)}
      title={alt || t('Tap to view full image', '点击查看大图')}
    >
      <img
        src={src}
        alt={alt || t('Image', '图片')}
        className="md-image"
        loading="lazy"
        onError={() => setFailed(true)}
      />
      {alt && <span className="md-image-caption">{alt}</span>}
    </button>
  );
};

interface CodeBlockProps {
  lang: string;
  code: string;
}

const CodeBlock: React.FC<CodeBlockProps> = ({ lang, code }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };

  return (
    <div className="md-codeblock">
      <div className="md-codeblock-header">
        <span>{lang || 'code'}</span>
        <button type="button" className="md-copy-btn" onClick={handleCopy}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? t('Copied', '已复制') : t('Copy', '复制')}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
};

function renderInline(text: string, opts?: InlineRenderOptions): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const regex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|!\[([^\]]*)\]\(([^)\n]+)\)|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\[([^\]]+)\]\((file:\/\/[^\s)]+)\)|\*([^*\n]+)\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(
        <code key={key++} className="md-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('~~')) {
      nodes.push(<del key={key++}>{token.slice(2, -2)}</del>);
    } else if (token.startsWith('![')) {
      const alt = match[2] || '';
      const rawSrc = (match[3] || '').trim();
      const resolvedSrc = opts?.mediaResolver ? opts.mediaResolver(rawSrc) : rawSrc;
      if (resolvedSrc) {
        nodes.push(
          <MarkdownImage
            key={key++}
            src={resolvedSrc}
            alt={alt}
            onPreviewImage={opts?.onPreviewImage}
          />,
        );
      } else {
        nodes.push(
          <span key={key++} className="md-file-chip" title={rawSrc}>
            <ImageIcon size={12} />
            <span>{alt || rawSrc}</span>
          </span>,
        );
      }
    } else if (match[4] && match[5]) {
      nodes.push(
        <a key={key++} href={match[5]} target="_blank" rel="noreferrer">
          {match[4]}
        </a>,
      );
    } else if (match[6] && match[7]) {
      const label = match[6];
      const fileUri = match[7];
      const resolvedImg =
        IMAGE_FILE_EXT_RE.test(fileUri) && opts?.mediaResolver
          ? opts.mediaResolver(fileUri.split('#')[0])
          : null;
      if (resolvedImg && opts?.onPreviewImage) {
        nodes.push(
          <button
            key={key++}
            type="button"
            className="md-file-chip md-file-chip-clickable"
            title={fileUri}
            onClick={() => opts.onPreviewImage?.(resolvedImg, label)}
          >
            <ImageIcon size={12} />
            <span>{label}</span>
          </button>,
        );
      } else if (opts?.onPreviewFile && (!opts.canPreviewFile || opts.canPreviewFile(fileUri))) {
        nodes.push(
          <button
            key={key++}
            type="button"
            className="md-file-chip md-file-chip-clickable"
            title={tr(`Tap to preview · ${fileUri}`, `点击预览 · ${fileUri}`)}
            onClick={() => opts.onPreviewFile?.(fileUri, label)}
          >
            <FileCode2 size={12} />
            <span>{label}</span>
          </button>,
        );
      } else {
        nodes.push(
          <span key={key++} className="md-file-chip" title={fileUri}>
            <FileCode2 size={12} />
            <span>{label}</span>
          </span>,
        );
      }
    } else if (match[8]) {
      nodes.push(<em key={key++}>{match[8]}</em>);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-');
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

type Block =
  | { type: 'code'; lang: string; code: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' }
  | { type: 'heading'; level: number; text: string }
  | { type: 'blockquote'; text: string }
  | { type: 'list-item'; bullet: string; text: string; indent: number }
  | { type: 'paragraph'; text: string };

function parseMarkdownBlocks(raw: string): Block[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Fenced code block (supports unclosed blocks while streaming)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (!trimmed) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !/^\s*$/.test(lines[i])) {
        rows.push(splitTableCells(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2],
      });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', text: quoteLines.join('\n') });
      continue;
    }

    // List item
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (ulMatch) {
      blocks.push({
        type: 'list-item',
        bullet: '•',
        text: ulMatch[2],
        indent: Math.min(Math.floor(ulMatch[1].length / 2), 3),
      });
      i++;
      continue;
    }

    const olMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
    if (olMatch) {
      blocks.push({
        type: 'list-item',
        bullet: olMatch[2],
        text: olMatch[3],
        indent: Math.min(Math.floor(olMatch[1].length / 2), 3),
      });
      i++;
      continue;
    }

    // Paragraph (coalesce adjacent plain lines)
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrim = next.trim();
      if (
        !nextTrim ||
        /^(`{3,}|~{3,})/.test(nextTrim) ||
        /^(?:---+|\*\*\*+|___+)$/.test(nextTrim) ||
        /^#{1,4}\s+/.test(nextTrim) ||
        nextTrim.startsWith('>') ||
        /^\s*[-*+]\s+/.test(next) ||
        /^\s*\d+\.\s+/.test(next) ||
        (nextTrim.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(next);
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

export const MarkdownContent: React.FC<{
  content: string;
  streaming?: boolean;
  mediaResolver?: (rawSrc: string) => string | null;
  onPreviewImage?: (src: string, alt?: string) => void;
  onPreviewFile?: (rawPath: string, label?: string) => void;
  canPreviewFile?: (rawPath: string) => boolean;
}> = React.memo(
  ({ content, streaming, mediaResolver, onPreviewImage, onPreviewFile, canPreviewFile }) => {
    const blocks = useMemo(() => parseMarkdownBlocks(content), [content]);
    const inlineOpts: InlineRenderOptions = useMemo(
      () => ({ mediaResolver, onPreviewImage, onPreviewFile, canPreviewFile }),
      [mediaResolver, onPreviewImage, onPreviewFile, canPreviewFile],
    );

  return (
    <div className="md-body">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case 'code':
            return <CodeBlock key={idx} lang={block.lang} code={block.code} />;
          case 'hr':
            return <hr key={idx} className="md-hr" />;
          case 'table':
            return (
              <div key={idx} className="md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {block.headers.map((h, hIdx) => (
                        <th key={hIdx}>{renderInline(h, inlineOpts)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {block.headers.map((_, cIdx) => (
                          <td key={cIdx}>{renderInline(row[cIdx] || '', inlineOpts)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'heading': {
            if (block.level === 1) return <h2 key={idx}>{renderInline(block.text, inlineOpts)}</h2>;
            if (block.level === 2) return <h3 key={idx}>{renderInline(block.text, inlineOpts)}</h3>;
            return <h4 key={idx}>{renderInline(block.text, inlineOpts)}</h4>;
          }
          case 'blockquote':
            return (
              <blockquote key={idx}>
                {block.text.split('\n').map((line, lIdx) => (
                  <p key={lIdx}>{renderInline(line, inlineOpts)}</p>
                ))}
              </blockquote>
            );
          case 'list-item':
            return (
              <div
                key={idx}
                className="md-li"
                style={block.indent > 0 ? { paddingLeft: `${block.indent * 14}px` } : undefined}
              >
                <span className="md-bullet">{block.bullet}</span>
                <span className="md-li-text">{renderInline(block.text, inlineOpts)}</span>
              </div>
            );
          case 'paragraph':
            return (
              <p key={idx}>
                {block.text.split('\n').map((line, lIdx) => (
                  <React.Fragment key={lIdx}>
                    {lIdx > 0 && <br />}
                    {renderInline(line, inlineOpts)}
                  </React.Fragment>
                ))}
              </p>
            );
        }
      })}
      {streaming && <span className="streaming-cursor" aria-label="generating" />}
    </div>
  );
});
