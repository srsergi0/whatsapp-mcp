package main

import (
	"context"
	"database/sql"
	"testing"
	"time"

	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/proto/waE2E"
	"github.com/polymorfa/hypermeow/types"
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

func TestExtractStickerAndAudioSticker(t *testing.T) {
	dp := "/v/t62.15575-24/stk_n.enc?ccb=11-4&oh=sig&oe=exp&_nc_sid=5e03e0&mms3=true"
	audioStk := &waProto.Message{
		AudioStickerMessage: &waProto.FutureProofMessage{
			Message: &waProto.Message{
				StickerMessage: &waProto.StickerMessage{
					DirectPath: proto.String(dp),
					MediaKey:   []byte{9, 8, 7},
					Audio: &waE2E.StickerMessage_AudioMessage{
						AudioMessage: &waProto.AudioMessage{
							Seconds: proto.Uint32(4),
						},
					},
				},
			},
		},
	}

	if got := extractTextContent(audioStk); got != "[audio sticker 4s]" {
		t.Fatalf("extractTextContent(audioSticker) = %q, want %q", got, "[audio sticker 4s]")
	}
	mt, fn, loc, mk, _, _, _ := extractMediaInfo(audioStk)
	if mt != "sticker" || loc != dp || len(mk) != 3 || fn == "" {
		t.Fatalf("extractMediaInfo(audioSticker) = (%q, %q, %q, len=%d)", mt, fn, loc, len(mk))
	}
}

func TestExtractNonTextSummaries(t *testing.T) {
	loc := &waProto.Message{
		LocationMessage: &waProto.LocationMessage{
			DegreesLatitude:  proto.Float64(-12.046374),
			DegreesLongitude: proto.Float64(-77.042793),
			Name:             proto.String("Lima"),
		},
	}
	if got := extractTextContent(loc); got != "[location -12.046374,-77.042793 Lima]" {
		t.Fatalf("location = %q", got)
	}

	contact := &waProto.Message{
		ContactMessage: &waProto.ContactMessage{DisplayName: proto.String("Ana Perez")},
	}
	if got := extractTextContent(contact); got != "[contact Ana Perez]" {
		t.Fatalf("contact = %q", got)
	}

	poll := &waProto.Message{
		PollCreationMessage: &waProto.PollCreationMessage{
			Name: proto.String("Almuerzo?"),
			Options: []*waProto.PollCreationMessage_Option{
				{OptionName: proto.String("Ceviche")},
				{OptionName: proto.String("Pollo")},
			},
		},
	}
	if got := extractTextContent(poll); got != "[poll] Almuerzo?: Ceviche | Pollo" {
		t.Fatalf("poll = %q", got)
	}
}

func TestWebPAndMediaHelpers(t *testing.T) {
	// Static WebP (VP8 chunk)
	staticWebP := append([]byte("RIFF\x10\x00\x00\x00WEBPVP8 "), make([]byte, 8)...)
	if !isWebP(staticWebP) || isAnimatedWebP(staticWebP) {
		t.Fatalf("staticWebP detection failed: isWebP=%v animated=%v", isWebP(staticWebP), isAnimatedWebP(staticWebP))
	}
	// Animated WebP (VP8X with animation flag 0x02)
	animWebP := []byte{
		'R', 'I', 'F', 'F', 22, 0, 0, 0, 'W', 'E', 'B', 'P',
		'V', 'P', '8', 'X', 10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0,
	}
	if !isWebP(animWebP) || !isAnimatedWebP(animWebP) {
		t.Fatalf("animWebP detection failed: isWebP=%v animated=%v", isWebP(animWebP), isAnimatedWebP(animWebP))
	}

	if mime, ptt, ok := audioMimeForExt("mp3"); !ok || mime != "audio/mpeg" || ptt {
		t.Fatalf("audioMimeForExt(mp3) = (%q, %v, %v)", mime, ptt, ok)
	}
	if mime, ptt, ok := audioMimeForExt(".ogg"); !ok || mime != "audio/ogg; codecs=opus" || !ptt {
		t.Fatalf("audioMimeForExt(.ogg) = (%q, %v, %v)", mime, ptt, ok)
	}
	if isVid, mime := detectImageOrVideoMime("photo.png"); isVid || mime != "image/png" {
		t.Fatalf("detectImageOrVideoMime(photo.png) = (%v, %q)", isVid, mime)
	}
	if isVid, mime := detectImageOrVideoMime("clip.mov"); !isVid || mime != "video/quicktime" {
		t.Fatalf("detectImageOrVideoMime(clip.mov) = (%v, %q)", isVid, mime)
	}
}

func TestUpdateMessageContentAndMarkRevoked(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	_, err = db.Exec(`CREATE TABLE messages (
		id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN,
		media_type TEXT, filename TEXT, url TEXT, media_key BLOB, file_sha256 BLOB, file_enc_sha256 BLOB, file_length INTEGER,
		PRIMARY KEY (id, chat_jid)
	);`)
	if err != nil {
		t.Fatalf("create table: %v", err)
	}
	store := &MessageStore{db: db}
	if err := store.StoreMessage("MSG1", "chat@g.us", "me", "original", time.Now(), true, "image", "a.jpg", "https://x", []byte{1}, []byte{2}, []byte{3}, 10); err != nil {
		t.Fatalf("StoreMessage: %v", err)
	}
	if err := store.UpdateMessageContent("MSG1", "chat@g.us", "edited text"); err != nil {
		t.Fatalf("UpdateMessageContent: %v", err)
	}
	var content, mt string
	_ = db.QueryRow("SELECT content, media_type FROM messages WHERE id='MSG1'").Scan(&content, &mt)
	if content != "edited text" || mt != "image" {
		t.Fatalf("after edit: content=%q mt=%q", content, mt)
	}
	if err := store.MarkMessageRevoked("MSG1", "chat@g.us"); err != nil {
		t.Fatalf("MarkMessageRevoked: %v", err)
	}
	_ = db.QueryRow("SELECT content, media_type FROM messages WHERE id='MSG1'").Scan(&content, &mt)
	if content != "[deleted]" || mt != "" {
		t.Fatalf("after revoke: content=%q mt=%q", content, mt)
	}
}

func TestStickerAudioStoreAndReplaceFileExt(t *testing.T) {
	if got := replaceFileExt("tceos_sticker.jpg", ".webp"); got != "tceos_sticker.webp" {
		t.Fatalf("replaceFileExt = %q, want tceos_sticker.webp", got)
	}
	if got := replaceFileExt("clip.gif", "mp4"); got != "clip.mp4" {
		t.Fatalf("replaceFileExt = %q, want clip.mp4", got)
	}

	dp := "/v/t62.7117-24/aud_n.enc?ccb=11-4&oh=sig&oe=exp&_nc_sid=5e03e0&mms3=true"
	audioStk := &waProto.Message{
		AudioStickerMessage: &waProto.FutureProofMessage{
			Message: &waProto.Message{
				StickerMessage: &waProto.StickerMessage{
					Audio: &waE2E.StickerMessage_AudioMessage{
						AudioMessage: &waProto.AudioMessage{
							DirectPath:    proto.String(dp),
							MediaKey:      []byte{1, 2, 3},
							FileSHA256:    []byte{4, 5, 6},
							FileEncSHA256: []byte{7, 8, 9},
							FileLength:    proto.Uint64(1234),
							Seconds:       proto.Uint32(2),
						},
					},
				},
			},
		},
	}
	fn, loc, mk, sha, enc, flen, secs, ok := extractStickerAudioInfo(audioStk)
	if !ok || loc != dp || len(mk) != 3 || flen != 1234 || secs != 2 || fn == "" {
		t.Fatalf("extractStickerAudioInfo failed: ok=%v fn=%q loc=%q len=%d secs=%d", ok, fn, loc, flen, secs)
	}

	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	_, err = db.Exec(`
		CREATE TABLE messages (
			id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN,
			media_type TEXT, filename TEXT, url TEXT, media_key BLOB, file_sha256 BLOB, file_enc_sha256 BLOB, file_length INTEGER,
			PRIMARY KEY (id, chat_jid)
		);
		CREATE TABLE sticker_audio (
			message_id TEXT, chat_jid TEXT, filename TEXT, url TEXT, media_key BLOB,
			file_sha256 BLOB, file_enc_sha256 BLOB, file_length INTEGER, seconds INTEGER,
			PRIMARY KEY (message_id, chat_jid)
		);
	`)
	if err != nil {
		t.Fatalf("create tables: %v", err)
	}
	store := &MessageStore{db: db}
	if err := store.StoreStickerAudio("STK1", "chat@g.us", fn, loc, mk, sha, enc, flen, secs); err != nil {
		t.Fatalf("StoreStickerAudio: %v", err)
	}
	gotFn, gotURL, _, _, _, gotLen, err := store.GetStickerAudio("STK1", "chat@g.us")
	if err != nil || gotFn != fn || gotURL != dp || gotLen != 1234 {
		t.Fatalf("GetStickerAudio = (%q, %q, %d, %v)", gotFn, gotURL, gotLen, err)
	}
	// MarkMessageRevoked should also clean up sticker_audio
	if err := store.MarkMessageRevoked("STK1", "chat@g.us"); err != nil {
		t.Fatalf("MarkMessageRevoked: %v", err)
	}
	if _, _, _, _, _, _, err := store.GetStickerAudio("STK1", "chat@g.us"); err == nil {
		t.Fatalf("expected sticker_audio row to be deleted on revoke")
	}

	// Explicit mention resolution + deduplication
	jids, err := resolveMentionJIDs(context.Background(), nil, types.JID{User: "123", Server: types.GroupServer}, []string{"51955141614", "51955141614@s.whatsapp.net", "51999999999"}, false)
	if err != nil || len(jids) != 2 || jids[0] != "51955141614@s.whatsapp.net" || jids[1] != "51999999999@s.whatsapp.net" {
		t.Fatalf("resolveMentionJIDs = (%v, %v)", jids, err)
	}
}

func TestNormalizeProxyURL(t *testing.T) {
	norm, red, err := normalizeProxyURL("socks5h://user:secret@proxy.corp:1080")
	if err != nil || norm != "socks5://user:secret@proxy.corp:1080" || red != "socks5://user@proxy.corp:1080" {
		t.Fatalf("socks5h: norm=%q red=%q err=%v", norm, red, err)
	}
	norm, red, err = normalizeProxyURL("https://proxy.example.com:8443")
	if err != nil || norm != "https://proxy.example.com:8443" || red != "https://proxy.example.com:8443" {
		t.Fatalf("https: norm=%q red=%q err=%v", norm, red, err)
	}
	if _, _, err := normalizeProxyURL("ftp://bad.host:21"); err == nil {
		t.Fatalf("expected error for unsupported scheme")
	}
}

func TestReactionsQuotesAndEventResponses(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := initInteractionTables(db); err != nil {
		t.Fatalf("initInteractionTables: %v", err)
	}
	store := &MessageStore{db: db}

	// Reactions: insert, update, and delete on empty emoji
	now := time.Now()
	_ = store.StoreReaction("M1", "g@g.us", "u1@s.whatsapp.net", "👍", now)
	_ = store.StoreReaction("M1", "g@g.us", "u2@s.whatsapp.net", "👍", now)
	_ = store.StoreReaction("M1", "g@g.us", "u2@s.whatsapp.net", "❤️", now)
	_ = store.StoreReaction("M1", "g@g.us", "u1@s.whatsapp.net", "", now)
	var cnt int
	var emoji string
	_ = db.QueryRow("SELECT count(*), coalesce(max(emoji),'') FROM reactions WHERE message_id='M1'").Scan(&cnt, &emoji)
	if cnt != 1 || emoji != "❤️" {
		t.Fatalf("reactions after update/delete: cnt=%d emoji=%q", cnt, emoji)
	}

	// Quotes extraction + storage
	quotedMsg := &waProto.Message{
		ExtendedTextMessage: &waProto.ExtendedTextMessage{
			Text: proto.String("Si, confirmado"),
			ContextInfo: &waProto.ContextInfo{
				StanzaID:    proto.String("PARENT1"),
				Participant: proto.String("u1@s.whatsapp.net"),
				QuotedMessage: &waProto.Message{
					Conversation: proto.String("Nos vemos a las 5?"),
				},
			},
		},
	}
	qID, qSender, qText, ok := extractQuoteInfo(quotedMsg)
	if !ok || qID != "PARENT1" || qSender != "u1@s.whatsapp.net" || qText != "Nos vemos a las 5?" {
		t.Fatalf("extractQuoteInfo = (%q, %q, %q, %v)", qID, qSender, qText, ok)
	}
	if err := store.StoreQuote("REPLY1", "g@g.us", qID, qSender, qText); err != nil {
		t.Fatalf("StoreQuote: %v", err)
	}

	// Event responses aggregation
	_ = store.StoreEventResponse("EV1", "g@g.us", "u1@s.whatsapp.net", "GOING", 2, now)
	_ = store.StoreEventResponse("EV1", "g@g.us", "u2@s.whatsapp.net", "MAYBE", 0, now)
	_ = store.StoreEventResponse("EV1", "g@g.us", "u3@s.whatsapp.net", "NOT_GOING", 0, now)
	res, err := store.GetEventResponses("EV1", "g@g.us")
	if err != nil {
		t.Fatalf("GetEventResponses: %v", err)
	}
	counts := res["counts"].(map[string]int)
	if counts["GOING"] != 1 || counts["MAYBE"] != 1 || counts["NOT_GOING"] != 1 || res["total_extra_guests"].(int) != 2 {
		t.Fatalf("unexpected event response summary: %+v", res)
	}
}

func TestMediaDownloadKeys(t *testing.T) {
	b := []byte{1}
	cases := []struct {
		name               string
		url                string
		key, hash, encHash []byte
		complete, nilKeys  bool
	}{
		{"encrypted", "u", b, b, b, true, false},
		{"channel file without encryption", "u", []byte{}, b, []byte{}, true, true},
		{"no url", "", b, b, b, false, true},
		{"no hash to verify the file", "u", nil, nil, nil, false, true},
		{"key without encrypted hash", "u", b, b, nil, false, true},
		{"encrypted hash without key", "u", nil, b, b, false, true},
	}
	for _, tc := range cases {
		key, encHash, complete := mediaDownloadKeys(tc.url, tc.key, tc.hash, tc.encHash)
		if complete != tc.complete || (key == nil) != tc.nilKeys || (encHash == nil) != tc.nilKeys {
			t.Errorf("%s: got key=%v encHash=%v complete=%v", tc.name, key, encHash, complete)
		}
	}
}
