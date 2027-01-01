import React, { useEffect, useMemo, useRef, useState } from 'react';
import { diffLines } from 'diff';
import {
  Bold,
  Code,
  Columns2,
  Eye,
  FileDiff,
  GitPullRequest,
  Heading2,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  Loader2,
  Paperclip,
  PenLine,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  type AuthMeResponse,
  type MetaInfo,
  type PendingAttachment,
} from '../api';
import { dirname, formatBytes } from '../utils/format';
import { renderMarkdown } from '../utils/markdown';
import { MarkdownBody } from './MarkdownBody';

interface EditorViewProps {
  mode: 'edit' | 'create';
  docPath: string;
  initialContent: string;
  baseCommit: string;
  siteMeta: MetaInfo | null;
  auth: AuthMeResponse | null;
  onCancel: () => void;
  onOpenSubmitMR: (content: string, attachments: PendingAttachment[]) => void;
  onTriggerLogin: () => void;
}

type ImageTarget = 'repo' | 'freeimage' | 'picui';
type ViewMode = 'split' | 'edit' | 'preview' | 'diff';

function draftKey(mode: string, docPath: string): string {
  return `gw_artifacts_draft:${mode}:${docPath}`;
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function makeImageFilename(file: File): string {
  const now = new Date();
  const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate(),
  ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(
    now.getMinutes(),
  ).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  const rand = Math.random().toString(36).slice(2, 6);
  let ext = '.png';
  const m = (file.name || '').match(/(\.[a-zA-Z0-9]+)$/);
  if (m) {
    ext = m[1].toLowerCase();
  } else if (file.type === 'image/jpeg') {
    ext = '.jpg';
  } else if (file.type === 'image/webp') {
    ext = '.webp';
  } else if (file.type === 'image/gif') {
    ext = '.gif';
  } else if (file.type === 'image/svg+xml') {
    ext = '.svg';
  }
  const stem = (file.name || '')
    .replace(/\.[a-zA-Z0-9]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return stem && stem !== 'image' ? `${stem}-${ts}-${rand}${ext}` : `img-${ts}-${rand}${ext}`;
}

export const EditorView: React.FC<EditorViewProps> = ({
  mode,
  docPath,
  initialContent,
  siteMeta,
  auth,
  onCancel,
  onOpenSubmitMR,
  onTriggerLogin,
}) => {
  const storageKey = draftKey(mode, docPath);
  const [content, setContent] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved !== null) return saved;
    } catch {
      // ignore storage errors
    }
    return initialContent;
  });
  const [restoredDraft, setRestoredDraft] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      return saved !== null && saved !== initialContent;
    } catch {
      return false;
    }
  });
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    typeof window !== 'undefined' && window.innerWidth <= 900 ? 'edit' : 'split',
  );
  const [imageTarget, setImageTarget] = useState<ImageTarget>('repo');
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [dragOver, setDragOver] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const availableHosts = auth?.image_hosts || siteMeta?.image_hosts || [];
  const hasDirty = content !== initialContent || attachments.length > 0;

  // Auto-save draft to localStorage so OAuth redirects or accidental reloads never lose edits.
  useEffect(() => {
    try {
      if (content === initialContent) {
        localStorage.removeItem(storageKey);
      } else {
        localStorage.setItem(storageKey, content);
      }
    } catch {
      // ignore quota errors
    }
  }, [content, initialContent, storageKey]);

  const [previewContent, setPreviewContent] = useState(content);
  useEffect(() => {
    const timer = window.setTimeout(() => setPreviewContent(content), 180);
    return () => window.clearTimeout(timer);
  }, [content]);

  const rendered = useMemo(
    () =>
      renderMarkdown(previewContent, docPath, {
        meta: siteMeta,
        pendingAttachments: attachments,
      }),
    [previewContent, docPath, siteMeta, attachments],
  );

  const diffChunks = useMemo(() => {
    if (viewMode !== 'diff') return [];
    return diffLines(initialContent, content);
  }, [viewMode, initialContent, content]);

  const insertAtCursor = (before: string, after = '', placeholder = '') => {
    const ta = textareaRef.current;
    if (!ta) {
      setContent((prev) => prev + before + placeholder + after);
      return;
    }
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const selected = content.slice(start, end) || placeholder;
    const next = content.slice(0, start) + before + selected + after + content.slice(end);
    setContent(next);
    requestAnimationFrame(() => {
      ta.focus();
      const cursorStart = start + before.length;
      const cursorEnd = cursorStart + selected.length;
      ta.setSelectionRange(cursorStart, cursorEnd);
    });
  };

  const handleImageFiles = async (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(f.name));
    if (imgs.length === 0) return;

    setUploadError('');

    if (imageTarget === 'repo') {
      const baseDir = dirname(docPath);
      const inserted: string[] = [];
      const newAtts: PendingAttachment[] = [];
      for (const file of imgs) {
        if (file.size > 10 * 1024 * 1024) {
          setUploadError(`图片 ${file.name} 超过 10 MB 上限`);
          continue;
        }
        const dataUrl = await readFileAsDataURL(file);
        const commaIdx = dataUrl.indexOf(',');
        const base64Content = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        const fname = makeImageFilename(file);
        const relPath = `images/${fname}`;
        const repoPath = baseDir ? `${baseDir}/${relPath}` : relPath;
        newAtts.push({
          repoPath,
          relPath,
          previewUrl: dataUrl,
          base64Content,
          size: file.size,
        });
        const alt = file.name.replace(/\.[^.]+$/, '') || 'image';
        inserted.push(`![${alt}](${relPath})`);
      }
      if (newAtts.length > 0) {
        setAttachments((prev) => [...prev, ...newAtts]);
        insertAtCursor('\n' + inserted.join('\n') + '\n');
      }
      return;
    }

    // Upload to external image host (freeimage / picui) via backend proxy.
    if (!auth?.authenticated) {
      setUploadError('上传到外部图床前请先使用 GitLab 登录（当前编辑草稿会自动保留）');
      return;
    }

    setUploading(true);
    try {
      const lines: string[] = [];
      for (const file of imgs) {
        const res = await api.uploadImage(imageTarget, file);
        const alt = file.name.replace(/\.[^.]+$/, '') || 'image';
        lines.push(`![${alt}](${res.url})`);
      }
      if (lines.length > 0) {
        insertAtCursor('\n' + lines.join('\n') + '\n');
      }
    } catch (err: any) {
      setUploadError(err?.message || '上传图床失败');
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleImageFiles(files);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.dataTransfer?.files || []).filter(
      (f) => f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(f.name),
    );
    setDragOver(false);
    if (files.length > 0) {
      e.preventDefault();
      void handleImageFiles(files);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      insertAtCursor('  ');
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (auth?.authenticated) {
        onOpenSubmitMR(content, attachments);
      }
    }
  };

  const resetDraft = () => {
    setContent(initialContent);
    setAttachments([]);
    setRestoredDraft(false);
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // ignore
    }
  };

  return (
    <div className="editor-shell">
      <div className="editor-topbar">
        <div className="editor-topbar-left">
          <span className="editor-badge">{mode === 'create' ? '新建文档' : '编辑文档'}</span>
          <span className="mono-path">{docPath}</span>
          {restoredDraft && (
            <span className="draft-pill">
              已恢复本地草稿
              <button type="button" className="link-inline" onClick={resetDraft} title="放弃本地草稿并还原">
                还原
              </button>
            </span>
          )}
        </div>

        <div className="editor-topbar-right">
          <div className="seg-group">
            <button
              type="button"
              className={`seg-btn desktop-only ${viewMode === 'split' ? 'active' : ''}`}
              onClick={() => setViewMode('split')}
              title="分屏预览"
            >
              <Columns2 size={14} />
              <span>分屏</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${viewMode === 'edit' ? 'active' : ''}`}
              onClick={() => setViewMode('edit')}
              title="纯编辑"
            >
              <PenLine size={14} />
              <span>源码</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${viewMode === 'preview' ? 'active' : ''}`}
              onClick={() => setViewMode('preview')}
              title="纯预览"
            >
              <Eye size={14} />
              <span>预览</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${viewMode === 'diff' ? 'active' : ''}`}
              onClick={() => setViewMode('diff')}
              title="与 master 原文对比"
            >
              <FileDiff size={14} />
              <span>Diff</span>
            </button>
          </div>

          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            <X size={14} />
            <span>取消</span>
          </button>

          {auth?.authenticated ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!hasDirty && mode === 'edit'}
              onClick={() => onOpenSubmitMR(content, attachments)}
            >
              <GitPullRequest size={14} />
              <span>提交 MR</span>
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onTriggerLogin}>
              <GitPullRequest size={14} />
              <span>登录 GitLab 以提交 MR</span>
            </button>
          )}
        </div>
      </div>

      <div className="editor-toolbar">
        <div className="editor-format-btns">
          <button type="button" className="icon-btn" title="标题" onClick={() => insertAtCursor('## ', '', '标题')}>
            <Heading2 size={15} />
          </button>
          <button type="button" className="icon-btn" title="粗体" onClick={() => insertAtCursor('**', '**', '加粗文本')}>
            <Bold size={15} />
          </button>
          <button type="button" className="icon-btn" title="斜体" onClick={() => insertAtCursor('*', '*', '斜体文本')}>
            <Italic size={15} />
          </button>
          <button type="button" className="icon-btn" title="代码块" onClick={() => insertAtCursor('\n```\n', '\n```\n', 'code')}>
            <Code size={15} />
          </button>
          <button type="button" className="icon-btn" title="链接" onClick={() => insertAtCursor('[', '](https://)', '链接文字')}>
            <Link2 size={15} />
          </button>
          <button type="button" className="icon-btn" title="列表" onClick={() => insertAtCursor('\n- ', '', '列表项')}>
            <List size={15} />
          </button>
          {hasDirty && (
            <button type="button" className="icon-btn" title="重置为初始内容" onClick={resetDraft}>
              <RotateCcw size={14} />
            </button>
          )}
        </div>

        <div className="editor-img-controls">
          <span className="img-target-label">粘贴/拖入图片：</span>
          <select
            className="select-sm"
            value={imageTarget}
            onChange={(e) => setImageTarget(e.target.value as ImageTarget)}
          >
            <option value="repo">随 MR 存入仓库 (images/)</option>
            {availableHosts.includes('freeimage') && <option value="freeimage">图床：freeimage.host (iili.io)</option>}
            {availableHosts.includes('picui') && <option value="picui">图床：picui.cn</option>}
          </select>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? <Loader2 size={14} className="spin" /> : <ImageIcon size={14} />}
            <span>{uploading ? '上传中…' : '插入图片'}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              const list = Array.from(e.target.files || []);
              e.target.value = '';
              void handleImageFiles(list);
            }}
          />
        </div>
      </div>

      {uploadError && (
        <div className="editor-alert error">
          <span>{uploadError}</span>
          <button type="button" className="icon-btn" onClick={() => setUploadError('')}>
            <X size={14} />
          </button>
        </div>
      )}

      {attachments.length > 0 && (
        <div className="attachments-bar">
          <Paperclip size={13} />
          <span>随 MR 提交的图片 ({attachments.length})：</span>
          {attachments.map((att) => (
            <span key={att.repoPath} className="att-chip">
              <img src={att.previewUrl} alt="" />
              <span>{att.relPath}</span>
              <span className="att-size">{formatBytes(att.size)}</span>
              <button
                type="button"
                aria-label="移除图片"
                onClick={() => setAttachments((prev) => prev.filter((x) => x.repoPath !== att.repoPath))}
              >
                <Trash2 size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className={`editor-panes mode-${viewMode}`}>
        {(viewMode === 'split' || viewMode === 'edit') && (
          <div className={`editor-input-pane ${dragOver ? 'drag-over' : ''}`}>
            <textarea
              ref={textareaRef}
              className="editor-textarea"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onPaste={handlePaste}
              onDrop={handleDrop}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onKeyDown={handleKeyDown}
              spellCheck={false}
              placeholder="在此编写 Markdown，支持直接粘贴截图或拖入图片…"
            />
          </div>
        )}

        {(viewMode === 'split' || viewMode === 'preview') && (
          <div className="editor-preview-pane">
            <MarkdownBody rendered={rendered} />
          </div>
        )}

        {viewMode === 'diff' && (
          <div className="editor-diff-pane">
            {diffChunks.every((c) => !c.added && !c.removed) ? (
              <div className="empty-box">当前内容与 master 原文一致，无文本变更。</div>
            ) : (
              <pre className="diff-pre">
                {diffChunks.map((part, idx) => (
                  <span
                    key={idx}
                    className={part.added ? 'diff-add' : part.removed ? 'diff-del' : 'diff-ctx'}
                  >
                    {part.value}
                  </span>
                ))}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
