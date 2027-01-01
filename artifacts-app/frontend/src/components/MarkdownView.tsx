import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Check, Copy, Edit3, ExternalLink, List, Type, X } from 'lucide-react';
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

type FontScale = 'sm' | 'md' | 'lg';
const FONT_SCALE_KEY = 'gw_artifacts_font_scale';
const FONT_SCALE_ORDER: FontScale[] = ['sm', 'md', 'lg'];
const FONT_SCALE_LABELS: Record<FontScale, string> = {
  sm: '小',
  md: '标准',
  lg: '大',
};

function readFontScale(): FontScale {
  try {
    const raw = localStorage.getItem(FONT_SCALE_KEY);
    if (raw === 'sm' || raw === 'md' || raw === 'lg') return raw;
  } catch {
    // ignore
  }
  return 'md';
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
  const layoutRef = useRef<HTMLDivElement>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [fontScale, setFontScale] = useState<FontScale>(readFontScale);
  const [tocDrawerOpen, setTocDrawerOpen] = useState(false);
  const [activeHeadingId, setActiveHeadingId] = useState<string>('');
  const [scrollProgress, setScrollProgress] = useState(0);
  const [showBackTop, setShowBackTop] = useState(false);

  const rendered = useMemo(
    () => renderMarkdown(content, docPath, { meta: siteMeta }),
    [content, docPath, siteMeta],
  );

  // Reset mobile TOC drawer & progress when switching documents.
  useEffect(() => {
    setTocDrawerOpen(false);
    setScrollProgress(0);
    setShowBackTop(false);
    setActiveHeadingId(rendered.toc[0]?.id || '');
  }, [docPath, rendered.toc]);

  // Track reading progress, back-to-top button visibility, and active TOC heading.
  useEffect(() => {
    if (embedded) return;
    const scroller = layoutRef.current?.closest('.main-content') as HTMLElement | null;
    if (!scroller) return;

    let rafId: number | null = null;
    const update = () => {
      rafId = null;
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const top = scroller.scrollTop;
      setScrollProgress(maxScroll > 20 ? Math.min(100, Math.max(0, (top / maxScroll) * 100)) : 0);
      setShowBackTop(top > 320);

      if (rendered.toc.length > 0) {
        const scrollerTop = scroller.getBoundingClientRect().top;
        let current = rendered.toc[0].id;
        for (const item of rendered.toc) {
          const headingEl = document.getElementById(item.id);
          if (!headingEl) continue;
          const offset = headingEl.getBoundingClientRect().top - scrollerTop;
          if (offset <= 88) {
            current = item.id;
          } else {
            break;
          }
        }
        setActiveHeadingId(current);
      }
    };

    const onScroll = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(update);
      }
    };

    update();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [embedded, rendered.toc]);

  // Escape closes lightbox or mobile TOC sheet.
  useEffect(() => {
    if (!lightbox && !tocDrawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightbox) setLightbox(null);
        else if (tocDrawerOpen) setTocDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox, tocDrawerOpen]);

  const cycleFontScale = () => {
    const next = FONT_SCALE_ORDER[(FONT_SCALE_ORDER.indexOf(fontScale) + 1) % FONT_SCALE_ORDER.length];
    setFontScale(next);
    try {
      localStorage.setItem(FONT_SCALE_KEY, next);
    } catch {
      // ignore
    }
  };

  const scrollToHeading = useCallback((id: string) => {
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActiveHeadingId(id);
    }
    setTocDrawerOpen(false);
  }, []);

  const scrollToTop = useCallback(() => {
    const scroller = layoutRef.current?.closest('.main-content') as HTMLElement | null;
    if (scroller) {
      scroller.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  const handleBodyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('.diagram-card')) return;
    if (target.tagName === 'IMG' && target.classList.contains('md-img')) {
      const img = target as HTMLImageElement;
      if (img.src) setLightbox({ src: img.src, alt: img.alt || '' });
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
  const showDesktopToc = !embedded && rendered.toc.length >= 3;
  const showMobileToc = !embedded && rendered.toc.length >= 2;

  return (
    <>
      {!embedded && (
        <div className="reading-progress-track" aria-hidden="true">
          <div className="reading-progress-fill" style={{ width: `${scrollProgress}%` }} />
        </div>
      )}

      <div
        ref={layoutRef}
        className={`md-layout ${showDesktopToc ? 'with-toc' : ''} ${embedded ? 'is-embedded' : ''}`}
      >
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
              {!embedded && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={cycleFontScale}
                  title="切换正文字号（小 / 标准 / 大）"
                >
                  <Type size={14} />
                  <span>字号:{FONT_SCALE_LABELS[fontScale]}</span>
                </button>
              )}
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

          <MarkdownBody
            rendered={rendered}
            className={`font-scale-${fontScale}`}
            onClick={handleBodyClick}
          />
        </article>

        {showDesktopToc && (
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
                  className={`toc-link level-${item.level} ${activeHeadingId === item.id ? 'active' : ''}`}
                  onClick={(e) => {
                    e.preventDefault();
                    scrollToHeading(item.id);
                  }}
                >
                  {item.text}
                </a>
              ))}
            </nav>
          </aside>
        )}

        {!embedded && (showMobileToc || showBackTop) && (
          <div className="md-fab-group">
            {showMobileToc && (
              <button
                type="button"
                className="md-fab md-fab-toc"
                aria-label="打开文档大纲"
                title="文档大纲"
                onClick={() => setTocDrawerOpen(true)}
              >
                <List size={18} />
                <span className="md-fab-label">大纲</span>
              </button>
            )}
            {showBackTop && (
              <button
                type="button"
                className="md-fab md-fab-top"
                aria-label="回到顶部"
                title="回到顶部"
                onClick={scrollToTop}
              >
                <ArrowUp size={18} />
              </button>
            )}
          </div>
        )}

        {tocDrawerOpen && showMobileToc && (
          <div className="toc-sheet-backdrop" onClick={() => setTocDrawerOpen(false)}>
            <div
              className="toc-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="文档大纲"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="toc-sheet-handle" aria-hidden="true" />
              <div className="toc-sheet-head">
                <div className="toc-sheet-title">
                  <List size={16} />
                  <span>文档大纲</span>
                  <span className="toc-sheet-count">{rendered.toc.length}</span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="关闭大纲"
                  onClick={() => setTocDrawerOpen(false)}
                >
                  <X size={18} />
                </button>
              </div>
              <nav className="toc-sheet-list">
                {rendered.toc.map((item) => (
                  <a
                    key={item.id}
                    href={`#${item.id}`}
                    className={`toc-sheet-link level-${item.level} ${activeHeadingId === item.id ? 'active' : ''}`}
                    onClick={(e) => {
                      e.preventDefault();
                      scrollToHeading(item.id);
                    }}
                  >
                    {item.text}
                  </a>
                ))}
              </nav>
            </div>
          </div>
        )}

        {lightbox && (
          <div className="lightbox" onClick={() => setLightbox(null)}>
            <button
              type="button"
              className="lightbox-close"
              aria-label="关闭大图"
              onClick={() => setLightbox(null)}
            >
              <X size={20} />
            </button>
            <img src={lightbox.src} alt={lightbox.alt || '大图预览'} onClick={(e) => e.stopPropagation()} />
            {lightbox.alt && <div className="lightbox-caption">{lightbox.alt}</div>}
          </div>
        )}
      </div>
    </>
  );
};
