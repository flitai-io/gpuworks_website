import React, { useState } from 'react';
import { FilePlus2, X } from 'lucide-react';

interface NewFileModalProps {
  open: boolean;
  initialDir: string;
  onClose: () => void;
  onCreate: (relPath: string, initialContent: string) => void;
}

export const NewFileModal: React.FC<NewFileModalProps> = ({ open, initialDir, onClose, onCreate }) => {
  const today = new Date().toISOString().slice(0, 10);
  const [dir, setDir] = useState(initialDir || `work/${today}-`);
  const [filename, setFilename] = useState('README.md');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanDir = dir.trim().replace(/^\/+|\/+$/g, '');
    let cleanName = filename.trim().replace(/^\/+/, '');
    if (!cleanName) {
      setError('请填写文件名');
      return;
    }
    if (!cleanName.toLowerCase().endsWith('.md')) {
      cleanName += '.md';
    }
    if (cleanDir.includes('..') || cleanName.includes('..')) {
      setError('路径不能包含 ..');
      return;
    }
    const relPath = cleanDir ? `${cleanDir}/${cleanName}` : cleanName;
    const heading = title.trim() || cleanName.replace(/\.md$/i, '');
    const template = `---\ntitle: ${JSON.stringify(heading)}\nstatus: active\ncreated: ${today}\nupdated: ${today}\n---\n\n# ${heading}\n\n`;
    onCreate(relPath, template);
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card newfile-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title-row">
            <FilePlus2 size={18} className="ico-md" />
            <h3>新建 Markdown 文档</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSubmit}>
          <label className="form-field">
            <span>目录路径（相对 artifacts/ 根目录，留空表示根目录）</span>
            <input
              type="text"
              value={dir}
              onChange={(e) => setDir(e.target.value)}
              placeholder={`work/${today}-topic`}
            />
          </label>

          <label className="form-field">
            <span>文件名（自动补 .md 后缀）</span>
            <input
              type="text"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              placeholder="plan.md"
              required
            />
          </label>

          <label className="form-field">
            <span>文档标题（可选）</span>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="输入文档主标题…"
            />
          </label>

          {error && <div className="form-error">{error}</div>}

          <div className="modal-footer">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary">
              打开编辑器
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
