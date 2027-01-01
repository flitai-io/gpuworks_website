import React, { useEffect, useRef, useState } from 'react';
import { FileCode, FileImage, FileText, Globe, Search, X } from 'lucide-react';
import { api, type SearchHit } from '../api';
import { formatRelativeTime } from '../utils/format';

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  onSelect: (relPath: string) => void;
}

const SCOPES = [
  { id: '', label: '全部' },
  { id: 'work', label: 'work' },
  { id: 'research', label: 'research' },
  { id: 'archive', label: 'archive' },
];

export const SearchModal: React.FC<SearchModalProps> = ({ open, onClose, onSelect }) => {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setActiveIdx(0);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      api
        .search({ q: trimmed, scope, includeIgnored, limit: 50 })
        .then((res) => {
          if (cancelled) return;
          setHits(res.hits || []);
          setActiveIdx(0);
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 140);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, scope, includeIgnored]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => Math.min(i + 1, Math.max(0, hits.length - 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && hits[activeIdx]) {
      e.preventDefault();
      onSelect(hits[activeIdx].path);
      onClose();
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card search-modal" onClick={(e) => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <div className="search-input-row">
          <Search size={18} className="muted-ico" />
          <input
            ref={inputRef}
            type="text"
            className="search-main-input"
            placeholder="搜索文件名、路径、Markdown 标题或正文（支持多关键词空格分隔）…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" className="icon-btn" onClick={() => setQuery('')} aria-label="清空">
              <X size={16} />
            </button>
          )}
          <button type="button" className="icon-btn search-close-btn" onClick={onClose} aria-label="关闭">
            <span className="kbd-hint desktop-only">ESC</span>
            <span className="mobile-only search-cancel-text">取消</span>
          </button>
        </div>

        <div className="search-filters">
          <div className="seg-group">
            {SCOPES.map((s) => (
              <button
                key={s.id || 'all'}
                type="button"
                className={`seg-btn ${scope === s.id ? 'active' : ''}`}
                onClick={() => setScope(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={includeIgnored}
              onChange={(e) => setIncludeIgnored(e.target.checked)}
            />
            <span>包含已废弃 (.ignore)</span>
          </label>
        </div>

        <div className="search-results">
          {!query.trim() ? (
            <div className="search-placeholder">
              输入关键词即可实时搜索全仓 8000+ 文件与 2000+ 篇 Markdown 正文。支持中文、英文、路径片段。
            </div>
          ) : loading ? (
            <div className="search-placeholder">搜索中…</div>
          ) : hits.length === 0 ? (
            <div className="search-placeholder">未找到与 “{query}” 匹配的文件或内容</div>
          ) : (
            hits.map((hit, idx) => (
              <button
                key={hit.path}
                type="button"
                className={`search-hit ${idx === activeIdx ? 'active' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  onSelect(hit.path);
                  onClose();
                }}
              >
                <div className="search-hit-top">
                  <span className="search-hit-icon">
                    {hit.is_markdown ? (
                      <FileText size={15} className="ico-md" />
                    ) : hit.is_html ? (
                      <Globe size={15} className="ico-html" />
                    ) : hit.is_image ? (
                      <FileImage size={15} className="ico-img" />
                    ) : (
                      <FileCode size={15} className="ico-code" />
                    )}
                  </span>
                  <span className="search-hit-title">{hit.title || hit.name}</span>
                  {hit.status && <span className={`badge status-${hit.status}`}>{hit.status}</span>}
                  <span className="search-hit-match">
                    {hit.match_type === 'title' ? '标题' : hit.match_type === 'content' ? '正文' : '路径'}
                  </span>
                  <span className="search-hit-time">{formatRelativeTime(hit.updated_at)}</span>
                </div>
                <div className="search-hit-path">{hit.path}</div>
                {hit.snippet && <div className="search-hit-snippet">{hit.snippet}</div>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
