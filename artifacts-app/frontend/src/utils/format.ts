import { BASE } from '../api';

export function encodePathSegments(relPath: string): string {
  return relPath
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join('/');
}

export function browseUrl(relPath: string): string {
  if (!relPath) return `${BASE}/`;
  return `${BASE}/browse/${encodePathSegments(relPath)}`;
}

export function rawUrl(relPath: string): string {
  return `${BASE}/raw/${encodePathSegments(relPath)}`;
}

export function parseBrowsePath(pathname: string): string {
  const prefix = `${BASE}/browse/`;
  if (pathname.startsWith(prefix)) {
    const rest = pathname.slice(prefix.length).replace(/\/+$/, '');
    return rest
      .split('/')
      .filter(Boolean)
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .join('/');
  }
  return '';
}

export function dirname(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx < 0 ? '' : relPath.slice(0, idx);
}

export function basename(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx < 0 ? relPath : relPath.slice(idx + 1);
}

export function normalizePosixPath(raw: string): string {
  const parts = raw.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let n = bytes / 1024;
  for (const u of units) {
    if (n < 1024 || u === 'GB') return `${n.toFixed(1)} ${u}`;
    n /= 1024;
  }
  return `${bytes} B`;
}

export function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts) || ts <= 0) return '';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 14) return `${diffDay} 天前`;
  return formatDate(iso);
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatDateTime(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function ancestorDirs(relPath: string): string[] {
  const parts = relPath.split('/').filter(Boolean);
  const dirs: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    dirs.push(parts.slice(0, i + 1).join('/'));
  }
  return dirs;
}
