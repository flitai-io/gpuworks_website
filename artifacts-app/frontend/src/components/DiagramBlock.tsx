import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { DiagramKind, DiagramSpec } from '../utils/markdown';
import {
  loadEcharts,
  loadInfographic,
  loadMarkmap,
  parseEchartsOptions,
  registerOinkEchartsThemes,
  renderGraphvizSvg,
  renderMermaidSvg,
  renderPlantUmlSvg,
  usePrefersDark,
} from '../utils/diagramEngines';

const KIND_LABELS: Record<DiagramKind, string> = {
  mermaid: 'Mermaid',
  echarts: 'ECharts',
  markmap: 'Markmap',
  infographic: 'Infographic',
  plantuml: 'PlantUML',
  graphviz: 'Graphviz',
};

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function downloadDataUrl(dataUrl: string, filename: string) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
  }
}

function serializeElementSvg(
  el: Element | null,
  bgColor?: string,
  fallbackDims?: { width: number; height: number },
): { svg: string; width: number; height: number } | null {
  if (!el) return null;
  const svg = (el.tagName.toLowerCase() === 'svg' ? el : el.querySelector('svg')) as SVGSVGElement | null;
  if (!svg) return null;

  let width = fallbackDims?.width || 0;
  let height = fallbackDims?.height || 0;
  const vb = svg.getAttribute('viewBox');
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      width = parts[2];
      height = parts[3];
    }
  }
  if (!width || !height) {
    const rect = svg.getBoundingClientRect();
    width = Math.round(rect.width) || 800;
    height = Math.round(rect.height) || 480;
  }

  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(Math.ceil(width)));
  clone.setAttribute('height', String(Math.ceil(height)));
  clone.style.maxWidth = 'none';
  clone.style.width = `${Math.ceil(width)}px`;
  clone.style.height = `${Math.ceil(height)}px`;
  if (bgColor && !clone.style.backgroundColor) {
    clone.style.backgroundColor = bgColor;
  }
  return {
    svg: new XMLSerializer().serializeToString(clone),
    width: Math.ceil(width),
    height: Math.ceil(height),
  };
}

// ---- SVG Pan/Zoom Modal ----

interface SvgZoomModalProps {
  title: string;
  svg: string;
  width: number;
  height: number;
  inlineSvg?: boolean;
  source: string;
  dark: boolean;
  lightCanvas?: boolean;
  onDownload: () => void;
  onClose: () => void;
}

