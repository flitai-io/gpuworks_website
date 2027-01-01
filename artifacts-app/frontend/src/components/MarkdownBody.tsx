import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DiagramSpec, RenderedMarkdown } from '../utils/markdown';
import { loadKatex } from '../utils/diagramEngines';
import { DiagramBlock } from './DiagramBlock';

interface MarkdownBodyProps {
  rendered: RenderedMarkdown;
  className?: string;
  onClick?: (e: React.MouseEvent<HTMLDivElement>) => void;
}

interface PortalMount {
  spec: DiagramSpec;
  container: HTMLElement;
}

/**
 * Renders sanitized Markdown HTML and hydrates interactive diagrams (Mermaid, ECharts,
 * Markmap, Infographic, PlantUML, Graphviz) via React portals plus lazy KaTeX math.
 * Also enhances tables with horizontal-scroll fade wrappers and code blocks with copy buttons.
 */
export const MarkdownBody: React.FC<MarkdownBodyProps> = ({ rendered, className, onClick }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [mounts, setMounts] = useState<PortalMount[]>([]);

  // Update raw HTML imperatively, enhance tables & code blocks, and locate diagram portal slots
  // so React doesn't clobber portal DOM children on unrelated re-renders.
  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    el.innerHTML = rendered.html;

    // Wrap tables in a scroll container so wide tables scroll independently with edge fade cues.
    el.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
      if (table.closest('.md-table-wrap')) return;
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      const scroller = document.createElement('div');
      scroller.className = 'md-table-scroll';
      table.parentNode?.insertBefore(wrap, table);
      scroller.appendChild(table);
      wrap.appendChild(scroller);
    });

    // Wrap fenced code blocks with a lightweight copy button.
    el.querySelectorAll<HTMLPreElement>('pre.code-block').forEach((pre) => {
      if (pre.closest('.md-code-wrap') || pre.closest('.diagram-card')) return;
      const wrap = document.createElement('div');
      wrap.className = 'md-code-wrap';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'md-code-copy-btn';
      btn.textContent = '复制';
      btn.setAttribute('aria-label', '复制代码');
      pre.parentNode?.insertBefore(wrap, pre);
      wrap.appendChild(btn);
      wrap.appendChild(pre);
    });

    if (rendered.diagrams.length === 0) {
      setMounts([]);
      return;
    }

    const byId = new Map(rendered.diagrams.map((d) => [d.id, d]));
    const found: PortalMount[] = [];
    el.querySelectorAll<HTMLElement>('[data-diagram-id]').forEach((slot) => {
      const id = slot.getAttribute('data-diagram-id');
      const spec = id ? byId.get(id) : undefined;
      if (spec) {
        found.push({ spec, container: slot });
      }
    });
    setMounts(found);
  }, [rendered.html, rendered.diagrams]);

  // Track table horizontal scrollability so mobile readers get clear visual cues.
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const scrollers = Array.from(el.querySelectorAll<HTMLElement>('.md-table-scroll'));
    if (scrollers.length === 0) return;

    const updateOne = (scroller: HTMLElement) => {
      const wrap = scroller.parentElement;
      if (!wrap) return;
      const overflow = scroller.scrollWidth > scroller.clientWidth + 2;
      wrap.classList.toggle('is-scrollable', overflow);
      wrap.classList.toggle('can-scroll-left', overflow && scroller.scrollLeft > 4);
      wrap.classList.toggle(
        'can-scroll-right',
        overflow && scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 4,
      );
    };

    const handlers: Array<{ el: HTMLElement; fn: () => void }> = [];
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          updateOne(entry.target as HTMLElement);
        }
      });
    }

    for (const s of scrollers) {
      updateOne(s);
      const fn = () => updateOne(s);
      s.addEventListener('scroll', fn, { passive: true });
      handlers.push({ el: s, fn });
      ro?.observe(s);
    }

    return () => {
      for (const { el: s, fn } of handlers) {
        s.removeEventListener('scroll', fn);
      }
      ro?.disconnect();
    };
  }, [rendered.html]);

  // Lazy-load KaTeX only when the document contains math expressions.
  useEffect(() => {
    const el = hostRef.current;
    if (!el || rendered.math.length === 0) return;

    let cancelled = false;
    const byId = new Map(rendered.math.map((m) => [m.id, m]));

    void loadKatex()
      .then((katexMod) => {
        if (cancelled || !hostRef.current) return;
        const katex = katexMod.default || katexMod;
        hostRef.current.querySelectorAll<HTMLElement>('[data-math-id]').forEach((node) => {
          const id = node.getAttribute('data-math-id');
          const spec = id ? byId.get(id) : undefined;
          if (!spec) return;
          try {
            katex.render(spec.tex, node, {
              displayMode: spec.display,
              throwOnError: false,
              strict: 'ignore',
              trust: false,
            });
          } catch {
            node.textContent = spec.tex;
          }
        });
      })
      .catch(() => {
        if (cancelled || !hostRef.current) return;
        hostRef.current.querySelectorAll<HTMLElement>('[data-math-id]').forEach((node) => {
          const id = node.getAttribute('data-math-id');
          const spec = id ? byId.get(id) : undefined;
          if (spec) node.textContent = spec.tex;
        });
      });

    return () => {
      cancelled = true;
    };
  }, [rendered.html, rendered.math]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest('.md-code-copy-btn') as HTMLButtonElement | null;
    if (copyBtn) {
      e.preventDefault();
      e.stopPropagation();
      const codeEl = copyBtn.parentElement?.querySelector('pre.code-block code');
      const text = codeEl?.textContent || '';
      if (text && navigator.clipboard) {
        void navigator.clipboard.writeText(text).then(() => {
          copyBtn.textContent = '已复制';
          copyBtn.classList.add('is-copied');
          window.setTimeout(() => {
            copyBtn.textContent = '复制';
            copyBtn.classList.remove('is-copied');
          }, 1500);
        });
      }
      return;
    }
    onClick?.(e);
  };

  return (
    <>
      <div ref={hostRef} className={`md-body ${className || ''}`.trim()} onClick={handleClick} />
      {mounts.map(({ spec, container }) =>
        createPortal(<DiagramBlock key={spec.id} spec={spec} />, container, spec.id),
      )}
    </>
  );
};
