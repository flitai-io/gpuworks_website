import React, { useMemo, useState } from 'react';
import { Copy, Check, Edit3, ExternalLink, List, X } from 'lucide-react';
import type { FileMeta, MetaInfo } from '../api';
import { renderMarkdown } from '../utils/markdown';
import { formatDateTime, formatRelativeTime } from '../utils/format';
import { MarkdownBody } from './MarkdownBody';

interface MarkdownViewProps {
  docPath: string;
  content: string;
  fileMeta: FileMeta | null;
  siteMeta: MetaInfo | null;
  gitlabUrl?: string;
  onNavigate: (relPath: string) => void;
  onEdit: () => void;
  embedded?: boolean;
}

export const MarkdownView: React.FC<MarkdownViewProps> = ({
  docPath,
  content,
  fileMeta,
  siteMeta,
  gitlabUrl,
  onNavigate,
  onEdit,
  embedded = false,
}) => {
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const rendered = useMemo(
    () => renderMarkdown(content, docPath, { meta: siteMeta }),
    [content, docPath, siteMeta],
  );

  const handleBodyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('.diagram-card')) return;
    if (target.tagName === 'IMG' && target.classList.contains('md-img')) {
      const src = (target as HTMLImageElement).src;
      if (src) setLightboxSrc(src);
      return;
    }
    const anchor = target.closest('a');
    if (!anchor) return;
    const internal = anchor.getAttribute('data-internal-path');
    if (internal !== null) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      onNavigate(internal);
    }
  };

  const copyLink = () => {
    navigator.clipboard?.writeText(window.location.href).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const fm = rendered.frontmatter;
  const showToc = !embedded && rendered.toc.length >= 3;

  return (
    <div className={`md-layout ${showToc ? 'with-toc' : ''} ${embedded ? 'is-embedded' : ''}`}>
      <article className="md-article">
        <div className="doc-header">
          <div className="doc-header-main">
            {fm.title && <h1 className="doc-title">{fm.title}</h1>}
            {fm.summary && <p className="doc-summary">{fm.summary}</p>}
            <div className="doc-meta-row">
              {(fm.status || fileMeta?.status) && (
                <span className={`badge status-${fm.status || fileMeta?.status}`}>
                  {fm.status || fileMeta?.status}
                </span>
              )}
              {fileMeta?.updated_at && (
                <span className="meta-chip" title={formatDateTime(fileMeta.updated_at)}>
                  更新于 {formatRelativeTime(fileMeta.updated_at)}
                </span>
              )}
              {fileMeta?.last_author && <span className="meta-chip">作者 {fileMeta.last_author}</span>}
              {fileMeta?.last_commit && <span className="meta-chip"><code>{fileMeta.last_commit}</code></span>}
            </div>
          </div>

          <div className="doc-actions">
            <button type="button" className="btn btn-primary" onClick={onEdit}>
              <Edit3 size={14} />
              <span>在线编辑</span>
            </button>
            <button type="button" className="btn btn-ghost" onClick={copyLink} title="复制当前页面链接">
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? '已复制' : '链接'}</span>
            </button>
            {gitlabUrl && (
              <a className="btn btn-ghost" href={gitlabUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={14} />
                <span>GitLab</span>
              </a>
            )}
          </div>
        </div>

        {fm.outcome && (
          <div className="callout">
            <strong>outcome</strong> · {fm.outcome}
          </div>
        )}

        <MarkdownBody rendered={rendered} onClick={handleBodyClick} />
      </article>

      {showToc && (
        <aside className="toc-rail" aria-label="文档目录">
          <div className="toc-title">
            <List size={13} />
            <span>大纲</span>
          </div>
          <nav className="toc-list">
            {rendered.toc.map((item) => (
              <a
                key={item.id}
                href={`#${item.id}`}
                className={`toc-link level-${item.level}`}
                onClick={(e) => {
                  e.preventDefault();
                  const el = document.getElementById(item.id);
                  el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
              >
                {item.text}
              </a>
            ))}
          </nav>
        </aside>
      )}

      {lightboxSrc && (
        <div className="lightbox" onClick={() => setLightboxSrc(null)}>
          <button
            type="button"
            className="lightbox-close"
            aria-label="关闭大图"
            onClick={() => setLightboxSrc(null)}
          >
            <X size={20} />
          </button>
          <img src={lightboxSrc} alt="大图预览" onClick={(e) => e.stopPropagation()} />
        </div>
      )}
    </div>
  );
};
