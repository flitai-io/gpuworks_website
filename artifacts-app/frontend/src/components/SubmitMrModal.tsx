import React, { useState } from 'react';
import { CheckCircle2, ExternalLink, GitPullRequest, Loader2, X } from 'lucide-react';
import {
  api,
  type PendingAttachment,
  type SubmitMRResponse,
} from '../api';
import { basename } from '../utils/format';

interface SubmitMrModalProps {
  open: boolean;
  mode: 'edit' | 'create';
  docPath: string;
  content: string;
  baseCommit: string;
  attachments: PendingAttachment[];
  onClose: () => void;
  onSuccess: (res: SubmitMRResponse) => void;
}

export const SubmitMrModal: React.FC<SubmitMrModalProps> = ({
  open,
  mode,
  docPath,
  content,
  baseCommit,
  attachments,
  onClose,
  onSuccess,
}) => {
  const defaultTitle = mode === 'create' ? `docs: add ${basename(docPath)}` : `docs: update ${basename(docPath)}`;
  const [title, setTitle] = useState(defaultTitle);
  const [commitMsg, setCommitMsg] = useState(defaultTitle);
  const [description, setDescription] = useState('');
  const [branch, setBranch] = useState('');
  const [force, setForce] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [result, setResult] = useState<SubmitMRResponse | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    setConflict(false);
    try {
      const res = await api.submitMR({
        mode,
        path: docPath,
        content,
        base_commit: baseCommit,
        force,
        title: title.trim() || defaultTitle,
        commit_message: commitMsg.trim() || title.trim() || defaultTitle,
        description: description.trim(),
        branch: branch.trim(),
        attachments: attachments.map((a) => ({
          path: a.repoPath,
          base64_content: a.base64Content,
        })),
      });
      setResult(res);
      onSuccess(res);
    } catch (err: any) {
      if (err?.status === 409) {
        setConflict(true);
      }
      setError(err?.message || '提交 MR 失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card mr-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title-row">
            <GitPullRequest size={18} className="ico-md" />
            <h3>{result ? 'Merge Request 已创建' : '提交到 GitLab Merge Request'}</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        {result ? (
          <div className="modal-body">
            <div className="success-banner">
              <CheckCircle2 size={20} />
              <div>
                <div className="success-title">
                  !{result.iid} {result.title}
                </div>
                <div className="success-sub">
                  分支 <code>{result.branch}</code> → <code>master</code>（commit <code>{result.commit_sha.slice(0, 8)}</code>）
                </div>
              </div>
            </div>
            <p className="muted-note">
              MR 在 GitLab 合并后，Artifacts 站会在约 1 分钟内自动同步（也可点击顶部「同步」立即刷新）。
            </p>
            <div className="modal-footer">
              <button type="button" className="btn btn-ghost" onClick={onClose}>
                关闭
              </button>
              <a className="btn btn-primary" href={result.web_url} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={14} />
                <span>在 GitLab 查看并合并 MR</span>
              </a>
            </div>
          </div>
        ) : (
          <form className="modal-body" onSubmit={handleSubmit}>
            <div className="form-summary-box">
              <div>
                <strong>目标操作：</strong>
                {mode === 'create' ? '新建文件' : '更新文件'} <code>{docPath}</code>
              </div>
              {attachments.length > 0 && (
                <div>
                  <strong>附带图片：</strong>
                  {attachments.map((a) => (
                    <code key={a.repoPath} className="inline-code-gap">
                      {a.repoPath}
                    </code>
                  ))}
                </div>
              )}
              <div className="muted-note">所有网页改动均自动创建独立分支并提交 MR，不会直接推送到 master。</div>
            </div>

            <label className="form-field">
              <span>MR 标题</span>
              <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required />
            </label>

            <label className="form-field">
              <span>Commit 说明</span>
              <input type="text" value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} required />
            </label>

            <label className="form-field">
              <span>MR 描述（可选）</span>
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="补充改动背景或审阅要点…"
              />
            </label>

            <label className="form-field">
              <span>分支名（可选，留空自动生成 web-edit/...）</span>
              <input
                type="text"
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                placeholder="留空自动生成"
              />
            </label>

            {error && <div className="form-error">{error}</div>}

            {conflict && (
              <label className="checkbox-inline conflict-box">
                <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                <span>目标文件在 master 上已有更新，我确认以当前编辑器内容创建 MR</span>
              </label>
            )}

            <div className="modal-footer">
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={submitting}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? <Loader2 size={14} className="spin" /> : <GitPullRequest size={14} />}
                <span>{submitting ? '正在创建分支与 MR…' : '创建 Merge Request'}</span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
