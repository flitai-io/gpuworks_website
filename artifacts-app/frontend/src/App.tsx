import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  GitBranch,
  LogIn,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Shield,
} from 'lucide-react';
import {
  api,
  BASE,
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
import { AdminView } from './components/AdminView';

type ViewState =
  | { kind: 'home' }
  | { kind: 'admin' }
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
const SIDEBAR_DEFAULT_WIDTH = 300;
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 820;
const MAIN_MIN_WIDTH = 320;

function getMaxSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_MAX_WIDTH;
  return Math.max(
    SIDEBAR_MIN_WIDTH + 80,
    Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - MAIN_MIN_WIDTH),
  );
}

function clampSidebarWidth(w: number): number {
  return Math.round(Math.min(getMaxSidebarWidth(), Math.max(SIDEBAR_MIN_WIDTH, w)));
}

function isAdminPath(pathname: string): boolean {
  return pathname === `${BASE}/admin` || pathname.startsWith(`${BASE}/admin/`);
}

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

  const [inAdmin, setInAdmin] = useState<boolean>(() => isAdminPath(window.location.pathname));
  const [activePath, setActivePath] = useState<string>(() => parseBrowsePath(window.location.pathname));
  const [view, setView] = useState<ViewState>(() =>
    isAdminPath(window.location.pathname) ? { kind: 'admin' } : { kind: 'home' },
  );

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
      if (Number.isFinite(saved) && saved >= SIDEBAR_MIN_WIDTH) {
        return clampSidebarWidth(saved);
      }
    } catch {
      // ignore
    }
    return SIDEBAR_DEFAULT_WIDTH;
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [editor, setEditor] = useState<EditorSession | null>(null);
  const [pendingSubmit, setPendingSubmit] = useState<PendingSubmit | null>(null);
  const [newFileModal, setNewFileModal] = useState<{ open: boolean; initialDir: string }>({
    open: false,
    initialDir: '',
  });
  const [toast, setToast] = useState<string>('');

  const appShellRef = useRef<HTMLDivElement>(null);
  const mainContentRef = useRef<HTMLElement>(null);
  const sidebarWidthRef = useRef<number>(sidebarWidth);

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

  // Load route content whenever activePath or inAdmin changes.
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
    if (mainContentRef.current) {
      mainContentRef.current.scrollTop = 0;
    }
    if (inAdmin) {
      setView({ kind: 'admin' });
      document.title = '访问管理与审计 · GPUWorks Artifacts';
      return;
    }
    void loadPath(activePath);
  }, [activePath, inAdmin, loadPath]);

  // Support browser back/forward navigation.
  useEffect(() => {
    const onPop = () => {
      setEditor(null);
      const admin = isAdminPath(window.location.pathname);
      setInAdmin(admin);
      setActivePath(admin ? '' : parseBrowsePath(window.location.pathname));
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
    setInAdmin(false);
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

  const navigateAdmin = useCallback(() => {
    setEditor(null);
    const targetUrl = `${BASE}/admin`;
    if (window.location.pathname !== targetUrl) {
      window.history.pushState({ admin: true }, '', targetUrl);
    }
    setActivePath('');
    setInAdmin(true);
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
      if (!inAdmin && activePath) {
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
      setInAdmin(false);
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
    setInAdmin(false);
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
    showToast('已退出 GitLab 编辑授权（钉钉访问会话保留）');
  };

  const handleDingTalkLogout = async () => {
    await api.dingtalkLogout();
    window.location.href = `${BASE}/`;
  };

  // Ensure body resize class is never left behind on unmount.
  useEffect(() => {
    return () => {
      document.body.classList.remove('is-resizing-sidebar');
    };
  }, []);

  const persistSidebarWidth = useCallback((w: number) => {
    const clamped = clampSidebarWidth(w);
    sidebarWidthRef.current = clamped;
    if (appShellRef.current) {
      appShellRef.current.style.setProperty('--sidebar-width', `${clamped}px`);
    }
    setSidebarWidth(clamped);
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  // Drag handle to resize sidebar width smoothly without per-frame React re-renders
  // and with pointer capture + iframe pointer-events guard so dragging right never stalls.
  const startResize = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();

    const handle = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // ignore if pointer capture is unsupported
    }

    const startX = e.clientX;
    const sidebarEl = appShellRef.current?.querySelector<HTMLElement>('.sidebar');
    const measuredWidth = sidebarEl ? sidebarEl.getBoundingClientRect().width : sidebarWidthRef.current;
    const startWidth = measuredWidth > 0 ? measuredWidth : sidebarWidthRef.current;
    let latestWidth = clampSidebarWidth(startWidth);
    let rafId: number | null = null;
    let finished = false;

    setIsResizingSidebar(true);
    document.body.classList.add('is-resizing-sidebar');

    const applyWidth = (w: number) => {
      sidebarWidthRef.current = w;
      if (appShellRef.current) {
        appShellRef.current.style.setProperty('--sidebar-width', `${w}px`);
      }
    };

    const onMove = (ev: PointerEvent) => {
      if (finished || ev.pointerId !== pointerId) return;
      latestWidth = clampSidebarWidth(startWidth + (ev.clientX - startX));
      if (rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          applyWidth(latestWidth);
        });
      }
    };

    const finish = (ev?: PointerEvent) => {
      if (finished) return;
      if (ev && ev.pointerId !== pointerId) return;
      finished = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      applyWidth(latestWidth);
      setSidebarWidth(latestWidth);
      setIsResizingSidebar(false);
      document.body.classList.remove('is-resizing-sidebar');
      try {
        if (handle.hasPointerCapture(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', onBlur);
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latestWidth));
      } catch {
        // ignore
      }
    };

    const onBlur = () => finish();

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', onBlur);
  }, []);

  const handleResizerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 50 : 20;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        persistSidebarWidth(sidebarWidthRef.current + step);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        persistSidebarWidth(sidebarWidthRef.current - step);
      } else if (e.key === 'Home') {
        e.preventDefault();
        persistSidebarWidth(SIDEBAR_MIN_WIDTH);
      } else if (e.key === 'End') {
        e.preventDefault();
        persistSidebarWidth(getMaxSidebarWidth());
      }
    },
    [persistSidebarWidth],
  );

  const handleGoHome = useCallback(() => {
    setMobileSidebarOpen(false);
    navigate('');
  }, [navigate]);
  const handleCloseMobileSidebar = useCallback(() => setMobileSidebarOpen(false), []);

  const crumbs = activePath ? activePath.split('/').filter(Boolean) : [];
  const currentDirForNew =
    view.kind === 'dir' ? view.data.path : activePath ? dirname(activePath) : '';
  const handleNewFileFromSidebar = useCallback(
    (d?: string) => {
      setMobileSidebarOpen(false);
      setNewFileModal({ open: true, initialDir: d ?? currentDirForNew });
    },
    [currentDirForNew],
  );
  const dtUser = auth?.dingtalk_user;
  const mobileParentPath = crumbs.length > 1 ? crumbs.slice(0, -1).join('/') : '';
  const mobileTitle = inAdmin
    ? '访问管理与审计'
    : crumbs.length > 0
      ? crumbs[crumbs.length - 1]
      : 'GPUWorks Artifacts';

  return (
    <div
      ref={appShellRef}
      className={`app-shell ${isResizingSidebar ? 'is-resizing' : ''}`}
      style={{ '--sidebar-width': `${sidebarWidthRef.current}px` } as React.CSSProperties}
    >
      {!sidebarCollapsed && (
        <>
          <Sidebar
            tree={tree}
            activePath={activePath}
            isHome={view.kind === 'home' && !editor && !inAdmin}
            expandedDirs={expandedDirs}
            onToggleDir={handleToggleDir}
            onSelectPath={navigate}
            onGoHome={handleGoHome}
            onNewFile={handleNewFileFromSidebar}
            mobileOpen={mobileSidebarOpen}
            onCloseMobile={handleCloseMobileSidebar}
            mobileExtras={
              <div className="sidebar-mobile-extras">
                <div className="sidebar-mobile-actions">
                  {dtUser?.is_admin && (
                    <button
                      type="button"
                      className={`sidebar-nav-btn ${inAdmin ? 'active' : ''}`}
                      onClick={() => {
                        setMobileSidebarOpen(false);
                        navigateAdmin();
                      }}
                    >
                      <Shield size={15} />
                      <span>访问管理与审计</span>
                    </button>
                  )}

                  {auth?.authenticated && auth.user ? (
                    <div className="sidebar-mobile-account">
                      <div className="sidebar-mobile-account-info">
                        <GitBranch size={14} className="pill-ico" />
                        <span>GitLab: {auth.user.username}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setMobileSidebarOpen(false);
                          void handleLogout();
                        }}
                      >
                        退出
                      </button>
                    </div>
                  ) : auth?.oauth_enabled ? (
                    <button
                      type="button"
                      className="sidebar-nav-btn"
                      onClick={() => {
                        setMobileSidebarOpen(false);
                        handleLogin(false);
                      }}
                    >
                      <LogIn size={15} />
                      <span>GitLab 编辑授权</span>
                    </button>
                  ) : null}

                  {dtUser && (
                    <div className="sidebar-mobile-account is-dt">
                      <div className="sidebar-mobile-account-info">
                        <span className="dt-dot" aria-hidden="true" />
                        <span>{dtUser.name}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setMobileSidebarOpen(false);
                          void handleDingTalkLogout();
                        }}
                      >
                        退出钉钉
                      </button>
                    </div>
                  )}
                </div>

                <div className="sidebar-mobile-links">
                  <a href="/docs/">公开文档</a>
                  <span>·</span>
                  <a href="/">GPUWorks 主站</a>
                  {meta && (
                    <>
                      <span>·</span>
                      <code>{meta.short_commit}</code>
                    </>
                  )}
                </div>
              </div>
            }
          />
          <div
            className={`sidebar-resizer ${isResizingSidebar ? 'is-resizing' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左侧目录宽度"
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={getMaxSidebarWidth()}
            aria-valuenow={sidebarWidth}
            tabIndex={0}
            onPointerDown={startResize}
            onDoubleClick={() => persistSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
            onKeyDown={handleResizerKeyDown}
            title="拖拽调整目录宽度（双击恢复默认）"
          />
        </>
      )}

      <div className="main-frame">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-btn mobile-only mobile-menu-btn"
              aria-label="打开目录"
              onClick={() => setMobileSidebarOpen(true)}
            >
              <Menu size={20} />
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

            <div className="mobile-only mobile-topbar-title">
              {inAdmin ? (
                <button type="button" className="mobile-title-btn" onClick={() => navigate('')}>
                  <span className="mobile-title-parent">artifacts /</span>
                  <span className="mobile-title-current">访问管理与审计</span>
                </button>
              ) : crumbs.length > 0 ? (
                <button
                  type="button"
                  className="mobile-title-btn"
                  title={activePath}
                  onClick={() => navigate(mobileParentPath, Boolean(mobileParentPath))}
                >
                  <span className="mobile-title-parent">
                    {mobileParentPath ? `${mobileParentPath.split('/').pop()} /` : 'artifacts /'}
                  </span>
                  <span className="mobile-title-current">{mobileTitle}</span>
                </button>
              ) : (
                <button type="button" className="mobile-brand-btn" onClick={() => navigate('')}>
                  <span>GPU<b>Works</b></span> <span className="brand-sub">artifacts</span>
                </button>
              )}
            </div>

            <nav className="breadcrumbs desktop-only" aria-label="面包屑">
              <button type="button" className="crumb-btn" onClick={() => navigate('')}>
                artifacts
              </button>
              {inAdmin ? (
                <>
                  <ChevronRight size={13} className="crumb-sep" />
                  <span className="crumb-current">访问管理与审计</span>
                </>
              ) : (
                crumbs.map((seg, idx) => {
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
                })
              )}
            </nav>
          </div>

          <div className="topbar-center desktop-only">
            <button type="button" className="search-trigger" onClick={() => setSearchOpen(true)}>
              <Search size={14} />
              <span>搜索文件名、路径或正文…</span>
              <kbd>⌘K</kbd>
            </button>
          </div>

          <div className="topbar-right">
            <button
              type="button"
              className="icon-btn mobile-only mobile-action-btn"
              aria-label="搜索文档"
              title="搜索文档"
              onClick={() => setSearchOpen(true)}
            >
              <Search size={18} />
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm desktop-only"
              onClick={() => setNewFileModal({ open: true, initialDir: currentDirForNew })}
              title="新建 Markdown 文档"
            >
              <Plus size={14} />
              <span className="hide-sm">新建</span>
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm topbar-sync-btn"
              onClick={handleSync}
              disabled={syncing}
              aria-label="立即同步"
              title={meta ? `当前 ${meta.short_commit}，上次同步 ${formatRelativeTime(meta.synced_at)}` : '立即同步 GitLab'}
            >
              <RefreshCw size={14} className={syncing ? 'spin' : ''} />
              <span className="hide-sm">{meta ? meta.short_commit : '同步'}</span>
            </button>

            {dtUser?.is_admin && (
              <button
                type="button"
                className={`btn btn-sm desktop-only ${inAdmin ? 'btn-primary' : 'btn-ghost'}`}
                onClick={navigateAdmin}
                title="管理放行部门、成员与查看访问审计日志"
              >
                <Shield size={13} />
                <span className="hide-sm">访问管理</span>
              </button>
            )}

            {auth?.authenticated && auth.user ? (
              <div className="user-pill gl-pill desktop-only" title={`GitLab 编辑授权: ${auth.user.username}`}>
                <GitBranch size={12} className="pill-ico" />
                <span className="user-name">{auth.user.username}</span>
                <button type="button" className="icon-btn" title="退出 GitLab 编辑授权" onClick={handleLogout}>
                  <LogOut size={13} />
                </button>
              </div>
            ) : auth?.oauth_enabled ? (
              <button
                type="button"
                className="btn btn-outline btn-sm desktop-only"
                title="授权 GitLab 账号以在线提交 MR"
                onClick={() => handleLogin(false)}
              >
                <LogIn size={13} />
                <span className="hide-sm">GitLab 编辑</span>
              </button>
            ) : null}

            {dtUser && (
              <div
                className="user-pill dt-pill desktop-only"
                title={`钉钉已登录: ${dtUser.name}${dtUser.departments?.length ? ` (${dtUser.departments.join(' / ')})` : ''}`}
              >
                <span className="dt-dot" aria-hidden="true" />
                <span className="user-name">{dtUser.name}</span>
                <button type="button" className="icon-btn" title="退出钉钉登录" onClick={handleDingTalkLogout}>
                  <LogOut size={13} />
                </button>
              </div>
            )}

            <a className="top-link hide-md" href="/docs/">
              文档
            </a>
            <a className="top-link hide-md" href="/">
              主站
            </a>
          </div>
        </header>

        <main
          ref={mainContentRef}
          className={`main-content ${view.kind === 'file' && view.data.kind === 'html' && !editor ? 'is-fullbleed' : ''} ${editor ? 'is-fullbleed' : ''}`}
        >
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
          ) : view.kind === 'admin' ? (
            <AdminView currentUser={dtUser} onBackHome={() => navigate('')} showToast={showToast} />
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
                <p>
                  无法加载 <code>{view.path}</code>：{view.message}
                </p>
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

      <SearchModal open={searchOpen} onClose={() => setSearchOpen(false)} onSelect={(p) => navigate(p)} />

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
