import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DiagramSpec, RenderedMarkdown } from '../utils/markdown';
import { loadKatex } from '../utils/diagramEngines';
import { DiagramBlock } from './DiagramBlock';

interface MarkdownBodyProps {
  rendered: RenderedMarkdown;
  onClick?: (e: React.MouseEvent<HTMLDivElement>) => void;
}

interface PortalMount {
  spec: DiagramSpec;
  container: HTMLElement;
}

/**
 * Renders sanitized Markdown HTML and hydrates interactive diagrams (Mermaid, ECharts,
 * Markmap, Infographic, PlantUML, Graphviz) via React portals plus lazy KaTeX math.
 */
export const MarkdownBody: React.FC<MarkdownBodyProps> = ({ rendered, onClick }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [mounts, setMounts] = useState<PortalMount[]>([]);

  // Update raw HTML imperatively and immediately locate diagram portal slots
  // so React doesn't clobber portal DOM children on unrelated re-renders.
  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    el.innerHTML = rendered.html;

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

  return (
    <>
      <div ref={hostRef} className="md-body" onClick={onClick} />
      {mounts.map(({ spec, container }) =>
        createPortal(<DiagramBlock key={spec.id} spec={spec} />, container, spec.id),
      )}
    </>
  );
};
