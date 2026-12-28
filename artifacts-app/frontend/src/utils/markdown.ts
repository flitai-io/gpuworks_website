import { Marked, Renderer, type TokenizerAndRendererExtension } from 'marked';
import DOMPurify from 'dompurify';
import hljs from './hljs';
import { browseUrl, dirname, normalizePosixPath, rawUrl } from './format';
import type { MetaInfo, PendingAttachment } from '../api';

export interface Frontmatter {
  title?: string;
  status?: string;
  summary?: string;
  outcome?: string;
  created?: string;
  updated?: string;
  [key: string]: string | undefined;
}

export interface TocItem {
  level: number;
  text: string;
  id: string;
}

export type DiagramKind =
  | 'mermaid'
  | 'echarts'
  | 'markmap'
  | 'infographic'
  | 'plantuml'
  | 'graphviz';

export interface DiagramAttrs {
  height?: string;
  theme?: string;
  full?: boolean;
}

export interface DiagramSpec {
  id: string;
  kind: DiagramKind;
  source: string;
  attrs: DiagramAttrs;
}

export interface MathSpec {
  id: string;
  tex: string;
  display: boolean;
}

export interface RenderedMarkdown {
  frontmatter: Frontmatter;
  html: string;
  toc: TocItem[];
  diagrams: DiagramSpec[];
  math: MathSpec[];
}

const DIAGRAM_LANG_MAP: Record<string, DiagramKind> = {
  mermaid: 'mermaid',
  echarts: 'echarts',
  markmap: 'markmap',
  infographic: 'infographic',
  plantuml: 'plantuml',
  puml: 'plantuml',
  graphviz: 'graphviz',
  dot: 'graphviz',
};

const MATH_LANGS = new Set(['math', 'latex', 'tex', 'katex']);

const CALLOUT_LABELS: Record<string, string> = {
  note: '说明',
  tip: '提示',
  important: '重要',
  warning: '注意',
  caution: '警告',
  success: '成功',
  danger: '危险',
  question: '问题',
  example: '示例',
  quote: '引用',
  details: '详情',
};

const SAFE_CSS_LENGTH = /^(?:auto|\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%))$/i;
const SAFE_THEME_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Parse a fenced code info string supporting oink-style brace attributes, e.g.:
 *   `echarts {height="380px" theme="dark" full=true}`
 *   `infographic {height="220px"}`
 *   `mermaid`
 */
export function parseFenceInfo(rawLang: string): { language: string; attrs: DiagramAttrs } {
  const trimmed = (rawLang || '').trim();
  if (!trimmed) return { language: '', attrs: {} };

  const match = trimmed.match(/^([^\s{]+)([\s\S]*)$/);
  const language = (match ? match[1] : trimmed).toLowerCase();
  const rest = (match ? match[2] : '').trim();
  const attrs: DiagramAttrs = {};

  if (!rest) return { language, attrs };

  const attrBody = rest.startsWith('{') && rest.endsWith('}') ? rest.slice(1, -1) : rest;
  const pairRe = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g;
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(attrBody)) !== null) {
    const key = m[1].toLowerCase();
    const val = (m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (key === 'height') {
      const normalized = /^\d+(?:\.\d+)?$/.test(val) ? `${val}px` : val;
      if (SAFE_CSS_LENGTH.test(normalized)) {
        attrs.height = normalized;
      }
    } else if (key === 'theme') {
      if (SAFE_THEME_NAME.test(val)) {
        attrs.theme = val;
      }
    } else if (key === 'full') {
      attrs.full = val.toLowerCase() === 'true';
    }
  }
  return { language, attrs };
}

export function splitFrontmatter(markdown: string): { frontmatter: Frontmatter; body: string } {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: {}, body: normalized };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { frontmatter: {}, body: normalized };
  }
  const block = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, '');
  const fm: Frontmatter = {};
  for (const line of block.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let val = line.slice(colon + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) fm[key] = val;
  }
  return { frontmatter: fm, body };
}

function isExternalOrSpecial(href: string): boolean {
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/|#)/.test(href);
}

/**
 * Resolve an image `src` inside a markdown file located at `docPath` (repo-relative).
 * Supports pending unsaved attachments (instant live preview before MR) and repo raw files.
 */
