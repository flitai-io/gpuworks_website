import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  LogIn,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react';
import {
  api,
  type AuthMeResponse,
  type DirResponse,
  type FileResponse,
  type MetaInfo,
  type PendingAttachment,
  type TreeNode,
} from './api';
import { ancestorDirs, browseUrl, dirname, formatRelativeTime, parseBrowsePath } from './utils/format';
import { Sidebar } from './components/Sidebar';
import { SearchModal } from './components/SearchModal';
import { RecentView } from './components/RecentView';
import { MarkdownView } from './components/MarkdownView';
import { HtmlView } from './components/HtmlView';
import { DirView, FileView } from './components/FileView';
import { EditorView } from './components/EditorView';
import { SubmitMrModal } from './components/SubmitMrModal';
import { NewFileModal } from './components/NewFileModal';

type ViewState =
  | { kind: 'home' }
  | { kind: 'loading'; path: string }
  | { kind: 'file'; data: FileResponse }
  | { kind: 'dir'; data: DirResponse }
  | { kind: 'error'; path: string; message: string };

interface EditorSession {
  mode: 'edit' | 'create';
  path: string;
  initialContent: string;
  baseCommit: string;
}

interface PendingSubmit {
  content: string;
  attachments: PendingAttachment[];
}

const SIDEBAR_WIDTH_KEY = 'gw_artifacts_sidebar_w';

function indexNodeTypes(root: TreeNode | null): Map<string, 'd' | 'f'> {
  const map = new Map<string, 'd' | 'f'>();
  const walk = (n: TreeNode) => {
    if (n.p) map.set(n.p, n.t);
    for (const c of n.ch || []) walk(c);
  };
  if (root) walk(root);
  return map;
}