const SvgZoomModal: React.FC<SvgZoomModalProps> = ({
  title,
  svg,
  width,
  height,
  inlineSvg = false,
  source,
  dark,
  lightCanvas,
  onDownload,
  onClose,
}) => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [scale, setScale] = useState(1);
  const viewRef = useRef({ scale: 1, x: 0, y: 0 });
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<{ active: boolean; x: number; y: number }>({ active: false, x: 0, y: 0 });
  const pinchRef = useRef<{
    active: boolean;
    dist0: number;
    midX0: number;
    midY0: number;
    scale0: number;
    x0: number;
    y0: number;
  }>({ active: false, dist0: 0, midX0: 0, midY0: 0, scale0: 1, x0: 0, y0: 0 });
  const lastTapRef = useRef<number>(0);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [natSize, setNatSize] = useState<{ w: number; h: number }>({ w: width || 800, h: height || 480 });

  useEffect(() => {
    if (inlineSvg) {
      setBlobUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    setBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [svg, inlineSvg]);

  const applyTransform = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const { x, y, scale: s } = viewRef.current;
    el.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    setScale(s);
  }, []);

  const fit = useCallback((w = natSize.w, h = natSize.h) => {
    const vp = viewportRef.current;
    if (!vp || !w || !h) return;
    const rect = vp.getBoundingClientRect();
    const pad = rect.width < 520 ? 20 : 40;
    const s = Math.min(2.5, Math.max(0.15, Math.min((rect.width - pad) / w, (rect.height - pad) / h)));
    viewRef.current = {
      scale: s,
      x: (rect.width - w * s) / 2,
      y: (rect.height - h * s) / 2,
    };
    applyTransform();
  }, [applyTransform, natSize.h, natSize.w]);

  useEffect(() => {
    if (inlineSvg && !showSource) {
      const w = width || 800;
      const h = height || 480;
      setNatSize({ w, h });
      requestAnimationFrame(() => fit(w, h));
    }
  }, [inlineSvg, showSource, width, height, fit]);

  const zoomBy = useCallback(
    (factor: number, cx?: number, cy?: number) => {
      const vp = viewportRef.current;
      if (!vp) return;
      const x0 = cx ?? vp.clientWidth / 2;
      const y0 = cy ?? vp.clientHeight / 2;
      const prev = viewRef.current.scale;
      const next = Math.min(8, Math.max(0.15, prev * factor));
      const ratio = next / prev;
      viewRef.current.x = x0 - ratio * (x0 - viewRef.current.x);
      viewRef.current.y = y0 - ratio * (y0 - viewRef.current.y);
      viewRef.current.scale = next;
      applyTransform();
    },
    [applyTransform],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (!showSource && (e.key === '+' || e.key === '=')) zoomBy(1.25);
      else if (!showSource && (e.key === '-' || e.key === '_')) zoomBy(1 / 1.25);
      else if (!showSource && e.key === '0') fit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fit, onClose, showSource, zoomBy]);

  const copySource = () => {
    navigator.clipboard?.writeText(source).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="diagram-modal-backdrop" onClick={onClose}>
      <div className="diagram-modal" onClick={(e) => e.stopPropagation()}>
        <div className="diagram-modal-head">
          <div className="diagram-modal-title">
            <span className="diagram-kind-badge">{title}</span>
            {!showSource && <span className="diagram-zoom-pct">{Math.round(scale * 100)}%</span>}
          </div>
          <div className="diagram-modal-actions">
            {!showSource && (
              <>
                <button type="button" className="diagram-tool-btn" title="放大 (+)" onClick={() => zoomBy(1.25)}>
                  <ZoomIn size={14} />
                </button>
                <button type="button" className="diagram-tool-btn" title="缩小 (-)" onClick={() => zoomBy(1 / 1.25)}>
                  <ZoomOut size={14} />
                </button>
                <button type="button" className="diagram-tool-btn" title="适应窗口 (0)" onClick={() => fit()}>
                  <RotateCcw size={14} />
                  <span>重置</span>
                </button>
              </>
            )}
            <button
              type="button"
              className={`diagram-tool-btn ${showSource ? 'active' : ''}`}
              onClick={() => setShowSource((v) => !v)}
            >
              <Code2 size={14} />
              <span>{showSource ? '图表' : '源码'}</span>
            </button>
            <button type="button" className="diagram-tool-btn" onClick={copySource}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
            <button type="button" className="diagram-tool-btn" onClick={onDownload}>
              <Download size={14} />
              <span>SVG</span>
            </button>
            <button type="button" className="diagram-tool-btn" aria-label="关闭" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        </div>

        {showSource ? (
          <div className="diagram-modal-source">
            <pre className="code-block"><code>{source}</code></pre>
          </div>
        ) : (
          <div
            ref={viewportRef}
            className={`diagram-modal-viewport ${lightCanvas || !dark ? 'is-light-canvas' : 'is-dark-canvas'}`}
            onDoubleClick={() => fit()}
            onWheel={(e) => {
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - rect.left, e.clientY - rect.top);
            }}
            onPointerDown={(e) => {
              if (e.pointerType === 'mouse' && e.button !== 0) return;
              const vp = e.currentTarget;
              pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
              try {
                vp.setPointerCapture(e.pointerId);
              } catch {
                // ignore
              }

              if (pointersRef.current.size === 1) {
                if (e.pointerType === 'touch') {
                  const now = Date.now();
                  if (now - lastTapRef.current < 280) {
                    lastTapRef.current = 0;
                    fit();
                    return;
                  }
                  lastTapRef.current = now;
                }
                pinchRef.current.active = false;
                dragRef.current = { active: true, x: e.clientX, y: e.clientY };
                vp.classList.add('is-grabbing');
              } else if (pointersRef.current.size === 2) {
                const pts = Array.from(pointersRef.current.values());
                const rect = vp.getBoundingClientRect();
                const dist0 = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                dragRef.current.active = false;
                pinchRef.current = {
                  active: dist0 > 4,
                  dist0: Math.max(dist0, 1),
                  midX0: (pts[0].x + pts[1].x) / 2 - rect.left,
                  midY0: (pts[0].y + pts[1].y) / 2 - rect.top,
                  scale0: viewRef.current.scale,
                  x0: viewRef.current.x,
                  y0: viewRef.current.y,
                };
              }
            }}
            onPointerMove={(e) => {
              if (!pointersRef.current.has(e.pointerId)) return;
              pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

              if (pointersRef.current.size >= 2 && pinchRef.current.active) {
                const pts = Array.from(pointersRef.current.values());
                const rect = e.currentTarget.getBoundingClientRect();
                const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
                const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
                const { dist0, midX0, midY0, scale0, x0, y0 } = pinchRef.current;
                const nextScale = Math.min(8, Math.max(0.15, scale0 * (dist / dist0)));
                const ratio = nextScale / scale0;
                viewRef.current.scale = nextScale;
                viewRef.current.x = midX - ratio * (midX0 - x0);
                viewRef.current.y = midY - ratio * (midY0 - y0);
                applyTransform();
                return;
              }

              if (!dragRef.current.active) return;
              const dx = e.clientX - dragRef.current.x;
              const dy = e.clientY - dragRef.current.y;
              dragRef.current.x = e.clientX;
              dragRef.current.y = e.clientY;
              viewRef.current.x += dx;
              viewRef.current.y += dy;
              applyTransform();
            }}
            onPointerUp={(e) => {
              pointersRef.current.delete(e.pointerId);
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
              if (pointersRef.current.size < 2) {
                pinchRef.current.active = false;
              }
              if (pointersRef.current.size === 1) {
                const remaining = Array.from(pointersRef.current.values())[0];
                dragRef.current = { active: true, x: remaining.x, y: remaining.y };
              } else if (pointersRef.current.size === 0) {
                dragRef.current.active = false;
                e.currentTarget.classList.remove('is-grabbing');
              }
            }}
            onPointerCancel={(e) => {
              pointersRef.current.delete(e.pointerId);
              if (pointersRef.current.size < 2) pinchRef.current.active = false;
              if (pointersRef.current.size === 0) {
                dragRef.current.active = false;
                e.currentTarget.classList.remove('is-grabbing');
              }
            }}
          >
            <div ref={canvasRef} className="diagram-modal-canvas">
              {inlineSvg ? (
                <div
                  className="diagram-modal-inline-svg"
                  style={{ width: `${natSize.w}px`, height: `${natSize.h}px` }}
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              ) : (
                blobUrl && (
                  <img
                    src={blobUrl}
                    alt={title}
                    width={natSize.w}
                    height={natSize.h}
                    draggable={false}
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      const w = img.naturalWidth || width || 800;
                      const h = img.naturalHeight || height || 480;
                      setNatSize({ w, h });
                      fit(w, h);
                    }}
                  />
                )
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

// ---- ECharts Canvas (shared by inline card and fullscreen modal) ----

const EChartsCanvas: React.FC<{
  source: string;
  theme?: string;
  height: string;
  dark: boolean;
  onChartReady?: (instance: any | null) => void;
  onError?: (msg: string | null) => void;
  onLoading?: (loading: boolean) => void;
}> = ({ source, theme, height, dark, onChartReady, onError, onLoading }) => {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    let chart: any = null;
    let ro: ResizeObserver | null = null;

    const mount = async () => {
      onLoading?.(true);
      onError?.(null);
      try {
        const [echarts, rawOptions] = await Promise.all([
          loadEcharts(),
          parseEchartsOptions(source),
        ]);
        if (cancelled || !containerRef.current) return;

        registerOinkEchartsThemes(echarts);
        const resolvedTheme = theme || (dark ? 'dark' : undefined);
        const options = { ...rawOptions };
        if (!theme && dark && options.backgroundColor === undefined) {
          options.backgroundColor = 'transparent';
        }

        chart = echarts.init(containerRef.current, resolvedTheme);
        chart.setOption(options, true);
        onChartReady?.(chart);

        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(() => {
            if (chart && !chart.isDisposed?.()) {
              chart.resize();
            }
          });
          ro.observe(containerRef.current);
        }
      } catch (err: any) {
        if (!cancelled) {
          onChartReady?.(null);
          onError?.(err?.message || 'ECharts 渲染失败');
        }
      } finally {
        if (!cancelled) onLoading?.(false);
      }
    };

    void mount();

    return () => {
      cancelled = true;
      ro?.disconnect();
      onChartReady?.(null);
      if (chart && !chart.isDisposed?.()) {
        chart.dispose();
      }
    };
  }, [source, theme, dark]);

  return <div ref={containerRef} className="echarts-canvas" style={{ height }} />;
};

