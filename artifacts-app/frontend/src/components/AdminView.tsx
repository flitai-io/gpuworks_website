import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Building2,
  HardDrive,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  api,
  type AccessPolicy,
  type AuditQueryResult,
  type DeptInfo,
  type DingTalkUser,
} from '../api';
import { formatBytes, formatDateTime } from '../utils/format';

interface AdminViewProps {
  currentUser?: DingTalkUser;
  onBackHome: () => void;
  showToast: (msg: string) => void;
}

const EVENT_LABELS: Record<string, { label: string; cls: string }> = {
  view: { label: '浏览', cls: 'ev-view' },
  search: { label: '搜索', cls: 'ev-search' },
  login: { label: '登录', cls: 'ev-login' },
  login_fail: { label: '登录失败', cls: 'ev-deny' },
  denied: { label: '无权限', cls: 'ev-deny' },
  logout: { label: '退出', cls: 'ev-muted' },
  mr_submit: { label: '提交MR', cls: 'ev-mr' },
  admin_op: { label: '管理变更', cls: 'ev-admin' },
};

function fmtUnix(ts: number): string {
  if (!ts) return '-';
  return formatDateTime(new Date(ts * 1000).toISOString());
}

export const AdminView: React.FC<AdminViewProps> = ({ currentUser, onBackHome, showToast }) => {
  const [tab, setTab] = useState<'policy' | 'audit'>('policy');

  // Policy state
  const [policy, setPolicy] = useState<AccessPolicy | null>(null);
  const [depts, setDepts] = useState<DeptInfo[]>([]);
  const [deptLoading, setDeptLoading] = useState(false);
  const [deptFilter, setDeptFilter] = useState('');
  const [manualDeptName, setManualDeptName] = useState('');
  const [includeChildren, setIncludeChildren] = useState(true);
  const [newUserName, setNewUserName] = useState('');
  const [busy, setBusy] = useState(false);
  const [policyError, setPolicyError] = useState('');

  // Audit state
  const [auditData, setAuditData] = useState<AuditQueryResult | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditDays, setAuditDays] = useState(30);
  const [auditType, setAuditType] = useState('');
  const [auditUser, setAuditUser] = useState('');
  const [auditPath, setAuditPath] = useState('');

  const loadPolicy = useCallback(async () => {
    try {
      setPolicyError('');
      const p = await api.adminPolicy();
      setPolicy(p);
    } catch (err: any) {
      setPolicyError(err?.message || '加载访问策略失败');
    }
  }, []);

  const loadDepts = useCallback(async (forceRefresh = false) => {
    setDeptLoading(true);
    try {
      const res = await api.adminDepartments(forceRefresh);
      setDepts(res.departments || []);
    } catch (err: any) {
      showToast(`拉取钉钉部门列表失败: ${err?.message || err}`);
    } finally {
      setDeptLoading(false);
    }
  }, [showToast]);

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    try {
      const res = await api.adminAudit({
        days: auditDays,
        type: auditType,
        user: auditUser,
        path: auditPath,
        limit: 300,
      });
      setAuditData(res);
    } catch (err: any) {
      showToast(`加载审计日志失败: ${err?.message || err}`);
    } finally {
      setAuditLoading(false);
    }
  }, [auditDays, auditType, auditUser, auditPath, showToast]);

  useEffect(() => {
    void loadPolicy();
    void loadDepts(false);
  }, [loadPolicy, loadDepts]);

  useEffect(() => {
    if (tab === 'audit') {
      void loadAudit();
    }
  }, [tab, loadAudit]);

  const allowedDeptIDs = useMemo(() => {
    const s = new Set<number>();
    for (const d of policy?.departments || []) {
      if (d.dept_id) s.add(d.dept_id);
    }
    return s;
  }, [policy]);

  const allowedDeptNames = useMemo(() => {
    const s = new Set<string>();
    for (const d of policy?.departments || []) {
      s.add(d.name);
    }
    return s;
  }, [policy]);

  const filteredDepts = useMemo(() => {
    const q = deptFilter.trim().toLowerCase();
    const list = q ? depts.filter((d) => d.path.toLowerCase().includes(q) || d.name.toLowerCase().includes(q)) : depts;
    return list.slice(0, 80);
  }, [depts, deptFilter]);

  const handleAddUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newUserName.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      const updated = await api.adminAddUser(name);
      setPolicy(updated);
      setNewUserName('');
      showToast(`已放行成员：${name}`);
    } catch (err: any) {
      showToast(err?.message || '添加失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveUser = async (name: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await api.adminRemoveUser(name);
      setPolicy(updated);
      showToast(`已移除成员：${name}`);
    } catch (err: any) {
      showToast(err?.message || '移除失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAddDept = async (deptID: number, name: string) => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const updated = await api.adminAddDept({
        dept_id: deptID || undefined,
        name: name.trim(),
        include_children: includeChildren,
      });
      setPolicy(updated);
      setManualDeptName('');
      showToast(`已放行部门：${name.trim()}`);
    } catch (err: any) {
      showToast(err?.message || '添加部门失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveDept = async (deptID: number | undefined, name: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await api.adminRemoveDept({ dept_id: deptID, name });
      setPolicy(updated);
      showToast(`已移除部门：${name}`);
    } catch (err: any) {
      showToast(err?.message || '移除部门失败');
    } finally {
      setBusy(false);
    }
  };

  if (currentUser && !currentUser.is_admin) {
    return (
      <div className="page-container">
        <div className="empty-box error-box">
          <p>仅站点管理员可访问权限管理与审计日志。</p>
          <button type="button" className="btn btn-primary" onClick={onBackHome}>
            返回文档首页
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page-container admin-page">
      <div className="admin-head">
        <div>
          <h1 className="admin-title">
            <Shield size={20} />
            <span>访问控制与审计管理</span>
          </h1>
          <p className="admin-sub">
            按钉钉企业通讯录的<strong>部门</strong>或<strong>真实姓名</strong>放行访问；与 GitLab MR 编辑授权相互独立。
          </p>
        </div>
        <div className="seg-group">
          <button
            type="button"
            className={`seg-btn ${tab === 'policy' ? 'active' : ''}`}
            onClick={() => setTab('policy')}
          >
            <Users size={14} />
            <span>放行规则</span>
          </button>
          <button
            type="button"
            className={`seg-btn ${tab === 'audit' ? 'active' : ''}`}
            onClick={() => setTab('audit')}
          >
            <Activity size={14} />
            <span>访问审计</span>
          </button>
        </div>
      </div>

      {policyError && <div className="empty-box error-box">{policyError}</div>}

      {tab === 'policy' && policy && (
        <div className="admin-grid">
          <section className="admin-card">
            <div className="admin-card-head">
              <h2>
                <Shield size={15} />
                <span>固定管理员（环境变量配置）</span>
              </h2>
            </div>
            <div className="chip-list">
              {(policy.admins || []).map((name) => (
                <span key={name} className="policy-chip is-admin">
                  {name}
                </span>
              ))}
            </div>
            <p className="admin-note">管理员始终允许访问，并可在此增删放行部门/成员及查看审计日志。</p>
          </section>

          <section className="admin-card">
            <div className="admin-card-head">
              <h2>
                <UserCheck size={15} />
                <span>放行个人（按企业通讯录真名精确匹配）</span>
              </h2>
            </div>
            <div className="chip-list">
              {(policy.users || []).length === 0 ? (
                <span className="admin-muted">暂未单独放行个人成员</span>
              ) : (
                policy.users.map((u) => (
                  <span key={u.name} className="policy-chip" title={`由 ${u.added_by} 添加于 ${fmtUnix(u.added_at)}`}>
                    <span>{u.name}</span>
                    <button
                      type="button"
                      className="chip-del"
                      title={`移除 ${u.name}`}
                      disabled={busy}
                      onClick={() => void handleRemoveUser(u.name)}
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
            <form className="admin-inline-form" onSubmit={handleAddUser}>
              <input
                type="text"
                className="input-text"
                placeholder="输入钉钉通讯录真实姓名（如 张三）"
                value={newUserName}
                onChange={(e) => setNewUserName(e.target.value)}
                maxLength={64}
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !newUserName.trim()}>
                <Plus size={14} />
                <span>添加成员</span>
              </button>
            </form>
          </section>

          <section className="admin-card admin-card-wide">
            <div className="admin-card-head">
              <h2>
                <Building2 size={15} />
                <span>放行部门</span>
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={deptLoading}
                onClick={() => void loadDepts(true)}
              >
                <RefreshCw size={13} className={deptLoading ? 'spin' : ''} />
                <span>刷新钉钉部门树</span>
              </button>
            </div>

            {(policy.departments || []).length === 0 ? (
              <p className="admin-muted">暂未放行任何部门</p>
            ) : (
              <div className="table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>部门名称 / 路径</th>
                      <th>子部门范围</th>
                      <th>添加人</th>
                      <th>添加时间</th>
                      <th style={{ width: 70 }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {policy.departments.map((d) => (
                      <tr key={`${d.dept_id || 0}:${d.name}`}>
                        <td>
                          <strong>{d.name}</strong>
                          {d.dept_id ? <span className="mono-dim"> #{d.dept_id}</span> : null}
                        </td>
                        <td>
                          <span className={`scope-tag ${d.include_children ? 'is-sub' : ''}`}>
                            {d.include_children ? '含全部子部门' : '仅直属成员'}
                          </span>
                        </td>
                        <td>{d.added_by}</td>
                        <td className="mono-dim">{fmtUnix(d.added_at)}</td>
                        <td>
                          <button
                            type="button"
                            className="btn-link-danger"
                            disabled={busy}
                            onClick={() => void handleRemoveDept(d.dept_id, d.name)}
                          >
                            <Trash2 size={13} />
                            <span>移除</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="dept-add-box">
              <div className="dept-add-controls">
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={includeChildren}
                    onChange={(e) => setIncludeChildren(e.target.checked)}
                  />
                  <span>自动放行所选部门下的所有子部门</span>
                </label>

                <div className="dept-search-wrap">
                  <Search size={14} className="dept-search-ico" />
                  <input
                    type="text"
                    className="input-text"
                    placeholder={`从钉钉通讯录搜索部门（已加载 ${depts.length} 个部门）…`}
                    value={deptFilter}
                    onChange={(e) => setDeptFilter(e.target.value)}
                  />
                </div>
              </div>

              {depts.length > 0 && (
                <div className="dept-picker-list">
                  {filteredDepts.map((d) => {
                    const exists = allowedDeptIDs.has(d.id) || allowedDeptNames.has(d.path);
                    return (
                      <div key={d.id} className="dept-picker-row">
                        <div className="dept-picker-name">
                          <span>{d.path}</span>
                          <span className="mono-dim">#{d.id}</span>
                        </div>
                        <button
                          type="button"
                          className={`btn btn-sm ${exists ? 'btn-ghost' : 'btn-outline'}`}
                          disabled={busy}
                          onClick={() => void handleAddDept(d.id, d.path)}
                        >
                          {exists ? '更新规则' : '放行此部门'}
                        </button>
                      </div>
                    );
                  })}
                  {filteredDepts.length === 0 && <div className="dept-picker-empty">未匹配到部门</div>}
                </div>
              )}

              <div className="admin-inline-form" style={{ marginTop: 10 }}>
                <input
                  type="text"
                  className="input-text"
                  placeholder="或手动输入部门名/完整路径（如 产品研发中心/GPUWorks）"
                  value={manualDeptName}
                  onChange={(e) => setManualDeptName(e.target.value)}
                  maxLength={128}
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy || !manualDeptName.trim()}
                  onClick={() => void handleAddDept(0, manualDeptName)}
                >
                  <Plus size={14} />
                  <span>手动添加部门</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {tab === 'audit' && (
        <div className="admin-stack">
          {auditData && (
            <section className="admin-card storage-bar-card">
              <div className="storage-meta">
                <div className="storage-item">
                  <HardDrive size={15} />
                  <span>
                    审计占用：<strong>{formatBytes(auditData.storage.total_bytes)}</strong> /{' '}
                    {formatBytes(auditData.storage.max_bytes)}
                  </span>
                </div>
                <div className="storage-item">
                  <span>
                    归档文件：<strong>{auditData.storage.file_count}</strong> 个（历史按天 gzip 压缩）
                  </span>
                </div>
                <div className="storage-item">
                  <span>
                    保留策略：<strong>{auditData.storage.retention_days} 天</strong>
                    {auditData.storage.oldest_date
                      ? `（当前 ${auditData.storage.oldest_date} ~ ${auditData.storage.newest_date}）`
                      : ''}
                  </span>
                </div>
              </div>
            </section>
          )}

          <section className="admin-card">
            <div className="audit-filters">
              <select
                className="select-sm"
                value={auditDays}
                onChange={(e) => setAuditDays(Number(e.target.value))}
              >
                <option value={7}>近 7 天</option>
                <option value={30}>近 30 天</option>
                <option value={90}>近 90 天</option>
                <option value={180}>近 180 天</option>
              </select>

              <select
                className="select-sm"
                value={auditType}
                onChange={(e) => setAuditType(e.target.value)}
              >
                <option value="">全部事件</option>
                <option value="view">打开网页/文档</option>
                <option value="search">搜索</option>
                <option value="login">登录成功</option>
                <option value="denied">无权限拒访</option>
                <option value="login_fail">登录失败</option>
                <option value="mr_submit">提交 MR</option>
                <option value="admin_op">管理变更</option>
                <option value="logout">退出登录</option>
              </select>

              <input
                type="text"
                className="input-text input-sm"
                placeholder="按姓名筛选…"
                value={auditUser}
                onChange={(e) => setAuditUser(e.target.value)}
              />

              <input
                type="text"
                className="input-text input-sm"
                placeholder="按路径/关键词筛选…"
                value={auditPath}
                onChange={(e) => setAuditPath(e.target.value)}
              />

              <button type="button" className="btn btn-primary btn-sm" disabled={auditLoading} onClick={() => void loadAudit()}>
                <RefreshCw size={13} className={auditLoading ? 'spin' : ''} />
                <span>查询</span>
              </button>
            </div>
          </section>

          {auditData && (
            <>
              <section className="admin-card">
                <div className="admin-card-head">
                  <h2>按成员汇总（近 {auditData.days} 天，共匹配 {auditData.total_match} 条）</h2>
                </div>
                {auditData.by_user.length === 0 ? (
                  <p className="admin-muted">所选条件下暂无记录</p>
                ) : (
                  <div className="table-wrap">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>姓名</th>
                          <th>所属部门</th>
                          <th className="num">浏览</th>
                          <th className="num">搜索</th>
                          <th className="num">登录</th>
                          <th className="num">MR</th>
                          <th className="num">拒访</th>
                          <th>最近活跃</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditData.by_user.map((u) => (
                          <tr key={u.user}>
                            <td>
                              <button
                                type="button"
                                className="link-inline"
                                onClick={() => setAuditUser(u.user === auditUser ? '' : u.user)}
                              >
                                {u.user}
                              </button>
                            </td>
                            <td className="mono-dim">{u.dept || '-'}</td>
                            <td className="num">{u.views}</td>
                            <td className="num">{u.searches}</td>
                            <td className="num">{u.logins}</td>
                            <td className="num">{u.mr_submits}</td>
                            <td className="num">{u.denied}</td>
                            <td className="mono-dim">{fmtUnix(u.last_seen)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="admin-card">
                <div className="admin-card-head">
                  <h2>最近明细（最多显示 300 条）</h2>
                </div>
                {auditData.recent.length === 0 ? (
                  <p className="admin-muted">暂无明细</p>
                ) : (
                  <div className="table-wrap">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>事件</th>
                          <th>姓名</th>
                          <th>部门</th>
                          <th>页面 / 路径 / 详情</th>
                          <th>IP</th>
                          <th>客户端</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditData.recent.map((r, idx) => {
                          const ev = EVENT_LABELS[r.e] || { label: r.e, cls: 'ev-muted' };
                          return (
                            <tr key={`${r.t}-${idx}`}>
                              <td className="mono-dim">{fmtUnix(r.t)}</td>
                              <td>
                                <span className={`ev-badge ${ev.cls}`}>{ev.label}</span>
                              </td>
                              <td>{r.u || '-'}</td>
                              <td className="mono-dim">{r.d || '-'}</td>
                              <td className="audit-path-cell">
                                {r.p ? <code>{r.p}</code> : null}
                                {r.m ? <span className="audit-meta"> {r.m}</span> : null}
                              </td>
                              <td className="mono-dim">{r.ip || '-'}</td>
                              <td className="mono-dim">{r.ua || '-'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      )}
    </div>
  );
};
