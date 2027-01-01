import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Clock,
  FileCode,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type { TreeNode } from '../api';
import { browseUrl } from '../utils/format';

interface SidebarProps {
  tree: TreeNode | null;
  activePath: string;
  isHome: boolean;
  expandedDirs: Set<string>;
  onToggleDir: (dirPath: string) => void;
  onSelectPath: (relPath: string, isDir: boolean) => void;
  onGoHome: () => void;
  onNewFile: (initialDir?: string) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  mobileExtras?: React.ReactNode;
}

function fileIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.md')) return <FileText size={14} className="tree-ico ico-md" />;
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return <Globe size={14} className="tree-ico ico-html" />;
  if (/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/.test(lower)) return <FileImage size={14} className="tree-ico ico-img" />;
  return <FileCode size={14} className="tree-ico ico-code" />;
}

function filterTree(node: TreeNode, queryLower: string, showIgnored: boolean): TreeNode | null {
  if (node.t === 'f') {
    if (node.ign && !showIgnored) return null;
    if (!queryLower) return node;
    const hay = `${node.p} ${node.title || ''}`.toLowerCase();
    return hay.includes(queryLower) ? node : null;
  }
  const filteredChildren: TreeNode[] = [];
  for (const child of node.ch || []) {
    const f = filterTree(child, queryLower, showIgnored);
    if (f) filteredChildren.push(f);
  }
  if (queryLower) {
    const selfMatch = node.p.toLowerCase().includes(queryLower) || node.n.toLowerCase().includes(queryLower);
    if (selfMatch && filteredChildren.length === 0) {
      return { ...node, ch: (node.ch || []).filter((c) => showIgnored || !c.ign) };
    }
    if (filteredChildren.length === 0) return null;
  }
  return { ...node, ch: filteredChildren };
}

interface TreeRowProps {
  node: TreeNode;
  depth: number;
  activePath: string;
  expandedDirs: Set<string>;
  forceExpand: boolean;
  onToggleDir: (dirPath: string) => void;
  onSelectPath: (relPath: string, isDir: boolean) => void;
}

const TreeRow: React.FC<TreeRowProps> = React.memo(
  ({ node, depth, activePath, expandedDirs, forceExpand, onToggleDir, onSelectPath }) => {
    const isDir = node.t === 'd';
    const isExpanded = isDir && (forceExpand || expandedDirs.has(node.p));
    const isCurrent = node.p === activePath;
    const padLeft = 10 + depth * 14;

    if (isDir) {
      return (
        <li>
          <div
            className={`tree-row tree-dir ${isCurrent ? 'current' : ''}`}
            style={{ paddingLeft: padLeft }}
            data-path={node.p}
          >
            <button
              type="button"
              className={`tree-tgl ${isExpanded ? 'open' : ''}`}
              aria-label={isExpanded ? `收起 ${node.n}` : `展开 ${node.n}`}
              aria-expanded={isExpanded}
              onClick={(e) => {
                e.stopPropagation();
                onToggleDir(node.p);
              }}
            >
              <ChevronRight size={13} />
            </button>
            <a
              className="tree-link"
              href={browseUrl(node.p)}
              title={node.p}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                if (!expandedDirs.has(node.p)) onToggleDir(node.p);
                onSelectPath(node.p, true);
              }}
            >
              {isExpanded ? <FolderOpen size={14} className="tree-ico ico-dir" /> : <Folder size={14} className="tree-ico ico-dir" />}
              <span className="tree-label">{node.n}</span>
            </a>
          </div>
          {isExpanded && node.ch && node.ch.length > 0 && (
            <ul className="tree-list">
              {node.ch.map((child) => (
                <TreeRow
                  key={child.p}
                  node={child}
                  depth={depth + 1}
                  activePath={activePath}
                  expandedDirs={expandedDirs}
                  forceExpand={forceExpand}
                  onToggleDir={onToggleDir}
                  onSelectPath={onSelectPath}
                />
              ))}
            </ul>
          )}
        </li>
      );
    }

    return (
      <li>
        <a
          className={`tree-row tree-leaf ${isCurrent ? 'current' : ''} ${node.ign ? 'is-ignored' : ''}`}
          style={{ paddingLeft: padLeft + 18 }}
          href={browseUrl(node.p)}
          data-path={node.p}
          title={node.title ? `${node.title} (${node.p})` : node.p}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            onSelectPath(node.p, false);
          }}
        >
          {fileIcon(node.n)}
          <span className="tree-label">{node.n}</span>
        </a>
      </li>
    );
  },
);