// ---- Markmap Canvas ----

const MarkmapCanvas: React.FC<{
  source: string;
  height: string;
  dark: boolean;
  fitSignal: number;
  onSvgReady?: (svg: SVGSVGElement | null) => void;
  onError?: (msg: string | null) => void;
  onLoading?: (loading: boolean) => void;
}> = ({ source, height, dark, fitSignal, onSvgReady, onError, onLoading }) => {
  const svgRef = useRef<SVGSVGElement>(null);
  const mapRef = useRef<any>(null);

  useEffect(() => {
    let cancelled = false;
    let map: any = null;
    let ro: ResizeObserver | null = null;

    const mount = async () => {
      onLoading?.(true);
      onError?.(null);
      try {
        const api = await loadMarkmap();
        if (cancelled || !svgRef.current) return;

        const lines = source.split(/\r?\n/);
        const rawIndent = lines.reduce(
          (min, line) => (line.trim() ? Math.min(min, (line.match(/^\s*/) || [''])[0].length) : min),
          Infinity,
        );
        const indent = Number.isFinite(rawIndent) ? rawIndent : 0;
        const content = lines.map((line) => line.slice(indent)).join('\n').trim();

        const parsed = api.parse(content, { plugins: [api.remarkMath] });
        const resolved = api.resolveViewOptions(
          { plugins: [...api.defaultContentPlugins, api.mathContent] },
          parsed.frontmatter?.markmap,
        );

        await document.fonts?.ready;
        if (cancelled || !svgRef.current) return;

        svgRef.current.replaceChildren();
        const canvasCtx = document.createElement('canvas').getContext('2d');
        const options = {
          ...resolved.options,
          colorScheme: dark ? 'dark' : 'light',
          ...(canvasCtx ? { measurer: api.createCanvasMeasurer(canvasCtx) } : {}),
        };
        map = api.Markmap.create(svgRef.current, parsed.root, options);
        mapRef.current = map;
        onSvgReady?.(svgRef.current);

        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(() => {
            if (map && svgRef.current?.getBoundingClientRect().width) {
              map.placed = false;
              map.fit();
            }
          });
          ro.observe(svgRef.current);
        }
      } catch (err: any) {
        if (!cancelled) {
          onError?.(err?.message || 'Markmap 渲染失败');
        }
      } finally {
        if (!cancelled) onLoading?.(false);
      }
    };

    void mount();

    return () => {
      cancelled = true;
      ro?.disconnect();
      mapRef.current = null;
      onSvgReady?.(null);
      map?.destroy?.();
    };
  }, [source, dark]);

  useEffect(() => {
    if (fitSignal > 0 && mapRef.current) {
      mapRef.current.placed = false;
      mapRef.current.fit();
    }
  }, [fitSignal]);

  return (
    <div className="markmap-stage" style={{ height }}>
      <svg ref={svgRef} className="markmap-svg" />
    </div>
  );
};

