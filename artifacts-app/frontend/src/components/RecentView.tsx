import React, { useEffect, useState } from 'react';
import {
  Clock,
  ExternalLink,
  FileCode,
  FileImage,
  FileText,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  BookOpen,
} from 'lucide-react';
import { api, type CommitInfo, type FileMeta, type MetaInfo, type OpenMR } from '../api';
import { browseUrl, formatDateTime, formatRelativeTime } from '../utils/format';
import { MarkdownView } from './MarkdownView';

interface RecentViewProps {
  meta: MetaInfo | null;
  onSelectPath: (relPath: string) => void;
  onEditFile: (relPath: string) => void;
}

const SCOPES = [
  { id: '', label: '全部目录' },
  { id: 'work', label: 'work/' },
  { id: 'research', label: 'research/' },
  { id: 'archive', label: 'archive/' },
];

const KINDS = [
  { id: 'doc', label: '文档 & HTML' },
  { id: 'md', label: '仅 Markdown' },
  { id: 'html', label: '仅 HTML' },
  { id: '', label: '全部文件' },
];

export const RecentView: React.FC<RecentViewProps> = ({ meta, onSelectPath, onEditFile }) => {
  const [tab, setTab] = useState<'files' | 'commits' | 'readme' | 'mrs'>('files');
  const [scope, setScope] = useState('');
  const [kind, setKind] = useState('doc');
  const [files, setFiles] = useState<FileMeta[]>([]);
  const [commits, setCommits] = useState<CommitInfo[]>([]);
  const [loading, setLoading] = useState(true);

  const [readmeContent, setReadmeContent] = useState<string | null>(null);
  const [readmeMeta, setReadmeMeta] = useState<FileMeta | null>(null);
  const [mrs, setMrs] = useState<OpenMR[]>([]);
  const [mrsLoaded, setMrsLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .recent({ scope, kind, limit: 60, commits: 30 })
      .then((res) => {
        if (cancelled) return;
        setFiles(res.files || []);
        setCommits(res.commits || []);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scope, kind, meta?.short_commit]);

  useEffect(() => {
    if (tab === 'readme' && readmeContent === null) {
      api
        .file('README.md')
        .then((res) => {
          setReadmeContent(res.content || '');
          setReadmeMeta(res.meta);
        })
        .catch(() => setReadmeContent('未能加载 README.md'));
    }
    if (tab === 'mrs' && !mrsLoaded) {
      api
        .listMRs()
        .then((res) => setMrs(res.mrs || []))
        .finally(() => setMrsLoaded(true));
    }
  }, [tab, readmeContent, mrsLoaded]);

  return (
    <div className="page-container">
      <div className="home-hero">
        <div>
          <h1 className="home-title">GPUWorks Artifacts</h1>
          <p className="home-sub">
            工作计划、实测记录、文章草稿与 HTML 报告
            {meta && (
              <>
                {' '}· 共 <b>{meta.total_files.toLocaleString()}</b> 个文件 · 最新提交{' '}
                <code>{meta.short_commit}</code>（{formatRelativeTime(meta.head_timestamp)}）
              </>
            )}
          </p>
        </div>
      </div>

      <div className="tabs-bar">
        <button type="button" className={`tab-btn ${tab === 'files' ? 'active' : ''}`} onClick={() => setTab('files')}>
          <Clock size={15} />
          <span>最近更新</span>
        </button>
        <button type="button" className={`tab-btn ${tab === 'commits' ? 'active' : ''}`} onClick={() => setTab('commits')}>
          <GitCommitHorizontal size={15} />
          <span>最近提交</span>
        </button>
        <button type="button" className={`tab-btn ${tab === 'readme' ? 'active' : ''}`} onClick={() => setTab('readme')}>
          <BookOpen size={15} />
          <span>仓库总览 (README)</span>
        </button>
        <button type="button" className={`tab-btn ${tab === 'mrs' ? 'active' : ''}`} onClick={() => setTab('mrs')}>
          <GitPullRequest size={15} />
          <span>进行中的 MR</span>
        </button>
      </div>

      {tab === 'files' && (
        <div>
          <div className="filter-bar">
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
            <div className="seg-group">
              {KINDS.map((k) => (
                <button
                  key={k.id || 'all'}
                  type="button"
                  className={`seg-btn ${kind === k.id ? 'active' : ''}`}
                  onClick={() => setKind(k.id)}
                >
                  {k.label}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className="empty-box">加载中…</div>
          ) : files.length === 0 ? (
            <div className="empty-box">当前筛选条件下暂无文档</div>
          ) : (
            <div className="recent-list">
              {files.map((f) => (
                <a
                  key={f.path}
                  className="recent-item"
                  href={browseUrl(f.path)}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    onSelectPath(f.path);
                  }}
                >
                  <div className="recent-item-icon">
                    {f.is_markdown ? (
                      <FileText size={16} className="ico-md" />
                    ) : f.is_html ? (
                      <Globe size={16} className="ico-html" />
                    ) : f.is_image ? (
                      <FileImage size={16} className="ico-img" />
                    ) : (
                      <FileCode size={16} className="ico-code" />
                    )}
                  </div>
                  <div className="recent-item-body">
                    <div className="recent-item-title-row">
                      <span className="recent-item-title">{f.title || f.name}</span>
                      {f.status && <span className={`badge status-${f.status}`}>{f.status}</span>}
                    </div>
                    <div className="recent-item-path">{f.path}</div>
                    {f.last_commit_msg && <div className="recent-item-msg">{f.last_commit_msg}</div>}
                  </div>
                  <div className="recent-item-meta">
                    <span className="recent-item-time" title={formatDateTime(f.updated_at)}>
                      {formatRelativeTime(f.updated_at)}
                    </span>
                    {f.last_author && <span className="recent-item-author">{f.last_author}</span>}
                  </div>
                </a>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'commits' && (
        <div className="commit-list">
          {commits.map((c) => (
            <div key={c.sha} className="commit-card">
              <div className="commit-head">
                <span className="commit-subject">{c.subject}</span>
                <span className="commit-meta">
                  <code>{c.short_sha}</code> · {c.author} ·{' '}
                  <span title={formatDateTime(c.timestamp)}>{formatRelativeTime(c.timestamp)}</span>
                </span>
              </div>
              {c.files && c.files.length > 0 && (
                <div className="commit-files">
                  {c.files.slice(0, 12).map((fp) => (
                    <a
                      key={fp}
                      className="file-chip"
                      href={browseUrl(fp)}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.button !== 0) return;
                        e.preventDefault();
                        onSelectPath(fp);
                      }}
                    >
                      {fp}
                    </a>
                  ))}
                  {c.files.length > 12 && <span className="file-chip muted">+{c.files.length - 12} 个文件</span>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === 'readme' && (
        <div className="readme-tab-wrap">
          {readmeContent === null ? (
            <div className="empty-box">正在加载 README.md…</div>
          ) : (
            <MarkdownView
              docPath="README.md"
              content={readmeContent}
              fileMeta={readmeMeta}
              siteMeta={meta}
              gitlabUrl={meta ? `${meta.gitlab_url}/${meta.artifacts_project}/-/blob/${meta.branch}/README.md` : ''}
              onNavigate={onSelectPath}
              onEdit={() => onEditFile('README.md')}
              embedded
            />
          )}
        </div>
      )}

      {tab === 'mrs' && (
        <div className="commit-list">
          {!mrsLoaded ? (
            <div className="empty-box">正在获取进行中的 MR…</div>
          ) : mrs.length === 0 ? (
            <div className="empty-box">当前没有未合并的 Merge Request</div>
          ) : (
            mrs.map((mr) => (
              <a
                key={mr.iid}
                href={mr.web_url}
                target="_blank"
                rel="noopener noreferrer"
                className="recent-item"
              >
                <div className="recent-item-icon">
                  <GitPullRequest size={16} className="ico-md" />
                </div>
                <div className="recent-item-body">
                  <div className="recent-item-title-row">
                    <span className="recent-item-title">
                      !{mr.iid} {mr.title}
                    </span>
                    <ExternalLink size={13} className="muted-ico" />
                  </div>
                  <div className="recent-item-path">分支：{mr.source_branch}</div>
                </div>
                <div className="recent-item-meta">
                  <span className="recent-item-time">{formatRelativeTime(mr.updated_at)}</span>
                  <span className="recent-item-author">{mr.author_name || mr.author_username}</span>
                </div>
              </a>
            ))
          )}
        </div>
      )}
    </div>
  );
};