export const Sidebar: React.FC<SidebarProps> = React.memo(({
  tree,
  activePath,
  isHome,
  expandedDirs,
  onToggleDir,
  onSelectPath,
  onGoHome,
  onNewFile,
  mobileOpen,
  onCloseMobile,
  mobileExtras,
}) => {
  const [filterText, setFilterText] = useState('');
  const [showIgnored, setShowIgnored] = useState(false);
  const treeScrollRef = useRef<HTMLDivElement>(null);

  const handleSelectTreePath = useCallback(
    (p: string, isDir: boolean) => {
      onSelectPath(p, isDir);
      onCloseMobile();
    },
    [onSelectPath, onCloseMobile],
  );

  const queryLower = filterText.trim().toLowerCase();

  const displayedTree = useMemo(() => {
    if (!tree) return null;
    return filterTree(tree, queryLower, showIgnored);
  }, [tree, queryLower, showIgnored]);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseMobile();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileOpen, onCloseMobile]);

  // Smoothly scroll the active item into view only when it is outside the sidebar viewport.
  useEffect(() => {
    if (!activePath || !treeScrollRef.current) return;
    const container = treeScrollRef.current;
    const el = container.querySelector(`[data-path="${CSS.escape(activePath)}"]`) as HTMLElement | null;
    if (!el) return;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (eRect.top < cRect.top + 20 || eRect.bottom > cRect.bottom - 20) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [activePath]);

  return (
    <>
      {mobileOpen && <div className="sidebar-backdrop" onClick={onCloseMobile} />}
      <aside
        className={`sidebar ${mobileOpen ? 'mobile-open' : ''}`}
        aria-label="文件目录"
      >
        <div className="sidebar-head">
          <a
            className="brand"
            href={browseUrl('')}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.button !== 0) return;
              e.preventDefault();
              onGoHome();
            }}
          >
            <span>GPU<b>Works</b></span> <span className="brand-sub">artifacts</span>
          </a>
          <div className="sidebar-head-actions">
            <button
              type="button"
              className="icon-btn"
              title="新建 Markdown 文档"
              onClick={() => onNewFile()}
            >
              <Plus size={15} />
            </button>
            <button
              type="button"
              className="icon-btn mobile-only"
              aria-label="关闭目录"
              onClick={onCloseMobile}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="sidebar-quick">
          <button
            type="button"
            className={`sidebar-nav-btn ${isHome ? 'active' : ''}`}
            onClick={onGoHome}
          >
            <Clock size={14} />
            <span>最近更新 & 总览</span>
          </button>

          <div className="tree-filter-wrap">
            <Search size={13} className="tree-filter-ico" />
            <input
              type="text"
              className="tree-filter-input"
              placeholder="过滤文件或目录…"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setFilterText('');
              }}
            />
            {filterText && (
              <button
                type="button"
                className="tree-filter-clear"
                aria-label="清空过滤"
                onClick={() => setFilterText('')}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>

        <div className="tree-scroll" ref={treeScrollRef}>
          {!displayedTree ? (
            <div className="tree-empty">正在加载目录…</div>
          ) : !displayedTree.ch || displayedTree.ch.length === 0 ? (
            <div className="tree-empty">没有匹配的文件</div>
          ) : (
            <ul className="tree-list tree-root">
              {displayedTree.ch.map((child) => (
                <TreeRow
                  key={child.p}
                  node={child}
                  depth={0}
                  activePath={activePath}
                  expandedDirs={expandedDirs}
                  forceExpand={queryLower.length > 0}
                  onToggleDir={onToggleDir}
                  onSelectPath={handleSelectTreePath}
                />
              ))}
            </ul>
          )}
        </div>

        <div className="sidebar-foot">
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={showIgnored}
              onChange={(e) => setShowIgnored(e.target.checked)}
            />
            <span>显示已废弃文档 (.ignore)</span>
          </label>
          {mobileExtras}
        </div>
      </aside>
    </>
  );
});
