import { useEffect, useState } from 'react';

const VENDOR_BASE = '/artifacts/vendor';
const LOAD_TIMEOUT_MS = 20000;

declare global {
  interface Window {
    mermaid?: any;
    echarts?: any;
    AntVInfographic?: any;
    Viz?: {
      instance: () => Promise<{
        renderString: (src: string, options?: { format?: string; engine?: string }) => string;
      }>;
    };
    OinkEchartsFunctions?: Record<string, (...args: any[]) => any>;
    OinkEchartsThemes?: Record<string, Record<string, any>>;
    PLANTUML_STDLIB_LOADER?: (name: string, ok: () => void, fail: (msg: string) => void) => boolean;
    PLANTUML_FILE_LOADER?: (name: string, from: string, ok: () => void, fail: (msg: string) => void) => void;
  }
}

const scriptCache = new Map<string, Promise<void>>();

function loadScript(src: string, isReady: () => boolean): Promise<void> {
  if (isReady()) return Promise.resolve();
  const existing = scriptCache.get(src);
  if (existing) return existing;

  const p = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    const timer = window.setTimeout(() => {
      script.remove();
      scriptCache.delete(src);
      reject(new Error(`加载超时: ${src}`));
    }, LOAD_TIMEOUT_MS);

    script.onload = () => {
      window.clearTimeout(timer);
      if (isReady()) {
        resolve();
      } else {
        scriptCache.delete(src);
        reject(new Error(`脚本未正确初始化: ${src}`));
      }
    };
    script.onerror = () => {
      window.clearTimeout(timer);
      scriptCache.delete(src);
      reject(new Error(`加载失败: ${src}`));
    };
    document.head.appendChild(script);
  });

  scriptCache.set(src, p);
  return p;
}

export async function loadMermaid(): Promise<any> {
  await loadScript(`${VENDOR_BASE}/mermaid/mermaid.min.js`, () => Boolean(window.mermaid));
  return window.mermaid;
}

export async function loadEcharts(): Promise<any> {
  await loadScript(`${VENDOR_BASE}/echarts/echarts.min.js`, () => Boolean(window.echarts));
  return window.echarts;
}

let infographicFontsRegistered = false;

export async function loadInfographic(): Promise<any> {
  await loadScript(`${VENDOR_BASE}/infographic/infographic.min.js`, () => Boolean(window.AntVInfographic));
  if (!infographicFontsRegistered && window.AntVInfographic) {
    [
      'Alibaba PuHuiTi',
      'Source Han Sans',
      'Source Han Serif',
      'LXGW WenKai',
      '851tegakizatsu',
    ].forEach((fontFamily) => {
      window.AntVInfographic.registerFont({
        fontFamily,
        baseUrl: '',
        fontWeight: {},
      });
    });
    window.AntVInfographic.setDefaultFont('sans-serif');
    infographicFontsRegistered = true;
  }
  return window.AntVInfographic;
}

let markmapPromise: Promise<any> | null = null;
export function loadMarkmap(): Promise<any> {
  if (!markmapPromise) {
    const url = `${VENDOR_BASE}/markmap/markmap.js`;
    markmapPromise = import(/* @vite-ignore */ url).catch((err) => {
      markmapPromise = null;
      throw err;
    });
  }
  return markmapPromise;
}

let vizInstancePromise: Promise<any> | null = null;
export async function loadViz(): Promise<any> {
  await loadScript(`${VENDOR_BASE}/plantuml/viz-global.js`, () => Boolean(window.Viz));
  if (!vizInstancePromise) {
    vizInstancePromise = window.Viz!.instance().catch((err) => {
      vizInstancePromise = null;
      throw err;
    });
  }
  return vizInstancePromise;
}

let plantumlPromise: Promise<any> | null = null;
let plantumlDepError: Error | null = null;
export async function loadPlantUml(): Promise<any> {
  await loadScript(`${VENDOR_BASE}/plantuml/viz-global.js`, () => Boolean(window.Viz));
  if (!plantumlPromise) {
    const url = `${VENDOR_BASE}/plantuml/plantuml.js`;
    plantumlPromise = import(/* @vite-ignore */ url)
      .then((api) => {
        window.PLANTUML_STDLIB_LOADER = (name, _ok, fail) => {
          plantumlDepError = new Error(`PlantUML 离线包未内置资源: ${name}`);
          fail(plantumlDepError.message);
          return true;
        };
        window.PLANTUML_FILE_LOADER = (name, _from, _ok, fail) => {
          plantumlDepError = new Error(`PlantUML 不支持外部 include: ${name}`);
          fail(plantumlDepError.message);
        };
        return api;
      })
      .catch((err) => {
        plantumlPromise = null;
        throw err;
      });
  }
  return plantumlPromise;
}

let yamlPromise: Promise<typeof import('js-yaml')> | null = null;
export function loadYaml(): Promise<typeof import('js-yaml')> {
  if (!yamlPromise) {
    yamlPromise = import('js-yaml');
  }
  return yamlPromise;
}

let katexPromise: Promise<typeof import('katex')> | null = null;
export function loadKatex(): Promise<typeof import('katex')> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([mod]) => mod);
  }
  return katexPromise;
}

// ---- Serialized SVG renderers + LRU cache ----

const SVG_CACHE_MAX = 80;
const svgCache = new Map<string, { svg: string; width: number; height: number }>();

