import { Marked, Renderer } from 'marked';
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

export interface RenderedMarkdown {
  frontmatter: Frontmatter;
  html: string;
  toc: TocItem[];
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
    const language = (lang || '').trim().split(/\s+/)[0];
    let highlighted = '';
    if (language && hljs.getLanguage(language)) {
      highlighted = hljs.highlight(text, { language }).value;
    } else {
      highlighted = escapeHtml(text);
    }
    const langClass = language ? ` language-${escapeHtml(language)}` : '';
    return `<pre class="code-block"><code class="hljs${langClass}">${highlighted}</code></pre>\n`;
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

  const marked = new Marked({ gfm: true, breaks: false, renderer });
  const rawHtml = marked.parse(body) as string;

  // Sanitize and also rewrite any raw HTML <img src="..."> or <a href="..."> embedded inside markdown.
  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    ADD_ATTR: ['target', 'rel', 'loading', 'data-internal-path'],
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

  return { frontmatter, html: finalHtml, toc };
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