export function resolveImageSrc(
  rawSrc: string,
  docPath: string,
  pendingMap?: Map<string, PendingAttachment>,
): string {
  const src = rawSrc.trim();
  if (!src) return '';
  if (isExternalOrSpecial(src)) return src;

  let decoded = src;
  try {
    decoded = decodeURIComponent(src);
  } catch {
    // keep raw
  }

  let resolved: string;
  if (decoded.startsWith('/artifacts/raw/') || decoded.startsWith('/artifacts/f/')) {
    return src;
  }
  if (decoded.startsWith('/')) {
    resolved = normalizePosixPath(decoded.slice(1));
  } else {
    const baseDir = dirname(docPath);
    resolved = normalizePosixPath(baseDir ? `${baseDir}/${decoded}` : decoded);
  }

  if (resolved.startsWith('..')) {
    return src;
  }

  if (pendingMap) {
    const hit = pendingMap.get(resolved) || pendingMap.get(decoded);
    if (hit) return hit.previewUrl;
  }

  return rawUrl(resolved);
}

/**
 * Resolve a markdown link `href` inside `docPath`.
 * Returns { href, internalPath?, external }.
 */
export function resolveMarkdownHref(
  rawHref: string,
  docPath: string,
  meta?: MetaInfo | null,
): { href: string; internalPath?: string; external?: boolean } {
  const t = rawHref.trim();
  if (!t || t.startsWith('#')) return { href: t };
  if (isExternalOrSpecial(t)) return { href: t, external: true };

  let pathPart = t;
  let hash = '';
  const hashIdx = t.indexOf('#');
  if (hashIdx >= 0) {
    pathPart = t.slice(0, hashIdx);
    hash = t.slice(hashIdx);
  }
  if (!pathPart) return { href: hash };

  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    // keep raw
  }

  // Resolve against "artifacts/<dir>" so links escaping to "../docs/..." or "../internal/..." are detected.
  const baseDir = dirname(docPath);
  const fullRepoPath = decoded.startsWith('/')
    ? normalizePosixPath(decoded.slice(1))
    : normalizePosixPath(baseDir ? `artifacts/${baseDir}/${decoded}` : `artifacts/${decoded}`);

  if (fullRepoPath === 'artifacts') {
    return { href: browseUrl('') + hash, internalPath: '' };
  }
  if (fullRepoPath.startsWith('artifacts/')) {
    const rel = fullRepoPath.slice('artifacts/'.length).replace(/\/+$/, '');
    return { href: browseUrl(rel) + hash, internalPath: rel };
  }
  if (fullRepoPath.startsWith('docs/')) {
    let p = fullRepoPath.slice('docs/'.length).replace(/\.md$/i, '');
    if (p === '' || p.toLowerCase() === 'readme') return { href: `/docs/${hash}`, external: true };
    if (!p.endsWith('/')) p += '/';
    return { href: `/docs/${p}${hash}`, external: true };
  }
  if (meta?.gitlab_url && meta?.main_project && !fullRepoPath.startsWith('..')) {
    return {
      href: `${meta.gitlab_url}/${meta.main_project}/-/blob/${meta.branch || 'master'}/${fullRepoPath}${hash}`,
      external: true,
    };
  }
  return { href: t, external: true };
}

