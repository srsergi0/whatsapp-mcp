package main

import (
	"database/sql"
	"testing"
	"time"
)

func TestSanitizeFilename(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"certificate.pdf", "certificate.pdf"},
		{`C:\Users\srsergio\Downloads\certificate.pdf`, "certificate.pdf"},
		{"/tmp/dir/report.pdf", "report.pdf"},
		{"../../secret.pdf", "secret.pdf"},
		{`bad:name*with?chars.pdf`, "bad_name_with_chars.pdf"},
		{"", "file"},
		{"...", "file"},
	}
	for _, tc := range cases {
		if got := sanitizeFilename(tc.in); got != tc.want {
			t.Errorf("sanitizeFilename(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestCachedMediaFilenamePreventsCollisions(t *testing.T) {
	a := cachedMediaFilename("3EB0AAAA11112222", "image_20261202_103000.jpg")
	b := cachedMediaFilename("3EB0BBBB33334444", "image_20261202_103000.jpg")
	if a == b {
		t.Fatalf("expected distinct cached filenames for different messages, both got %q", a)
	}
	if a != "11112222_image_20261202_103000.jpg" {
		t.Fatalf("got %q, want 11112222_image_20261202_103000.jpg", a)
	}
}

func TestStoreChatPreservesNameAndLatestTimestamp(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	_, err = db.Exec(`CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TIMESTAMP);`)
	if err != nil {
		t.Fatalf("create table: %v", err)
	}
	store := &MessageStore{db: db}

	t1 := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 12, 2, 10, 30, 0, 0, time.UTC)
	tOld := time.Date(2026, 11, 1, 8, 0, 0, 0, time.UTC)
	jid := "120363430596318285@g.us"

	if err := store.StoreChat(jid, "TCEOS", t1); err != nil {
		t.Fatalf("StoreChat 1: %v", err)
	}
	// Updating with empty name or JID as name must preserve "TCEOS" and advance timestamp
	if err := store.StoreChat(jid, jid, t2); err != nil {
		t.Fatalf("StoreChat 2: %v", err)
	}
	// Older timestamp must not roll back last_message_time
	if err := store.StoreChat(jid, "", tOld); err != nil {
		t.Fatalf("StoreChat 3: %v", err)
	}

	var name string
	var ts time.Time
	if err := db.QueryRow("SELECT name, last_message_time FROM chats WHERE jid = ?", jid).Scan(&name, &ts); err != nil {
		t.Fatalf("select: %v", err)
	}
	if name != "TCEOS" {
		t.Fatalf("name = %q, want TCEOS", name)
	}
	if !ts.Equal(t2) {
		t.Fatalf("last_message_time = %v, want %v", ts, t2)
	}
}