export default function App() {
  const [meta, setMeta] = useState<MetaInfo | null>(null);
  const [tree, setTree] = useState<TreeNode | null>(null);
  const [nodeTypes, setNodeTypes] = useState<Map<string, 'd' | 'f'>>(new Map());
  const [auth, setAuth] = useState<AuthMeResponse | null>(null);

  const [activePath, setActivePath] = useState<string>(() => parseBrowsePath(window.location.pathname));
  const [view, setView] = useState<ViewState>({ kind: 'home' });

  // Persistent expanded directories: NEVER collapsed unexpectedly when clicking HTML or any file!
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => {
    const initial = new Set<string>(['work']);
    const startPath = parseBrowsePath(window.location.pathname);
    for (const d of ancestorDirs(startPath)) initial.add(d);
    return initial;
  });

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
      if (saved >= 220 && saved <= 520) return saved;
    } catch {
      // ignore
    }
    return 300;
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [editor, setEditor] = useState<EditorSession | null>(null);
  const [pendingSubmit, setPendingSubmit] = useState<PendingSubmit | null>(null);
  const [newFileModal, setNewFileModal] = useState<{ open: boolean; initialDir: string }>({
    open: false,
    initialDir: '',
  });
  const [toast, setToast] = useState<string>('');

  const resizingRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3200);
  }, []);

  const loadCoreData = useCallback(async () => {
    const [m, t, a] = await Promise.all([api.meta(), api.tree(), api.authMe()]);
    setMeta(m);
    setTree(t.tree);
    setNodeTypes(indexNodeTypes(t.tree));
    setAuth(a);
  }, []);

  useEffect(() => {
    void loadCoreData().catch((err) => showToast(`加载元数据失败: ${err.message}`));
  }, [loadCoreData, showToast]);

  // Global Cmd/Ctrl+K shortcut for search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Load route content whenever activePath changes.
  const loadPath = useCallback(
    async (relPath: string, hintIsDir?: boolean) => {
      if (!relPath) {
        setView({ kind: 'home' });
        document.title = 'GPUWorks Artifacts';
        return;
      }

      // Ensure ancestors are expanded without collapsing anything else.
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        for (const d of ancestorDirs(relPath)) next.add(d);
        if (hintIsDir) next.add(relPath);
        return next;
      });

      setView({ kind: 'loading', path: relPath });

      const knownType = hintIsDir ? 'd' : nodeTypes.get(relPath);
      try {
        if (knownType === 'd') {
          const d = await api.dir(relPath);
          setView({ kind: 'dir', data: d });
          document.title = `${relPath} · GPUWorks Artifacts`;
          return;
        }
        try {
          const f = await api.file(relPath);
          setView({ kind: 'file', data: f });
          document.title = `${f.meta.title || f.meta.name} · GPUWorks Artifacts`;
          return;
        } catch (fileErr: any) {
          if (fileErr?.status === 404) {
            // Maybe it is a directory path.
            const d = await api.dir(relPath);
            setExpandedDirs((prev) => {
              const next = new Set(prev);
              next.add(relPath);
              return next;
            });
            setView({ kind: 'dir', data: d });
            document.title = `${relPath} · GPUWorks Artifacts`;
            return;
          }
          throw fileErr;
        }
      } catch (err: any) {
        setView({ kind: 'error', path: relPath, message: err?.message || '加载失败' });
      }
    },
    [nodeTypes],
  );

  useEffect(() => {
    void loadPath(activePath);
  }, [activePath, loadPath]);

  // Support browser back/forward navigation.
  useEffect(() => {
    const onPop = () => {
      setEditor(null);
      setActivePath(parseBrowsePath(window.location.pathname));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Re-open editor automatically if returning from GitLab OAuth login with ?edit=1.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('edit') === '1' && view.kind === 'file' && view.data.kind === 'markdown') {
      setEditor({
        mode: 'edit',
        path: view.data.meta.path,
        initialContent: view.data.content || '',
        baseCommit: view.data.head_commit,
      });
      params.delete('edit');
      const cleanUrl = window.location.pathname + (params.toString() ? `?${params}` : '');
      window.history.replaceState(null, '', cleanUrl);
    }
  }, [view]);

  const navigate = useCallback((relPath: string, isDir?: boolean) => {
    setEditor(null);
    const targetUrl = browseUrl(relPath);
    if (window.location.pathname !== targetUrl) {
      window.history.pushState({ path: relPath }, '', targetUrl);
    }
    setActivePath(relPath);
    if (isDir) {
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        next.add(relPath);
        return next;
      });
    }
  }, []);

  const handleToggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await api.sync();
      await loadCoreData();
      if (activePath) {
        await loadPath(activePath);
      }
      showToast(res.changed ? `已同步到最新提交 ${res.short_commit}` : `已是最新 (${res.short_commit})`);
    } catch (err: any) {
      showToast(`同步失败: ${err.message}`);
    } finally {
      setSyncing(false);
    }
  };

  const handleEditExisting = async (relPath: string) => {
    try {
      const f = await api.file(relPath);
      if (f.kind !== 'markdown') {
        showToast('目前仅支持在线编辑 Markdown 文件');
        return;
      }
      setEditor({
        mode: 'edit',
        path: f.meta.path,
        initialContent: f.content || '',
        baseCommit: f.head_commit,
      });
    } catch (err: any) {
      showToast(`无法打开编辑器: ${err.message}`);
    }
  };

  const handleStartNewFile = (relPath: string, template: string) => {
    setEditor({
      mode: 'create',
      path: relPath,
      initialContent: template,
      baseCommit: meta?.commit || '',
    });
  };

  const handleLogin = (keepEdit = false) => {
    const returnUrl = window.location.pathname + (keepEdit ? '?edit=1' : '');
    window.location.href = api.loginUrl(returnUrl);
  };

  const handleLogout = async () => {
    await api.logout();
    setAuth((prev) => (prev ? { ...prev, authenticated: false, user: undefined } : prev));
    showToast('已退出 GitLab 登录');
  };

  // Drag handle to resize sidebar width.
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    resizingRef.current = true;
    const onMove = (ev: MouseEvent) => {
      if (!resizingRef.current) return;
      const w = Math.min(520, Math.max(220, ev.clientX));
      setSidebarWidth(w);
    };
    const onUp = () => {
      resizingRef.current = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
      } catch {
        // ignore
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const crumbs = activePath ? activePath.split('/').filter(Boolean) : [];
  const currentDirForNew =
    view.kind === 'dir' ? view.data.path : activePath ? dirname(activePath) : '';

  return (
    <div className="app-shell">
      {!sidebarCollapsed && (
        <>
          <Sidebar
            tree={tree}
            activePath={activePath}
            isHome={view.kind === 'home' && !editor}
            expandedDirs={expandedDirs}
            onToggleDir={handleToggleDir}
            onSelectPath={(p, isDir) => navigate(p, isDir)}
            onGoHome={() => navigate('')}
            onNewFile={(d) => setNewFileModal({ open: true, initialDir: d ?? currentDirForNew })}
            width={sidebarWidth}
            mobileOpen={mobileSidebarOpen}
            onCloseMobile={() => setMobileSidebarOpen(false)}
          />
          <div className="sidebar-resizer" onMouseDown={startResize} title="拖拽调整目录宽度" />
        </>
      )}

      <div className="main-frame">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-btn mobile-only"
              aria-label="打开目录"
              onClick={() => setMobileSidebarOpen(true)}
            >
              <Menu size={18} />
            </button>
            <button
              type="button"
              className="icon-btn desktop-only"
              aria-label={sidebarCollapsed ? '展开左侧目录' : '收起左侧目录'}
              title={sidebarCollapsed ? '展开左侧目录' : '收起左侧目录'}
              onClick={() => setSidebarCollapsed((v) => !v)}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
            </button>

            <nav className="breadcrumbs" aria-label="面包屑">
              <button type="button" className="crumb-btn" onClick={() => navigate('')}>
                artifacts
              </button>
              {crumbs.map((seg, idx) => {
                const segPath = crumbs.slice(0, idx + 1).join('/');
                const isLast = idx === crumbs.length - 1;
                return (
                  <React.Fragment key={segPath}>
                    <ChevronRight size={13} className="crumb-sep" />
                    {isLast ? (
                      <span className="crumb-current" title={segPath}>
                        {seg}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="crumb-btn"
                        title={segPath}
                        onClick={() => navigate(segPath, true)}
                      >
                        {seg}
                      </button>
                    )}
                  </React.Fragment>
                );
              })}
            </nav>
          </div>

          <div className="topbar-center">
            <button type="button" className="search-trigger" onClick={() => setSearchOpen(true)}>
              <Search size={14} />
              <span>搜索文件名、路径或正文…</span>
              <kbd>⌘K</kbd>
            </button>
          </div>

          <div className="topbar-right">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setNewFileModal({ open: true, initialDir: currentDirForNew })}
              title="新建 Markdown 文档"
            >
              <Plus size={14} />
              <span className="hide-sm">新建</span>
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleSync}
              disabled={syncing}
              title={meta ? `当前 ${meta.short_commit}，上次同步 ${formatRelativeTime(meta.synced_at)}` : '立即同步 GitLab'}
            >
              <RefreshCw size={13} className={syncing ? 'spin' : ''} />
              <span className="hide-sm">{meta ? meta.short_commit : '同步'}</span>
            </button>

            {auth?.authenticated && auth.user ? (
              <div className="user-pill">
                <span className="user-name" title={`已登录 GitLab: ${auth.user.username}`}>
                  {auth.user.name || auth.user.username}
                </span>
                <button type="button" className="icon-btn" title="退出登录" onClick={handleLogout}>
                  <LogOut size={14} />
                </button>
              </div>
            ) : auth?.oauth_enabled ? (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => handleLogin(false)}>
                <LogIn size={14} />
                <span>GitLab 登录</span>
              </button>
            ) : null}

            <a className="top-link hide-md" href="/docs/">
              文档
            </a>
            <a className="top-link hide-md" href="/">
              主站
            </a>
          </div>
        </header>

        <main className={`main-content ${view.kind === 'file' && view.data.kind === 'html' && !editor ? 'is-fullbleed' : ''} ${editor ? 'is-fullbleed' : ''}`}>
          {editor ? (
            <EditorView
              key={`${editor.mode}:${editor.path}`}
              mode={editor.mode}
              docPath={editor.path}
              initialContent={editor.initialContent}
              baseCommit={editor.baseCommit}
              siteMeta={meta}
              auth={auth}
              onCancel={() => setEditor(null)}
              onOpenSubmitMR={(content, attachments) => setPendingSubmit({ content, attachments })}
              onTriggerLogin={() => handleLogin(editor.mode === 'edit')}
            />
          ) : view.kind === 'home' ? (
            <RecentView
              meta={meta}
              onSelectPath={(p) => navigate(p)}
              onEditFile={(p) => void handleEditExisting(p)}
            />
          ) : view.kind === 'loading' ? (
            <div className="page-container">
              <div className="empty-box">正在加载 {view.path}…</div>
            </div>
          ) : view.kind === 'error' ? (
            <div className="page-container">
              <div className="empty-box error-box">
                <p>无法加载 <code>{view.path}</code>：{view.message}</p>
                <button type="button" className="btn btn-primary" onClick={() => navigate('')}>
                  返回首页
                </button>
              </div>
            </div>
          ) : view.kind === 'dir' ? (
            <DirView
              dir={view.data}
              siteMeta={meta}
              onSelectPath={(p, isDir) => navigate(p, isDir)}
              onEditFile={(p) => void handleEditExisting(p)}
              onNewFile={(d) => setNewFileModal({ open: true, initialDir: d })}
            />
          ) : view.data.kind === 'markdown' ? (
            <MarkdownView
              docPath={view.data.meta.path}
              content={view.data.content || ''}
              fileMeta={view.data.meta}
              siteMeta={meta}
              gitlabUrl={view.data.gitlab_url}
              onNavigate={(p) => navigate(p)}
              onEdit={() =>
                setEditor({
                  mode: 'edit',
                  path: view.data.meta.path,
                  initialContent: view.data.content || '',
                  baseCommit: view.data.head_commit,
                })
              }
            />
          ) : view.data.kind === 'html' ? (
            <HtmlView
              meta={view.data.meta}
              rawUrl={view.data.raw_url}
              gitlabUrl={view.data.gitlab_url}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            />
          ) : (
            <FileView file={view.data} />
          )}
        </main>
      </div>

      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelect={(p) => navigate(p)}
      />

      {editor && pendingSubmit && (
        <SubmitMrModal
          open={true}
          mode={editor.mode}
          docPath={editor.path}
          content={pendingSubmit.content}
          baseCommit={editor.baseCommit}
          attachments={pendingSubmit.attachments}
          onClose={() => setPendingSubmit(null)}
          onSuccess={(res) => {
            try {
              localStorage.removeItem(`gw_artifacts_draft:${editor.mode}:${editor.path}`);
            } catch {
              // ignore
            }
            showToast(`已创建 MR !${res.iid}`);
          }}
        />
      )}

      {newFileModal.open && (
        <NewFileModal
          open={true}
          initialDir={newFileModal.initialDir}
          onClose={() => setNewFileModal({ open: false, initialDir: '' })}
          onCreate={handleStartNewFile}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
