package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"strings"

	"gpuworks.zstack.ai/artifacts-app/internal/audit"
	"gpuworks.zstack.ai/artifacts-app/internal/dingtalk"
)

type gateCtxKey struct{}

type gatePrincipal struct {
	Identity *dingtalk.Identity
	IsAdmin  bool
}

func gateFromContext(ctx context.Context) *gatePrincipal {
	v, _ := ctx.Value(gateCtxKey{}).(*gatePrincipal)
	return v
}

func (s *Server) gateEnabled() bool {
	return s.dingtalk != nil && s.dingtalk.Enabled() && s.access != nil
}

// requireGate enforces DingTalk authentication and department/real-name allowlist
// whenever DingTalk is configured. When unconfigured, requests pass through untouched.
func (s *Server) requireGate(isAPI bool, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.gateEnabled() {
			next(w, r)
			return
		}

		id, err := s.dingtalk.ReadSession(r)
		if err != nil {
			s.denyUnauthenticated(w, r, isAPI, "")
			return
		}

		fresh, updated, rerr := s.dingtalk.MaybeRefreshSession(r.Context(), id)
		if rerr != nil {
			s.dingtalk.ClearSession(w)
			s.recordAudit(r, id, audit.EventDenied, r.URL.Path, "refresh:"+rerr.Error())
			s.denyUnauthenticated(w, r, isAPI, rerr.Error())
			return
		}
		if updated && fresh != nil {
			id = fresh
			_ = s.dingtalk.WriteSession(w, id)
		}

		allowed, isAdmin, _ := s.access.Check(id)
		if !allowed {
			s.recordAudit(r, id, audit.EventDenied, r.URL.Path, "not_allowed")
			s.denyForbidden(w, r, isAPI, id)
			return
		}

		ctx := context.WithValue(r.Context(), gateCtxKey{}, &gatePrincipal{
			Identity: id,
			IsAdmin:  isAdmin,
		})
		next(w, r.WithContext(ctx))
	}
}

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return s.requireGate(true, func(w http.ResponseWriter, r *http.Request) {
		if !s.gateEnabled() {
			writeErr(w, http.StatusServiceUnavailable, "钉钉访问控制未启用")
			return
		}
		gp := gateFromContext(r.Context())
		if gp == nil || !gp.IsAdmin {
			writeErr(w, http.StatusForbidden, "仅管理员可访问此接口")
			return
		}
		next(w, r)
	})
}

func (s *Server) denyUnauthenticated(w http.ResponseWriter, r *http.Request, isAPI bool, errMsg string) {
	if isAPI {
		writeJSON(w, http.StatusUnauthorized, map[string]any{
			"error":          "请先使用钉钉登录",
			"login_required": true,
		})
		return
	}
	returnTo := r.URL.RequestURI()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(s.renderLoginPage(returnTo, errMsg)))
}

func (s *Server) denyForbidden(w http.ResponseWriter, r *http.Request, isAPI bool, id *dingtalk.Identity) {
	if isAPI {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error":       fmt.Sprintf("您（%s）暂无访问权限，请联系管理员申请", id.Name),
			"denied":      true,
			"name":        id.Name,
			"departments": id.DeptPaths,
		})
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusForbidden)
	_, _ = w.Write([]byte(s.renderDenyPage(id)))
}

func (s *Server) handleDingTalkLogin(w http.ResponseWriter, r *http.Request) {
	if !s.gateEnabled() {
		http.Error(w, "DingTalk login is not configured", http.StatusServiceUnavailable)
		return
	}
	returnTo := r.URL.Query().Get("return_to")
	target := s.dingtalk.AuthURL(returnTo)
	http.Redirect(w, r, target, http.StatusFound)
}

