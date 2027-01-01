import React, { useMemo, useState } from 'react';
import hljs from '../utils/hljs';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileCode,
  FileImage,
  FileText,
  Folder,
  Globe,
  Plus,
} from 'lucide-react';
import type { DirResponse, FileResponse, MetaInfo } from '../api';
import { browseUrl, formatBytes, formatDateTime, formatRelativeTime } from '../utils/format';
import { MarkdownView } from './MarkdownView';

interface FileViewProps {
  file: FileResponse;
}

export const FileView: React.FC<FileViewProps> = ({ file }) => {
  const [copied, setCopied] = useState(false);

  const highlighted = useMemo(() => {
    if (file.kind !== 'text' || !file.content) return '';
    const ext = (file.meta.ext || '').replace(/^\./, '');
    if (ext && hljs.getLanguage(ext)) {
      return hljs.highlight(file.content, { language: ext }).value;
    }
    try {
      return hljs.highlightAuto(file.content).value;
    } catch {
      return '';
    }
  }, [file]);

  const copyContent = () => {
    if (!file.content) return;
    navigator.clipboard?.writeText(file.content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="page-container">
      <div className="file-header-bar">
        <div>
          <h2 className="file-title">{file.meta.name}</h2>
          <div className="doc-meta-row">
            <span className="mono-path">{file.meta.path}</span>
            <span className="meta-chip">{formatBytes(file.meta.size)}</span>
            {file.meta.updated_at && (
              <span className="meta-chip" title={formatDateTime(file.meta.updated_at)}>
                更新于 {formatRelativeTime(file.meta.updated_at)}
              </span>
            )}
          </div>
        </div>
        <div className="doc-actions">
          {file.kind === 'text' && file.content && (
            <button type="button" className="btn btn-ghost" onClick={copyContent}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? '已复制' : '复制内容'}</span>
            </button>
          )}
          <a className="btn btn-ghost" href={file.raw_url} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={14} />
            <span>原文</span>
          </a>
          <a className="btn btn-ghost" href={file.raw_url} download={file.meta.name}>
            <Download size={14} />
            <span>下载</span>
          </a>
          {file.gitlab_url && (
            <a className="btn btn-ghost" href={file.gitlab_url} target="_blank" rel="noopener noreferrer">
              <span>GitLab</span>
            </a>
          )}
        </div>
      </div>

      {file.kind === 'image' && (
        <div className="image-stage">
          <img src={file.raw_url} alt={file.meta.name} />
        </div>
      )}

      {file.kind === 'text' && (
        <div className="code-viewer">
          <pre className="code-block">
            {highlighted ? (
              <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
            ) : (
              <code>{file.content}</code>
            )}
          </pre>
        </div>
      )}

      {file.kind === 'binary' && (
        <div className="empty-box">
          <p>{file.too_large ? '该文件超过 2 MB，暂不在网页内直接展开。' : '二进制文件暂不支持文本预览。'}</p>
          <a className="btn btn-primary" href={file.raw_url} download={file.meta.name}>
            <Download size={14} />
            <span>下载 {file.meta.name} ({formatBytes(file.meta.size)})</span>
          </a>
        </div>
      )}
    </div>
  );
};

interface DirViewProps {
  dir: DirResponse;
  siteMeta: MetaInfo | null;
  onSelectPath: (relPath: string, isDir: boolean) => void;
  onEditFile: (relPath: string) => void;
  onNewFile: (dirPath: string) => void;
}

