import React, { useState } from 'react';
import { Check, Copy, ExternalLink, Maximize2, Minimize2 } from 'lucide-react';
import type { FileMeta } from '../api';
import { formatBytes, formatRelativeTime } from '../utils/format';

interface HtmlViewProps {
  meta: FileMeta;
  rawUrl: string;
  gitlabUrl: string;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
}

export const HtmlView: React.FC<HtmlViewProps> = ({
  meta,
  rawUrl,
  gitlabUrl,
  sidebarCollapsed,
  onToggleSidebar,
}) => {
  const [copied, setCopied] = useState(false);

  const copyLink = () => {
    navigator.clipboard?.writeText(window.location.href).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="html-viewer">
      <div className="html-toolbar">
        <div className="html-toolbar-info">
          <span className="mono-path" title={meta.path}>{meta.name || meta.path}</span>
          <span className="meta-chip hide-sm">{formatBytes(meta.size)}</span>
          {meta.updated_at && <span className="meta-chip hide-sm">更新于 {formatRelativeTime(meta.updated_at)}</span>}
        </div>
        <div className="html-toolbar-actions">
          <button
            type="button"
            className="btn btn-ghost desktop-only"
            onClick={onToggleSidebar}
            title={sidebarCollapsed ? '展开左侧目录' : '收起左侧目录以获得更宽阅读区'}
          >
            {sidebarCollapsed ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            <span>{sidebarCollapsed ? '显示目录' : '宽屏阅读'}</span>
          </button>
          <button type="button" className="btn btn-ghost btn-sm-mobile" onClick={copyLink}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? '已复制' : '链接'}</span>
          </button>
          <a className="btn btn-ghost btn-sm-mobile" href={rawUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={14} />
            <span>新窗口</span>
          </a>
          {gitlabUrl && (
            <a className="btn btn-ghost hide-sm" href={gitlabUrl} target="_blank" rel="noopener noreferrer">
              <span>GitLab</span>
            </a>
          )}
        </div>
      </div>
      <iframe
        key={rawUrl}
        className="html-iframe"
        src={rawUrl}
        title={meta.name}
      />
    </div>
  );
};