function cacheGet(key: string) {
  const hit = svgCache.get(key);
  if (hit) {
    svgCache.delete(key);
    svgCache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, val: { svg: string; width: number; height: number }) {
  if (svgCache.has(key)) svgCache.delete(key);
  svgCache.set(key, val);
  if (svgCache.size > SVG_CACHE_MAX) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
}

function measureSvg(svgMarkup: string): { width: number; height: number } {
  try {
    const parsed = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
    const svg = parsed.querySelector('svg');
    if (svg) {
      const vb = svg.getAttribute('viewBox');
      if (vb) {
        const parts = vb.trim().split(/[\s,]+/).map(Number);
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
          return { width: parts[2], height: parts[3] };
        }
      }
      const w = parseFloat(svg.getAttribute('width') || '');
      const h = parseFloat(svg.getAttribute('height') || '');
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  } catch {
    // ignore
  }
  return { width: 800, height: 480 };
}

let mermaidQueue: Promise<any> = Promise.resolve();
let mermaidSeq = 0;

/**
 * Render Mermaid source serially (matching oink-1.9 defaults) with an in-memory LRU cache.
 */
export function renderMermaidSvg(
  source: string,
  dark: boolean,
): Promise<{ svg: string; width: number; height: number }> {
  const key = `mermaid:${dark ? 'dark' : 'light'}:${source}`;
  const cached = cacheGet(key);
  if (cached) return Promise.resolve(cached);

  const job = mermaidQueue.then(async () => {
    const cachedAgain = cacheGet(key);
    if (cachedAgain) return cachedAgain;

    const api = await loadMermaid();
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      layout: 'dagre',
      look: 'classic',
      theme: dark ? 'dark' : 'default',
      fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      themeVariables: dark ? { edgeLabelBackground: '#242b38' } : undefined,
      flowchart: {
        useMaxWidth: true,
        htmlLabels: true,
      },
      sequence: {
        useMaxWidth: true,
      },
    });

    const id = `gw-mermaid-${++mermaidSeq}`;
    try {
      const output = await api.render(id, source);
      if (!output?.svg) throw new Error('Mermaid 未返回 SVG');
      const dims = measureSvg(output.svg);
      const result = { svg: output.svg, ...dims };
      cacheSet(key, result);
      return result;
    } finally {
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
    }
  });

  mermaidQueue = job.catch(() => undefined);
  return job;
}

let plantumlQueue: Promise<any> = Promise.resolve();

export function renderPlantUmlSvg(
  source: string,
  dark: boolean,
): Promise<{ svg: string; width: number; height: number }> {
  const key = `plantuml:${dark ? 'dark' : 'light'}:${source}`;
  const cached = cacheGet(key);
  if (cached) return Promise.resolve(cached);

  const job = plantumlQueue.then(async () => {
    const cachedAgain = cacheGet(key);
    if (cachedAgain) return cachedAgain;

    const api = await loadPlantUml();
    plantumlDepError = null;
    const input = /^\s*@start\w+/m.test(source) ? source : `@startuml\n${source}\n@enduml`;

    const svg: string = await new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new Error('PlantUML 渲染超时'));
      }, 15000);
      try {
        api.renderToString(
          input.split(/\r\n|\r|\n/),
          (value: string) => {
            window.clearTimeout(timer);
            if (plantumlDepError) reject(plantumlDepError);
            else resolve(value);
          },
          (err: any) => {
            window.clearTimeout(timer);
            reject(new Error(String(err || 'PlantUML 语法错误')));
          },
          { dark },
        );
      } catch (err) {
        window.clearTimeout(timer);
        reject(err);
      }
    });

    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
    if (parsed.documentElement.localName !== 'svg' || parsed.querySelector('parsererror')) {
      throw new Error('PlantUML 返回了无效的 SVG');
    }
    const dims = measureSvg(svg);
    const result = { svg, ...dims };
    cacheSet(key, result);
    return result;
  });

  plantumlQueue = job.catch(() => undefined);
  return job;
}

export async function renderGraphvizSvg(
  source: string,
): Promise<{ svg: string; width: number; height: number }> {
  const key = `graphviz:${source}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const viz = await loadViz();
  const raw = viz.renderString(source, { format: 'svg' });
  const start = raw.indexOf('<svg');
  const svg = start >= 0 ? raw.slice(start) : raw;
  const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
  if (parsed.documentElement.localName !== 'svg' || parsed.querySelector('parsererror')) {
    throw new Error('Graphviz 返回了无效的 SVG');
  }
  const dims = measureSvg(svg);
  const result = { svg, ...dims };
  cacheSet(key, result);
  return result;
}

/**
 * Parse ECharts YAML or JSON options and resolve oink-style `"$fn:<name>"` bridges.
 */
export async function parseEchartsOptions(source: string): Promise<Record<string, any>> {
  const yaml = await loadYaml();
  const parsed = yaml.load(source);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ECharts 配置必须是有效的 YAML 或 JSON 对象');
  }
  return resolveOinkFunctions(parsed);
}

function resolveOinkFunctions(value: any): any {
  if (typeof value === 'string' && value.startsWith('$fn:')) {
    return (window.OinkEchartsFunctions || {})[value.slice(4)];
  }
  if (Array.isArray(value)) return value.map(resolveOinkFunctions);
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveOinkFunctions(v);
    }
    return out;
  }
  return value;
}

export function registerOinkEchartsThemes(echarts: any): void {
  const themes = window.OinkEchartsThemes;
  if (!themes || typeof themes !== 'object') return;
  for (const [name, theme] of Object.entries(themes)) {
    if (theme && typeof theme === 'object') {
      echarts.registerTheme(name, theme);
    }
  }
}

export function usePrefersDark(): boolean {
  const [dark, setDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setDark(e.matches);
    setDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return dark;
}
