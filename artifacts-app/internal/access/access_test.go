package access

import (
	"path/filepath"
	"testing"

	"gpuworks.zstack.ai/artifacts-app/internal/dingtalk"
)

func TestAccessStoreRulesAndPersistence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "access.json")
	st, err := NewStore(path, []string{"王为", "邹烨", "杨旻玮"}, []string{"张三"}, []string{"产品研发中心"})
	if err != nil {
		t.Fatal(err)
	}

	// Admin always allowed.
	ok, isAdmin, by := st.Check(&dingtalk.Identity{Name: "王为"})
	if !ok || !isAdmin || by != "admin" {
		t.Fatalf("admin check failed: ok=%v admin=%v by=%q", ok, isAdmin, by)
	}

	// Seeded user allowed.
	ok, isAdmin, by = st.Check(&dingtalk.Identity{Name: "张三"})
	if !ok || isAdmin || by != "user:张三" {
		t.Fatalf("user check failed: ok=%v admin=%v by=%q", ok, isAdmin, by)
	}

	// Seeded dept (name-based, include children) allows child dept members.
	subMember := &dingtalk.Identity{
		Name:       "李四",
		DeptIDs:    []int64{200},
		AncDeptIDs: []int64{100, 200},
		DeptPaths:  []string{"产品研发中心/GPUWorks团队"},
		DeptNames:  []string{"产品研发中心", "GPUWorks团队"},
	}
	ok, isAdmin, by = st.Check(subMember)
	if !ok || isAdmin || by != "dept:产品研发中心" {
		t.Fatalf("dept ancestor match failed: ok=%v admin=%v by=%q", ok, isAdmin, by)
	}

	// Unlisted user in another dept denied.
	outsider := &dingtalk.Identity{
		Name:       "路人甲",
		DeptIDs:    []int64{300},
		AncDeptIDs: []int64{300},
		DeptPaths:  []string{"市场部"},
		DeptNames:  []string{"市场部"},
	}
	if ok, _, _ := st.Check(outsider); ok {
		t.Fatal("outsider should be denied")
	}

	// Remove seeded dept and add dept with IncludeChildren=false.
	if err := st.RemoveDept(0, "产品研发中心"); err != nil {
		t.Fatal(err)
	}
	if err := st.AddDept(100, "产品研发中心", false, "王为"); err != nil {
		t.Fatal(err)
	}
	if ok, _, _ := st.Check(subMember); ok {
		t.Fatal("child dept member should be denied when include_children=false")
	}
	directMember := &dingtalk.Identity{
		Name:       "王五",
		DeptIDs:    []int64{100},
		AncDeptIDs: []int64{100},
		DeptPaths:  []string{"产品研发中心"},
		DeptNames:  []string{"产品研发中心"},
	}
	if ok, _, _ := st.Check(directMember); !ok {
		t.Fatal("direct dept member should be allowed")
	}

	// Reload from disk preserves edits and does NOT re-seed deleted entries.
	st2, err := NewStore(path, []string{"王为", "邹烨", "杨旻玮"}, []string{"不会再注入"}, []string{"不会再注入部门"})
	if err != nil {
		t.Fatal(err)
	}
	if ok, _, _ := st2.Check(&dingtalk.Identity{Name: "不会再注入"}); ok {
		t.Fatal("existing access.json must not be overwritten by seeds")
	}
	if ok, _, _ := st2.Check(directMember); !ok {
		t.Fatal("reloaded store lost dept rule")
	}
}
