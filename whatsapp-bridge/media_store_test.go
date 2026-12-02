package main

import (
	"database/sql"
	"testing"
	"time"

	waProto "go.mau.fi/whatsmeow/binary/proto"
	"google.golang.org/protobuf/proto"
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

func TestExtractDirectPathPreservesSignedQueryParams(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "full mmg url with signature query",
			in:   "https://mmg.whatsapp.net/v/t62.7118-24/943369746_1034453978939587_6670411929065897126_n.enc?ccb=11-4&oh=01_Q5Aa6Q&oe=6B37A75C&_nc_sid=5e03e0&mms3=true",
			want: "/v/t62.7118-24/943369746_1034453978939587_6670411929065897126_n.enc?ccb=11-4&oh=01_Q5Aa6Q&oe=6B37A75C&_nc_sid=5e03e0&mms3=true",
		},
		{
			name: "o1 direct path already starting with slash",
			in:   "/o1/v/t24/f2/m234/AQ_test?ccb=9-4&oh=01_abc&oe=6B37A75C&_nc_sid=5e03e0&mms3=true",
			want: "/o1/v/t24/f2/m234/AQ_test?ccb=9-4&oh=01_abc&oe=6B37A75C&_nc_sid=5e03e0&mms3=true",
		},
		{
			name: "empty",
			in:   "   ",
			want: "",
		},
	}
	for _, tc := range cases {
		if got := extractDirectPathFromURL(tc.in); got != tc.want {
			t.Errorf("%s: extractDirectPathFromURL(%q) = %q, want %q", tc.name, tc.in, got, tc.want)
		}
	}
}

func TestUnwrapAndExtractMediaInfoWithDirectPathFallback(t *testing.T) {
	dp := "/v/t62.7118-24/abc_n.enc?ccb=11-4&oh=sig&oe=exp&_nc_sid=5e03e0&mms3=true"
	wrapped := &waProto.Message{
		EphemeralMessage: &waProto.FutureProofMessage{
			Message: &waProto.Message{
				DocumentWithCaptionMessage: &waProto.FutureProofMessage{
					Message: &waProto.Message{
						DocumentMessage: &waProto.DocumentMessage{
							FileName:   proto.String("invoice.pdf"),
							Caption:    proto.String("Factura abril"),
							DirectPath: proto.String(dp),
							MediaKey:   []byte{1, 2, 3},
						},
					},
				},
			},
		},
	}

	if got := extractTextContent(wrapped); got != "Factura abril" {
		t.Fatalf("extractTextContent = %q, want %q", got, "Factura abril")
	}
	mediaType, filename, loc, mk, _, _, _ := extractMediaInfo(wrapped)
	if mediaType != "document" || filename != "invoice.pdf" || loc != dp || len(mk) != 3 {
		t.Fatalf("extractMediaInfo = (%q, %q, %q, len=%d), want (document, invoice.pdf, %q, 3)", mediaType, filename, loc, len(mk), dp)
	}
}
