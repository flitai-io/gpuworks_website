export interface MetaInfo {
  branch: string;
  commit: string;
  short_commit: string;
  head_message: string;
  head_author: string;
  head_timestamp: string;
  synced_at: string;
  sync_error: string;
  total_files: number;
  total_dirs: number;
  gitlab_url: string;
  artifacts_project: string;
  main_project: string;
  oauth_enabled: boolean;
  image_hosts: string[];
}

export interface TreeNode {
  n: string;
  p: string;
  t: 'd' | 'f';
  title?: string;
  status?: string;
  ign?: boolean;
  u?: number;
  ch?: TreeNode[];
}

export interface FileMeta {
  path: string;
  name: string;
  dir: string;
  ext: string;
  size: number;
  is_markdown: boolean;
  is_html: boolean;
  is_image: boolean;
  ignored: boolean;
  title?: string;
  summary?: string;
  status?: string;
  last_commit?: string;
  last_commit_msg?: string;
  last_author?: string;
  updated_at: string;
}

export interface CommitInfo {
  sha: string;
  short_sha: string;
  author: string;
  subject: string;
  timestamp: string;
  files: string[];
}

export interface SearchHit {
  path: string;
  name: string;
  title?: string;
  status?: string;
  snippet?: string;
  match_type: 'path' | 'title' | 'content';
  score: number;
  is_markdown: boolean;
  is_html: boolean;
  is_image: boolean;
  ignored: boolean;
  updated_at: string;
  last_author?: string;
}

export interface FileResponse {
  meta: FileMeta;
  head_commit: string;
  raw_url: string;
  gitlab_url: string;
  kind: 'markdown' | 'html' | 'image' | 'text' | 'binary';
  content?: string;
  too_large?: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  title?: string;
  summary?: string;
  status?: string;
  size?: number;
  is_markdown?: boolean;
  is_html?: boolean;
  is_image?: boolean;
  ignored?: boolean;
  updated_at: string;
  last_author?: string;
}

export interface DirResponse {
  path: string;
  entries: DirEntry[];
  head_commit: string;
  gitlab_url: string;
  readme_path?: string;
  readme_content?: string;
  readme_meta?: FileMeta;
}

export interface AuthUser {
  id: number;
  username: string;
  name: string;
  email?: string;
  avatar_url?: string;
}

export interface AuthMeResponse {
  authenticated: boolean;
  oauth_enabled: boolean;
  user?: AuthUser;
  image_hosts: string[];
}

export interface OpenMR {
  iid: number;
  title: string;
  web_url: string;
  source_branch: string;
  author_name: string;
  author_username: string;
  updated_at: string;
}

export interface PendingAttachment {
  /** Repo-relative path (e.g. work/2026-12-25-foo/images/paste-1.png) */
  repoPath: string;
  /** Markdown-relative path inserted in document (e.g. images/paste-1.png) */
  relPath: string;
  /** Data URL for instant live preview */
  previewUrl: string;
  /** Raw base64 content (without data:... prefix) sent to GitLab commit API */
  base64Content: string;
  size: number;
}

export interface SubmitMRPayload {
  mode: 'edit' | 'create';
  path: string;
  content: string;
  base_commit?: string;
  force?: boolean;
  title: string;
  description?: string;
  commit_message: string;
  branch?: string;
  attachments?: { path: string; base64_content: string }[];
}

export interface SubmitMRResponse {
  iid: number;
  web_url: string;
  title: string;
  branch: string;
  commit_sha: string;
}

export const BASE = '/artifacts';

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    credentials: 'same-origin',
    ...init,
  });
  const text = await res.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export const api = {
  meta: () => apiFetch<MetaInfo>('/api/meta'),
  tree: () => apiFetch<{ commit: string; tree: TreeNode }>('/api/tree'),
  recent: (params: { scope?: string; kind?: string; limit?: number; commits?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.scope) q.set('scope', params.scope);
    if (params.kind) q.set('kind', params.kind);
    if (params.limit) q.set('limit', String(params.limit));
    if (params.commits) q.set('commits', String(params.commits));
    return apiFetch<{ commit: string; files: FileMeta[]; commits: CommitInfo[] }>(`/api/recent?${q}`);
  },
  search: (params: { q: string; scope?: string; includeIgnored?: boolean; limit?: number }) => {
    const q = new URLSearchParams({ q: params.q });
    if (params.scope) q.set('scope', params.scope);
    if (params.includeIgnored) q.set('include_ignored', '1');
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch<{ query: string; hits: SearchHit[] }>(`/api/search?${q}`);
  },
  file: (relPath: string) => apiFetch<FileResponse>(`/api/file?path=${encodeURIComponent(relPath)}`),
  dir: (relDir: string) => apiFetch<DirResponse>(`/api/dir?path=${encodeURIComponent(relDir)}`),
  sync: () =>
    apiFetch<{ changed: boolean; commit: string; short_commit: string; synced_at: string; total_files: number }>(
      '/api/sync',
      { method: 'POST' },
    ),
  authMe: () => apiFetch<AuthMeResponse>('/api/auth/me'),
  logout: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  loginUrl: (returnTo: string) => `${BASE}/api/auth/login?return_to=${encodeURIComponent(returnTo)}`,
  listMRs: () => apiFetch<{ mrs: OpenMR[]; error?: string }>('/api/mrs'),
  submitMR: (payload: SubmitMRPayload) =>
    apiFetch<SubmitMRResponse>('/api/mr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  uploadImage: async (provider: string, file: File): Promise<{ provider: string; url: string }> => {
    const form = new FormData();
    form.append('file', file, file.name || 'image.png');
    return apiFetch<{ provider: string; url: string }>(
      `/api/upload-image?provider=${encodeURIComponent(provider)}`,
      { method: 'POST', body: form },
    );
  },
};
