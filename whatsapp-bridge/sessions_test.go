package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	waLog "github.com/polymorfa/hypermeow/util/log"
)

func TestNormalizeSessionName(t *testing.T) {
	valid := map[string]string{
		"default":   "default",
		" Trabajo ": "trabajo",
		"corp_01":   "corp_01",
		"sales-pe":  "sales-pe",
	}
	for in, want := range valid {
		got, err := normalizeSessionName(in)
		if err != nil || got != want {
			t.Errorf("normalizeSessionName(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
		}
	}

	invalid := []string{"", "   ", "../evil", "a/b", "-bad", "has space", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
	for _, in := range invalid {
		if got, err := normalizeSessionName(in); err == nil {
			t.Errorf("normalizeSessionName(%q) = %q, expected error", in, got)
		}
	}
}

func TestSessionManagerLifecycleAndIsolation(t *testing.T) {
	tmpDir := t.TempDir()

	mgr, err := NewSessionManager(tmpDir, waLog.Noop, waLog.Noop)
	if err != nil {
		t.Fatalf("NewSessionManager: %v", err)
	}
	defer mgr.ShutdownAll()

	if mgr.Count() != 1 || mgr.DefaultName() != "default" {
		t.Fatalf("initial state: count=%d default=%q", mgr.Count(), mgr.DefaultName())
	}

	// Create a second simultaneous session inside the same SessionManager
	work, created, err := mgr.Create("Trabajo", false)
	if err != nil || !created || work.Name != "trabajo" {
		t.Fatalf("Create(Trabajo) = (%v, %v, %v)", work, created, err)
	}
	if mgr.Count() != 2 {
		t.Fatalf("expected 2 sessions, got %d", mgr.Count())
	}

	// Verify idempotent Create
	work2, created2, err := mgr.Create("trabajo", false)
	if err != nil || created2 || work2 != work {
		t.Fatalf("second Create should return existing session: created=%v err=%v", created2, err)
	}

	// Write distinct messages to the same group JID in each session and verify complete isolation
	defSess, err := mgr.Resolve("")
	if err != nil || defSess.Name != "default" {
		t.Fatalf("Resolve('') = (%v, %v)", defSess, err)
	}
	now := time.Now()
	groupJID := "120363000011112222@g.us"
	_ = defSess.Store.StoreChat(groupJID, "Personal Group", now)
	_ = defSess.Store.StoreMessage("M1", groupJID, "a@s.whatsapp.net", "hello personal", now, false, "", "", "", nil, nil, nil, 0)
	_ = work.Store.StoreChat(groupJID, "Work Group", now)
	_ = work.Store.StoreMessage("M2", groupJID, "b@s.whatsapp.net", "hello work", now, false, "", "", "", nil, nil, nil, 0)

	defMsgs, _ := defSess.Store.GetMessages(groupJID, 10)
	workMsgs, _ := work.Store.GetMessages(groupJID, 10)
	if len(defMsgs) != 1 || defMsgs[0].Content != "hello personal" {
		t.Fatalf("default session messages polluted: %+v", defMsgs)
	}
	if len(workMsgs) != 1 || workMsgs[0].Content != "hello work" {
		t.Fatalf("work session messages polluted: %+v", workMsgs)
	}

	// Switch default session and verify persistence across restart
	if _, err := mgr.SetDefault("trabajo"); err != nil {
		t.Fatalf("SetDefault(trabajo): %v", err)
	}
	if resolved, err := mgr.Resolve(""); err != nil || resolved.Name != "trabajo" {
		t.Fatalf("Resolve('') after SetDefault = (%v, %v)", resolved, err)
	}
	mgr.ShutdownAll()

	// Re-open manager from disk
	mgr2, err := NewSessionManager(tmpDir, waLog.Noop, waLog.Noop)
	if err != nil {
		t.Fatalf("reopen NewSessionManager: %v", err)
	}
	defer mgr2.ShutdownAll()
	if mgr2.Count() != 2 || mgr2.DefaultName() != "trabajo" {
		t.Fatalf("reopened state: count=%d default=%q", mgr2.Count(), mgr2.DefaultName())
	}

	// Removing default session must be rejected
	if err := mgr2.Remove("default", false); err == nil {
		t.Fatalf("expected error removing primary default session")
	}

	// Removing named session with deleteData=true cleans up directory and falls back default to "default"
	workDir := filepath.Join(tmpDir, "sessions", "trabajo")
	if err := mgr2.Remove("trabajo", true); err != nil {
		t.Fatalf("Remove(trabajo): %v", err)
	}
	if mgr2.DefaultName() != "default" || mgr2.Count() != 1 {
		t.Fatalf("after remove: count=%d default=%q", mgr2.Count(), mgr2.DefaultName())
	}
	if _, statErr := os.Stat(workDir); !os.IsNotExist(statErr) {
		t.Fatalf("expected %s to be deleted, statErr=%v", workDir, statErr)
	}
}