function slugify(text: string, seen: Map<string, number>): string {
  const plain = text
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-');
  const base = plain || 'section';
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

export function renderMarkdown(
  markdown: string,
  docPath: string,
  options?: {
    meta?: MetaInfo | null;
    pendingAttachments?: PendingAttachment[];
  },
): RenderedMarkdown {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const toc: TocItem[] = [];
  const seenIds = new Map<string, number>();
  const diagrams: DiagramSpec[] = [];
  const math: MathSpec[] = [];

  const addMath = (tex: string, display: boolean): string => {
    const id = `math-${math.length}`;
    math.push({ id, tex: tex.trim(), display });
    return display
      ? `<div class="md-math-block" data-math-id="${id}"></div>\n`
      : `<span class="md-math-inline" data-math-id="${id}"></span>`;
  };

  const pendingMap = new Map<string, PendingAttachment>();
  if (options?.pendingAttachments) {
    for (const att of options.pendingAttachments) {
      pendingMap.set(att.repoPath, att);
      pendingMap.set(att.relPath, att);
    }
  }

  const renderer = new Renderer();

  renderer.heading = function ({ tokens, depth }) {
    const inner = this.parser.parseInline(tokens);
    const plain = inner.replace(/<[^>]+>/g, '').trim();
    const id = slugify(plain, seenIds);
    if (depth >= 1 && depth <= 3) {
      toc.push({ level: depth, text: plain, id });
    }
    return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
  };

  renderer.code = function ({ text, lang }) {
    const { language, attrs } = parseFenceInfo(lang || '');
    const trimmed = text.trim();

    if (language && DIAGRAM_LANG_MAP[language] && trimmed) {
      const kind = DIAGRAM_LANG_MAP[language];
      const id = `diag-${diagrams.length}`;
      diagrams.push({ id, kind, source: text, attrs });
      const fullClass = attrs.full ? ' is-full' : '';
      return `<div class="md-diagram-slot${fullClass}" data-diagram-id="${id}" data-diagram-kind="${kind}"></div>\n`;
    }

    if (language && MATH_LANGS.has(language) && trimmed) {
      return addMath(trimmed, true);
    }

    let highlighted = '';
    if (language && hljs.getLanguage(language)) {
      highlighted = hljs.highlight(text, { language }).value;
    } else {
      highlighted = escapeHtml(text);
    }
    const langClass = language ? ` language-${escapeHtml(language)}` : '';
    return `<pre class="code-block"><code class="hljs${langClass}">${highlighted}</code></pre>\n`;
  };

  renderer.blockquote = function ({ tokens }) {
    const innerHtml = this.parser.parse(tokens);
    // Support GitHub & oink-style callout alerts: > [!NOTE], > [!TIP] Custom title, > [!DETAILS]-
    const alertRe = /^<p>\s*\[!([A-Za-z]+)\]([+-])?(?:[ \t]+([^<\n][^\n]*?))?(?:\n|<br\s*\/?>|<\/p>)/;
    const m = innerHtml.match(alertRe);
    if (m) {
      const type = m[1].toLowerCase();
      if (CALLOUT_LABELS[type]) {
        const sign = m[2] || '';
        const customTitle = (m[3] || '').trim();
        const title = customTitle || CALLOUT_LABELS[type];
        const collapsible = sign === '-' || sign === '+' || type === 'details';
        const openAttr = sign === '+' ? ' open' : '';
        const endedP = m[0].endsWith('</p>');
        const rest = endedP
          ? innerHtml.slice(m[0].length)
          : `<p>${innerHtml.slice(m[0].length)}`;
        if (collapsible) {
          return `<details class="md-callout md-callout-${type}"${openAttr}><summary class="md-callout-title"><span class="md-callout-badge">${escapeHtml(type.toUpperCase())}</span><span>${escapeHtml(title)}</span></summary><div class="md-callout-body">${rest}</div></details>\n`;
        }
        return `<div class="md-callout md-callout-${type}" role="note"><div class="md-callout-title"><span class="md-callout-badge">${escapeHtml(type.toUpperCase())}</span><span>${escapeHtml(title)}</span></div><div class="md-callout-body">${rest}</div></div>\n`;
      }
    }
    return `<blockquote>\n${innerHtml}</blockquote>\n`;
  };

  renderer.image = function ({ href, title, text }) {
    const resolved = resolveImageSrc(href || '', docPath, pendingMap);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return `<img src="${escapeHtml(resolved)}" alt="${escapeHtml(text || '')}"${titleAttr} loading="lazy" class="md-img" />`;
  };

  renderer.link = function ({ href, title, tokens }) {
    const inner = this.parser.parseInline(tokens);
    const r = resolveMarkdownHref(href || '', docPath, options?.meta);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    if (r.internalPath !== undefined) {
      return `<a href="${escapeHtml(r.href)}" data-internal-path="${escapeHtml(r.internalPath)}"${titleAttr}>${inner}</a>`;
    }
    if (r.external) {
      return `<a href="${escapeHtml(r.href)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${inner}</a>`;
    }
    return `<a href="${escapeHtml(r.href)}"${titleAttr}>${inner}</a>`;
  };

  const blockMathExt: TokenizerAndRendererExtension = {
    name: 'blockMath',
    level: 'block',
    start(src) {
      const i1 = src.indexOf('$$');
      const i2 = src.indexOf('\\[');
      if (i1 < 0) return i2;
      if (i2 < 0) return i1;
      return Math.min(i1, i2);
    },
    tokenizer(src) {
      const mDollar = src.match(/^\$\$(?:[ \t]*\n([\s\S]+?)\n[ \t]*|[ \t]*([^\n]+?)[ \t]*)\$\$(?:[ \t]*(?:\n+|$))/);
      if (mDollar) {
        const tex = (mDollar[1] ?? mDollar[2] ?? '').trim();
        if (tex) {
          return { type: 'blockMath', raw: mDollar[0], tex };
        }
      }
      const mBracket = src.match(/^\\\[[ \t]*\n?([\s\S]+?)\n?[ \t]*\\\](?:[ \t]*(?:\n+|$))/);
      if (mBracket) {
        const tex = mBracket[1].trim();
        if (tex) {
          return { type: 'blockMath', raw: mBracket[0], tex };
        }
      }
      return undefined;
    },
    renderer(token) {
      return addMath(String((token as { tex?: string }).tex || ''), true);
    },
  };

  const inlineMathExt: TokenizerAndRendererExtension = {
    name: 'inlineMath',
    level: 'inline',
    start(src) {
      const i1 = src.indexOf('$');
      const i2 = src.indexOf('\\(');
      if (i1 < 0) return i2;
      if (i2 < 0) return i1;
      return Math.min(i1, i2);
    },
    tokenizer(src) {
      // \( ... \) inline LaTeX (used in oink / Hugo docs)
      const mParen = src.match(/^\\\((.+?)\\\)/);
      if (mParen) {
        const tex = mParen[1].trim();
        if (tex) {
          return { type: 'inlineMath', raw: mParen[0], tex, display: false };
        }
      }
      // Inline $$ ... $$
      const mDouble = src.match(/^\$\$([^\n]+?)\$\$/);
      if (mDouble) {
        const tex = mDouble[1].trim();
        if (tex) {
          return { type: 'inlineMath', raw: mDouble[0], tex, display: true };
        }
      }
      // Inline $ ... $ — avoid matching currency ("$100 and $200") or shell vars ("$HOME and $PATH")
      const mSingle = src.match(/^\$(?!\s|\$)((?:\\\$|[^$\n])+?)(?<!\s)\$(?![0-9A-Za-z_$])/);
      if (mSingle) {
        const tex = mSingle[1].trim();
        // Skip plain numbers/words that look like currency ranges
        if (tex && !/^\d[\d,.]*$/.test(tex)) {
          return { type: 'inlineMath', raw: mSingle[0], tex, display: false };
        }
      }
      return undefined;
    },
    renderer(token) {
      const t = token as { tex?: string; display?: boolean };
      return addMath(String(t.tex || ''), Boolean(t.display));
    },
  };

  const marked = new Marked({ gfm: true, breaks: false, renderer });
  marked.use({ extensions: [blockMathExt, inlineMathExt] });
  const rawHtml = marked.parse(body) as string;

  // Sanitize and also rewrite any raw HTML <img src="..."> or <a href="..."> embedded inside markdown.
  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    ADD_ATTR: ['target', 'rel', 'loading', 'data-internal-path', 'data-diagram-id', 'data-diagram-kind', 'data-math-id', 'role', 'open'],
    ALLOW_DATA_ATTR: true,
  });

  // Rewrite any raw inline <img> relative paths via DOMParser in browser.
  let finalHtml = cleanHtml;
  if (typeof DOMParser !== 'undefined' && cleanHtml.includes('<img')) {
    const doc = new DOMParser().parseFromString(`<div id="__root">${cleanHtml}</div>`, 'text/html');
    const imgs = doc.querySelectorAll('#__root img');
    imgs.forEach((img) => {
      const src = img.getAttribute('src');
      if (src && !isExternalOrSpecial(src) && !src.startsWith('/artifacts/raw/')) {
        img.setAttribute('src', resolveImageSrc(src, docPath, pendingMap));
      }
      img.classList.add('md-img');
      if (!img.getAttribute('loading')) img.setAttribute('loading', 'lazy');
    });
    const root = doc.getElementById('__root');
    if (root) finalHtml = root.innerHTML;
  }

  return { frontmatter, html: finalHtml, toc, diagrams, math };
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