func (s *Server) handleDingTalkCallback(w http.ResponseWriter, r *http.Request) {
	if !s.gateEnabled() {
		http.Error(w, "DingTalk login is not configured", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	code := strings.TrimSpace(q.Get("code"))
	if code == "" {
		code = strings.TrimSpace(q.Get("authCode"))
	}
	state := strings.TrimSpace(q.Get("state"))

	id, returnTo, err := s.dingtalk.ScanLogin(r.Context(), code, state)
	if err != nil {
		s.recordAudit(r, nil, audit.EventLoginFail, s.cfg.BasePath+"/", "scan:"+err.Error())
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(s.renderLoginPage(s.cfg.BasePath+"/", err.Error())))
		return
	}

	if err := s.dingtalk.WriteSession(w, id); err != nil {
		http.Error(w, "failed to save session", http.StatusInternalServerError)
		return
	}

	allowed, _, matchedBy := s.access.Check(id)
	if !allowed {
		s.recordAudit(r, id, audit.EventDenied, returnTo, "scan:not_allowed")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(s.renderDenyPage(id)))
		return
	}

	s.recordAudit(r, id, audit.EventLogin, returnTo, "scan:"+matchedBy)
	http.Redirect(w, r, s.dingtalk.SanitizeReturnTo(returnTo), http.StatusFound)
}