// ---- Main DiagramBlock Component ----

interface DiagramBlockProps {
  spec: DiagramSpec;
}

export const DiagramBlock: React.FC<DiagramBlockProps> = ({ spec }) => {
  const dark = usePrefersDark();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [svgData, setSvgData] = useState<{ svg: string; width: number; height: number } | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [fitSignal, setFitSignal] = useState(0);

  const echartsRef = useRef<any>(null);
  const infographicHostRef = useRef<HTMLDivElement>(null);
  const markmapSvgRef = useRef<SVGSVGElement | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const label = KIND_LABELS[spec.kind];

  // Render SVG-based diagrams (mermaid, plantuml, graphviz)
  useEffect(() => {
    if (spec.kind !== 'mermaid' && spec.kind !== 'plantuml' && spec.kind !== 'graphviz') {
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    const run = async () => {
      try {
        const res =
          spec.kind === 'mermaid'
            ? await renderMermaidSvg(spec.source, dark)
            : spec.kind === 'plantuml'
              ? await renderPlantUmlSvg(spec.source, dark)
              : await renderGraphvizSvg(spec.source);
        if (!cancelled) {
          setSvgData(res);
          setError(null);
        }
      } catch (err: any) {
        if (!cancelled) {
          setSvgData(null);
          setError(err?.message || `${label} 渲染失败`);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [spec.kind, spec.source, dark, label]);

  // Blob URL for PlantUML & Graphviz safe <img> isolation
  useEffect(() => {
    if ((spec.kind !== 'plantuml' && spec.kind !== 'graphviz') || !svgData?.svg) {
      setBlobUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([svgData.svg], { type: 'image/svg+xml;charset=utf-8' }));
    setBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [spec.kind, svgData]);

  // Render AntV Infographic
  useEffect(() => {
    if (spec.kind !== 'infographic') return;
    let cancelled = false;
    let instance: any = null;
    setLoading(true);
    setError(null);

    const run = async () => {
      try {
        const api = await loadInfographic();
        if (cancelled || !infographicHostRef.current) return;
        const host = infographicHostRef.current;
        host.replaceChildren();
        host.style.backgroundColor = '';

        instance = new api.Infographic({
          container: host,
          width: '100%',
          height: spec.attrs.height || 'auto',
        });
        instance.on?.('rendered', (ev: any) => {
          if (cancelled || !infographicHostRef.current) return;
          const bg = ev?.node?.style?.backgroundColor || '#ffffff';
          infographicHostRef.current.style.backgroundColor = bg;
          const serialized = serializeElementSvg(ev?.node || infographicHostRef.current, bg);
          if (serialized) {
            setSvgData(serialized);
          }
        });
        instance.render(spec.source.trim());
      } catch (err: any) {
        if (!cancelled) {
          setError(err?.message || 'Infographic 渲染失败');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void run();
    return () => {
      cancelled = true;
      instance?.destroy?.();
    };
  }, [spec.kind, spec.source, spec.attrs.height]);

  const copySource = () => {
    navigator.clipboard?.writeText(spec.source).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  const handleDownload = () => {
    const baseName = `${spec.kind}-${spec.id}`;
    if (spec.kind === 'echarts') {
      const chart = echartsRef.current;
      if (!chart || chart.isDisposed?.()) return;
      const dataUrl = chart.getDataURL({
        type: 'png',
        pixelRatio: 2,
        backgroundColor: dark ? '#1c222d' : '#ffffff',
      });
      downloadDataUrl(dataUrl, `${baseName}.png`);
      return;
    }
    if (spec.kind === 'markmap') {
      const serialized = serializeElementSvg(markmapSvgRef.current, dark ? '#1c222d' : '#ffffff');
      if (serialized) {
        triggerDownload(new Blob([serialized.svg], { type: 'image/svg+xml;charset=utf-8' }), `${baseName}.svg`);
      }
      return;
    }
    if (spec.kind === 'infographic') {
      const serialized =
        svgData || serializeElementSvg(infographicHostRef.current, '#ffffff');
      if (serialized) {
        triggerDownload(new Blob([serialized.svg], { type: 'image/svg+xml;charset=utf-8' }), `${baseName}.svg`);
      }
      return;
    }
    if (spec.kind === 'mermaid' && stageRef.current) {
      const serialized = serializeElementSvg(stageRef.current, dark ? '#1c222d' : '#ffffff', svgData || undefined);
      if (serialized) {
        triggerDownload(new Blob([serialized.svg], { type: 'image/svg+xml;charset=utf-8' }), `${baseName}.svg`);
        return;
      }
    }
    if (svgData?.svg) {
      triggerDownload(new Blob([svgData.svg], { type: 'image/svg+xml;charset=utf-8' }), `${baseName}.svg`);
    }
  };

  const canExpand =
    !error &&
    ((spec.kind === 'echarts' && !loading) ||
      (spec.kind === 'markmap' && !loading) ||
      Boolean(svgData?.svg));

  const getExpandSvg = (): { svg: string; width: number; height: number } | null => {
    if (spec.kind === 'infographic') {
      return svgData || serializeElementSvg(infographicHostRef.current, '#ffffff');
    }
    if (spec.kind === 'mermaid' && stageRef.current) {
      return serializeElementSvg(stageRef.current, dark ? '#1c222d' : '#ffffff', svgData || undefined) || svgData;
    }
    return svgData;
  };

  const expandSvg = expanded && spec.kind !== 'echarts' && spec.kind !== 'markmap' ? getExpandSvg() : null;

  return (
    <figure className={`diagram-card diagram-kind-${spec.kind} ${error ? 'has-error' : ''}`}>
      <div className="diagram-toolbar">
        <div className="diagram-toolbar-left">
          <span className="diagram-kind-badge">{label}</span>
          {loading && (
            <span className="diagram-loading-pill">
              <Loader2 size={12} className="spin" />
              <span>渲染中…</span>
            </span>
          )}
        </div>
        <div className="diagram-toolbar-right">
          {spec.kind === 'markmap' && !error && (
            <button
              type="button"
              className="diagram-tool-btn"
              title="适配画布"
              onClick={() => setFitSignal((n) => n + 1)}
            >
              <Minimize2 size={13} />
              <span>适配</span>
            </button>
          )}
          {canExpand && (
            <button
              type="button"
              className="diagram-tool-btn"
              title="放大查看"
              onClick={() => setExpanded(true)}
            >
              <Maximize2 size={13} />
              <span>放大</span>
            </button>
          )}
          <button
            type="button"
            className={`diagram-tool-btn ${showSource ? 'active' : ''}`}
            title="查看/隐藏源码"
            onClick={() => setShowSource((v) => !v)}
          >
            <Code2 size={13} />
            <span>源码</span>
          </button>
          <button type="button" className="diagram-tool-btn" title="复制源码" onClick={copySource}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          {!error && !loading && (
            <button
              type="button"
              className="diagram-tool-btn"
              title={spec.kind === 'echarts' ? '下载 PNG' : '下载 SVG'}
              onClick={handleDownload}
            >
              <Download size={13} />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="diagram-error-banner" role="alert">
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {!error && (
        <div className="diagram-body">
          {spec.kind === 'mermaid' && svgData && (
            <div
              ref={stageRef}
              className="diagram-svg-stage is-clickable"
              title="点击放大并支持拖拽缩放"
              onClick={() => setExpanded(true)}
              dangerouslySetInnerHTML={{ __html: svgData.svg }}
            />
          )}

          {(spec.kind === 'plantuml' || spec.kind === 'graphviz') && blobUrl && (
            <div
              className={`diagram-svg-stage is-clickable ${spec.kind === 'graphviz' ? 'is-light-canvas' : ''}`}
              title="点击放大并支持拖拽缩放"
              onClick={() => setExpanded(true)}
            >
              <img src={blobUrl} alt={label} className="diagram-svg-img" />
            </div>
          )}

          {spec.kind === 'echarts' && (
            <EChartsCanvas
              source={spec.source}
              theme={spec.attrs.theme}
              height={spec.attrs.height || '400px'}
              dark={dark}
              onChartReady={(inst) => {
                echartsRef.current = inst;
              }}
              onError={setError}
              onLoading={setLoading}
            />
          )}

          {spec.kind === 'markmap' && (
            <MarkmapCanvas
              source={spec.source}
              height={spec.attrs.height || '420px'}
              dark={dark}
              fitSignal={fitSignal}
              onSvgReady={(svg) => {
                markmapSvgRef.current = svg;
              }}
              onError={setError}
              onLoading={setLoading}
            />
          )}

          {spec.kind === 'infographic' && (
            <div
              ref={infographicHostRef}
              className="infographic-stage"
              style={spec.attrs.height && spec.attrs.height !== 'auto' ? { height: spec.attrs.height } : undefined}
            />
          )}
        </div>
      )}

      {(showSource || Boolean(error)) && (
        <div className="diagram-source-panel">
          <pre className="code-block">
            <code>{spec.source}</code>
          </pre>
        </div>
      )}

      {expanded && expandSvg && createPortal(
        <SvgZoomModal
          title={label}
          svg={expandSvg.svg}
          width={expandSvg.width}
          height={expandSvg.height}
          inlineSvg={spec.kind === 'mermaid' || spec.kind === 'infographic'}
          source={spec.source}
          dark={dark}
          lightCanvas={spec.kind === 'graphviz' || spec.kind === 'infographic'}
          onDownload={handleDownload}
          onClose={() => setExpanded(false)}
        />,
        document.body,
      )}

      {expanded && (spec.kind === 'echarts' || spec.kind === 'markmap') && createPortal(
        <InteractiveChartModal
          spec={spec}
          label={label}
          dark={dark}
          onDownload={handleDownload}
          onClose={() => setExpanded(false)}
        />,
        document.body,
      )}
    </figure>
  );
};

// ---- Interactive Fullscreen Modal for ECharts / Markmap ----

const InteractiveChartModal: React.FC<{
  spec: DiagramSpec;
  label: string;
  dark: boolean;
  onDownload: () => void;
  onClose: () => void;
}> = ({ spec, label, dark, onDownload, onClose }) => {
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fitSignal, setFitSignal] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const copySource = () => {
    navigator.clipboard?.writeText(spec.source).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="diagram-modal-backdrop" onClick={onClose}>
      <div className="diagram-modal" onClick={(e) => e.stopPropagation()}>
        <div className="diagram-modal-head">
          <div className="diagram-modal-title">
            <span className="diagram-kind-badge">{label}</span>
          </div>
          <div className="diagram-modal-actions">
            {spec.kind === 'markmap' && !showSource && (
              <button type="button" className="diagram-tool-btn" onClick={() => setFitSignal((n) => n + 1)}>
                <Minimize2 size={14} />
                <span>适配</span>
              </button>
            )}
            <button
              type="button"
              className={`diagram-tool-btn ${showSource ? 'active' : ''}`}
              onClick={() => setShowSource((v) => !v)}
            >
              <Code2 size={14} />
              <span>{showSource ? '图表' : '源码'}</span>
            </button>
            <button type="button" className="diagram-tool-btn" onClick={copySource}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
            <button type="button" className="diagram-tool-btn" onClick={onDownload}>
              <Download size={14} />
              <span>{spec.kind === 'echarts' ? 'PNG' : 'SVG'}</span>
            </button>
            <button type="button" className="diagram-tool-btn" aria-label="关闭" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        </div>
        {showSource ? (
          <div className="diagram-modal-source">
            <pre className="code-block"><code>{spec.source}</code></pre>
          </div>
        ) : (
          <div className="diagram-modal-interactive">
            {spec.kind === 'echarts' && (
              <EChartsCanvas
                source={spec.source}
                theme={spec.attrs.theme}
                height="calc(84vh - 80px)"
                dark={dark}
              />
            )}
            {spec.kind === 'markmap' && (
              <MarkmapCanvas
                source={spec.source}
                height="calc(84vh - 80px)"
                dark={dark}
                fitSignal={fitSignal}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
};
