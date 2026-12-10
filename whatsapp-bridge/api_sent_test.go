package main

import (
	"testing"
	"time"
)

// Messages the bridge sends through its API are marked in api_sent, and the mark survives a later
// INSERT OR REPLACE of the same message (edits, history sync).
func TestMarkAPISentSurvivesReplace(t *testing.T) {
	store, err := NewMessageStoreAt(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	now := time.Now()
	if err := store.StoreChat("51@s.whatsapp.net", "Ana", now); err != nil {
		t.Fatal(err)
	}
	if err := store.MarkAPISent("BOT1", "51@s.whatsapp.net", now); err != nil {
		t.Fatal(err)
	}
	if err := store.MarkAPISent("BOT1", "51@s.whatsapp.net", now); err != nil { // idempotent
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := store.StoreMessage("BOT1", "51@s.whatsapp.net", "me", "hola", now, true, "", "", "", nil, nil, nil, 0); err != nil {
			t.Fatal(err)
		}
	}
	_ = store.StoreMessage("PHONE1", "51@s.whatsapp.net", "me", "desde el móvil", now, true, "", "", "", nil, nil, nil, 0)
	var n int
	err = store.db.QueryRow(`SELECT count(*) FROM messages m WHERE m.is_from_me = 1
		AND EXISTS (SELECT 1 FROM api_sent a WHERE a.id = m.id AND a.chat_jid = m.chat_jid)`).Scan(&n)
	if err != nil || n != 1 {
		t.Fatalf("api_sent marks: got %d (err %v), want 1", n, err)
	}
}