export const DirView: React.FC<DirViewProps> = ({
  dir,
  siteMeta,
  onSelectPath,
  onEditFile,
  onNewFile,
}) => {
  return (
    <div className="page-container">
      <div className="dir-header">
        <div>
          <h1 className="dir-title">{dir.path || 'artifacts/'}</h1>
          <div className="doc-meta-row">
            <span className="meta-chip">{dir.entries.length} 项</span>
          </div>
        </div>
        <div className="doc-actions">
          <button type="button" className="btn btn-primary" onClick={() => onNewFile(dir.path)}>
            <Plus size={14} />
            <span>在此新建 Markdown</span>
          </button>
          {dir.gitlab_url && (
            <a className="btn btn-ghost" href={dir.gitlab_url} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={14} />
              <span>GitLab</span>
            </a>
          )}
        </div>
      </div>

      <div className="dir-table-wrap">
        <table className="dir-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>标题 / 状态</th>
              <th>大小</th>
              <th>最后更新</th>
            </tr>
          </thead>
          <tbody>
            {dir.entries.map((entry) => (
              <tr key={entry.path} className={entry.ignored ? 'is-ignored' : ''}>
                <td>
                  <a
                    className="dir-entry-link"
                    href={browseUrl(entry.path)}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                      e.preventDefault();
                      onSelectPath(entry.path, entry.type === 'dir');
                    }}
                  >
                    {entry.type === 'dir' ? (
                      <Folder size={15} className="ico-dir" />
                    ) : entry.is_markdown ? (
                      <FileText size={15} className="ico-md" />
                    ) : entry.is_html ? (
                      <Globe size={15} className="ico-html" />
                    ) : entry.is_image ? (
                      <FileImage size={15} className="ico-img" />
                    ) : (
                      <FileCode size={15} className="ico-code" />
                    )}
                    <span>{entry.name}</span>
                  </a>
                </td>
                <td className="dir-entry-title">
                  {entry.title && <span>{entry.title}</span>}
                  {entry.status && <span className={`badge status-${entry.status}`}>{entry.status}</span>}
                </td>
                <td className="muted-cell">{entry.type === 'file' && entry.size != null ? formatBytes(entry.size) : '—'}</td>
                <td className="muted-cell" title={formatDateTime(entry.updated_at)}>
                  {formatRelativeTime(entry.updated_at)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="dir-mobile-list">
        {dir.entries.map((entry) => (
          <a
            key={entry.path}
            className={`dir-mobile-item ${entry.ignored ? 'is-ignored' : ''}`}
            href={browseUrl(entry.path)}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
              e.preventDefault();
              onSelectPath(entry.path, entry.type === 'dir');
            }}
          >
            <div className="dir-mobile-icon">
              {entry.type === 'dir' ? (
                <Folder size={16} className="ico-dir" />
              ) : entry.is_markdown ? (
                <FileText size={16} className="ico-md" />
              ) : entry.is_html ? (
                <Globe size={16} className="ico-html" />
              ) : entry.is_image ? (
                <FileImage size={16} className="ico-img" />
              ) : (
                <FileCode size={16} className="ico-code" />
              )}
            </div>
            <div className="dir-mobile-body">
              <div className="dir-mobile-top">
                <span className="dir-mobile-name">{entry.name}</span>
                {entry.status && <span className={`badge status-${entry.status}`}>{entry.status}</span>}
              </div>
              {entry.title && entry.title !== entry.name && (
                <div className="dir-mobile-title">{entry.title}</div>
              )}
              <div className="dir-mobile-meta">
                {entry.type === 'file' && entry.size != null && <span>{formatBytes(entry.size)}</span>}
                {entry.updated_at && <span>{formatRelativeTime(entry.updated_at)}</span>}
              </div>
            </div>
          </a>
        ))}
      </div>

      {dir.readme_path && dir.readme_content !== undefined && (
        <div className="dir-readme-card">
          <div className="dir-readme-label">README.md</div>
          <MarkdownView
            docPath={dir.readme_path}
            content={dir.readme_content}
            fileMeta={dir.readme_meta || null}
            siteMeta={siteMeta}
            gitlabUrl={
              siteMeta
                ? `${siteMeta.gitlab_url}/${siteMeta.artifacts_project}/-/blob/${siteMeta.branch}/${dir.readme_path}`
                : ''
            }
            onNavigate={(p) => onSelectPath(p, false)}
            onEdit={() => onEditFile(dir.readme_path!)}
            embedded
          />
        </div>
      )}
    </div>
  );
};