func (s *Server) handleDingTalkClientLogin(w http.ResponseWriter, r *http.Request) {
	if !s.gateEnabled() {
		writeErr(w, http.StatusServiceUnavailable, "钉钉登录未配置")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
	var body struct {
		AuthCode string `json:"authCode"`
		Code     string `json:"code"`
		ReturnTo string `json:"return_to"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid request body")
		return
	}
	code := strings.TrimSpace(body.AuthCode)
	if code == "" {
		code = strings.TrimSpace(body.Code)
	}
	id, err := s.dingtalk.ClientLogin(r.Context(), code)
	if err != nil {
		s.recordAudit(r, nil, audit.EventLoginFail, s.cfg.BasePath+"/", "client:"+err.Error())
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if err := s.dingtalk.WriteSession(w, id); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "保存登录态失败"})
		return
	}
	allowed, isAdmin, matchedBy := s.access.Check(id)
	if !allowed {
		s.recordAudit(r, id, audit.EventDenied, body.ReturnTo, "client:not_allowed")
		writeJSON(w, http.StatusForbidden, map[string]any{
			"ok":     false,
			"denied": true,
			"error":  fmt.Sprintf("您（%s）暂无访问权限，请联系管理员（%s）申请", id.Name, strings.Join(s.access.Admins(), " / ")),
		})
		return
	}
	s.recordAudit(r, id, audit.EventLogin, body.ReturnTo, "client:"+matchedBy)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"user":      id.Public(isAdmin),
		"return_to": s.dingtalk.SanitizeReturnTo(body.ReturnTo),
	})
}

func (s *Server) handleDingTalkMe(w http.ResponseWriter, r *http.Request) {
	if !s.gateEnabled() {
		writeJSON(w, http.StatusOK, map[string]any{
			"enabled":       false,
			"authenticated": false,
			"allowed":       true,
		})
		return
	}
	id, err := s.dingtalk.ReadSession(r)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"enabled":       true,
			"authenticated": false,
			"allowed":       false,
		})
		return
	}
	allowed, isAdmin, _ := s.access.Check(id)
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":       true,
		"authenticated": true,
		"allowed":       allowed,
		"user":          id.Public(isAdmin),
	})
}

func (s *Server) handleDingTalkLogout(w http.ResponseWriter, r *http.Request) {
	if s.dingtalk != nil {
		if id, err := s.dingtalk.ReadSession(r); err == nil {
			s.recordAudit(r, id, audit.EventLogout, r.URL.Path, "")
		}
		s.dingtalk.ClearSession(w)
	}
	if r.Method == http.MethodGet {
		http.Redirect(w, r, s.cfg.BasePath+"/", http.StatusFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) recordAudit(r *http.Request, id *dingtalk.Identity, eventType, targetPath, meta string) {
	if s.audit == nil {
		return
	}
	if id == nil && r != nil {
		if gp := gateFromContext(r.Context()); gp != nil {
			id = gp.Identity
		}
	}
	rec := audit.Record{
		Type: eventType,
		Path: targetPath,
		Meta: meta,
	}
	if id != nil {
		rec.User = id.Name
		rec.UID = id.UserID
		rec.Dept = id.PrimaryDept()
	}
	if r != nil {
		rec.IP = clientIP(r)
		rec.UA = r.Header.Get("User-Agent")
	}
	s.audit.Record(rec)
}

func clientIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if idx := strings.IndexByte(xff, ','); idx >= 0 {
			return strings.TrimSpace(xff[:idx])
		}
		return xff
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	host := r.RemoteAddr
	if idx := strings.LastIndex(host, ":"); idx > 0 {
		return strings.Trim(host[:idx], "[]")
	}
	return host
}

func (s *Server) renderLoginPage(returnTo, errMsg string) string {
	safeReturn := s.dingtalk.SanitizeReturnTo(returnTo)
	loginHref := s.cfg.BasePath + "/api/dingtalk/login?return_to=" + url.QueryEscape(safeReturn)
	clientLoginEndpoint := s.cfg.BasePath + "/api/dingtalk/client-login"
	hasErr := "false"
	if strings.TrimSpace(errMsg) != "" {
		hasErr = "true"
	}
	return fmt.Sprintf(`<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>钉钉登录 · GPUWorks Artifacts</title>
<style>
:root{--bg:#f4f6fa;--card:#ffffff;--text:#1a2230;--muted:#5c6678;--border:#dde3ee;--accent:#1559bd;--accent-h:#104899;--err:#b42318;--err-bg:#fef3f2}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1a202c;--text:#e6eaf2;--muted:#9aa4b5;--border:#2b3444;--accent:#5c9cff;--accent-h:#7cb1ff;--err:#f97066;--err-bg:rgba(249,112,102,.12)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);font:14px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(16px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:36px 38px;max-width:430px;width:100%%;text-align:center;box-shadow:0 12px 32px rgba(15,23,42,.08)}
@media(max-width:480px){.card{padding:26px 20px;border-radius:12px}}
.brand{font-size:13px;font-weight:700;letter-spacing:.04em;color:var(--accent);text-transform:uppercase;margin-bottom:6px}
h1{font-size:21px;margin:0 0 8px}
.desc{color:var(--muted);font-size:13.5px;margin:0 0 22px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%%;background:var(--accent);color:#fff;border:0;border-radius:9px;padding:11px 22px;font-size:15px;font-weight:600;text-decoration:none;cursor:pointer;transition:background .15s}
.btn:hover{background:var(--accent-h)}
.hint{margin-top:14px;font-size:12.5px;color:var(--muted)}
.err{margin-top:14px;padding:10px 12px;border-radius:8px;background:var(--err-bg);color:var(--err);font-size:13px;text-align:left;display:%s}
.foot{margin-top:22px;padding-top:14px;border-top:1px solid var(--border);font-size:12px;color:var(--muted)}
</style></head><body>
<div class="card">
  <div class="brand">GPUWorks / Artifacts</div>
  <h1>钉钉身份验证</h1>
  <p class="desc">本站点包含内部技术文档与实验记录，仅限授权部门及成员访问。</p>
  <a class="btn" href="%s">钉钉扫码登录</a>
  <p class="hint" id="dt-hint">在钉钉客户端内打开本页将自动免登</p>
  <div class="err" id="err">%s</div>
  <div class="foot">浏览与操作将记录访问审计日志 | 在线编辑提交 MR 仍支持 GitLab 账号授权</div>
</div>
<script src="https://g.alicdn.com/dingding/dingtalk-jsapi/2.13.57/dingtalk.open.js"></script>
<script>
(function(){
  if (!/DingTalk/i.test(navigator.userAgent) || !window.dd || %s) return;
  var hint = document.getElementById("dt-hint");
  var errBox = document.getElementById("err");
  if (hint) hint.textContent = "检测到钉钉客户端，正在自动免登…";
  dd.ready(function(){
    dd.runtime.permission.requestAuthCode({
      corpId: %q,
      onSuccess: async function(res){
        try {
          var r = await fetch(%q, {
            method: "POST",
            credentials: "same-origin",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({authCode: res.code, return_to: %q})
          });
          var d = await r.json().catch(function(){ return {}; });
          if (d.ok) {
            location.replace(d.return_to || %q);
          } else {
            if (errBox) { errBox.style.display = "block"; errBox.textContent = d.error || "免登失败"; }
            if (hint) hint.textContent = "自动免登未通过，可点击上方按钮扫码重试";
          }
        } catch (e) {
          if (errBox) { errBox.style.display = "block"; errBox.textContent = "网络异常：" + e.message; }
        }
      },
      onFail: function(e){
        if (errBox) { errBox.style.display = "block"; errBox.textContent = "钉钉免登失败：" + JSON.stringify(e); }
      }
    });
  });
})();
</script></body></html>`,
		condStr(strings.TrimSpace(errMsg) != "", "block", "none"),
		html.EscapeString(loginHref),
		html.EscapeString(errMsg),
		hasErr,
		s.dingtalk.CorpID(),
		clientLoginEndpoint,
		safeReturn,
		safeReturn,
	)
}

func (s *Server) renderDenyPage(id *dingtalk.Identity) string {
	admins := strings.Join(s.access.Admins(), " / ")
	if admins == "" {
		admins = "站点管理员"
	}
	deptText := "（未识别到部门）"
	if len(id.DeptPaths) > 0 {
		deptText = strings.Join(id.DeptPaths, "、")
	}
	logoutHref := s.cfg.BasePath + "/api/dingtalk/logout"
	return fmt.Sprintf(`<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>暂无访问权限 · GPUWorks Artifacts</title>
<style>
:root{--bg:#f4f6fa;--card:#ffffff;--text:#1a2230;--muted:#5c6678;--border:#dde3ee;--warn:#b42318;--warn-bg:#fef3f2;--accent:#1559bd}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1a202c;--text:#e6eaf2;--muted:#9aa4b5;--border:#2b3444;--warn:#f97066;--warn-bg:rgba(249,112,102,.12);--accent:#5c9cff}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);font:14px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(16px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:34px 36px;max-width:460px;width:100%%;text-align:center;box-shadow:0 12px 32px rgba(15,23,42,.08)}
@media(max-width:480px){.card{padding:26px 20px;border-radius:12px}.actions{flex-direction:column}.btn{width:100%%}}
.badge{display:inline-block;padding:4px 12px;border-radius:999px;background:var(--warn-bg);color:var(--warn);font-size:12.5px;font-weight:600;margin-bottom:10px}
h1{font-size:20px;margin:0 0 10px}
.info{background:var(--bg);border:1px solid var(--border);border-radius:9px;padding:12px 14px;text-align:left;font-size:13px;margin:16px 0}
.info div{margin:3px 0}.info b{color:var(--text)}.info span{color:var(--muted)}
p{color:var(--muted);font-size:13.5px;margin:8px 0}
.actions{margin-top:20px;display:flex;gap:10px;justify-content:center}
.btn{display:inline-block;padding:8px 18px;border-radius:8px;border:1px solid var(--border);color:var(--text);text-decoration:none;font-size:13.5px;font-weight:500}
.btn:hover{border-color:var(--accent);color:var(--accent)}
</style></head><body>
<div class="card">
  <div class="badge">403 - 未在放行名单</div>
  <h1>暂无访问权限</h1>
  <p>您的钉钉身份已验证，但当前部门和姓名尚未在 GPUWorks Artifacts 放行范围内。</p>
  <div class="info">
    <div><span>通讯录真名：</span><b>%s</b></div>
    <div><span>所属部门：</span><b>%s</b></div>
  </div>
  <p>请联系管理员 <b>%s</b> 开通个人或部门访问权限。</p>
  <div class="actions">
    <a class="btn" href="%s">刷新权限</a>
    <a class="btn" href="%s">退出并切换账号</a>
  </div>
</div></body></html>`,
		html.EscapeString(id.Name),
		html.EscapeString(deptText),
		html.EscapeString(admins),
		html.EscapeString(s.cfg.BasePath+"/"),
		html.EscapeString(logoutHref),
	)
}

func condStr(cond bool, a, b string) string {
	if cond {
		return a
	}
	return b
}

// isErrAuthOrDenied is kept as a helper if needed.
var _ = errors.Is
