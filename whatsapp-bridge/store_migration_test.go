package main

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/polymorfa/hypermeow/store/sqlstore"
	waLog "github.com/polymorfa/hypermeow/util/log"
)

func openStore(dsn string) error {
	c, err := sqlstore.New(context.Background(), "sqlite3", dsn, waLog.Noop)
	if err == nil {
		err = c.Close()
	}
	return err
}

// whatsmeowStore creates a store with the schema whatsmeow leaves at its v16.
func whatsmeowStore(t *testing.T) string {
	t.Helper()
	dsn := "file:" + filepath.ToSlash(filepath.Join(t.TempDir(), "whatsapp.db")) + "?_foreign_keys=on"
	if err := adoptWhatsmeowStore(dsn); err != nil { // no tables yet
		t.Fatal(err)
	}
	if err := openStore(dsn); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range []string{
		`DROP INDEX whatsmeow_sender_keys_sender_idx`,
		`ALTER TABLE whatsmeow_contacts DROP COLUMN username`,
		`ALTER TABLE whatsmeow_device DROP COLUMN is_hosted`,
		`ALTER TABLE whatsmeow_event_buffer DROP COLUMN group_status`,
		`DROP TABLE whatsmeow_kyber_state`, `DROP TABLE whatsmeow_kyber_pre_keys`,
		`UPDATE whatsmeow_version SET version=16`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	return dsn
}

func TestAdoptWhatsmeowStore(t *testing.T) {
	if openStore(whatsmeowStore(t)) == nil {
		t.Fatal("hypermeow now opens a whatsmeow v16 store on its own: adoptWhatsmeowStore is no longer needed")
	}
	dsn := whatsmeowStore(t)
	for range 2 { // the second start must change nothing
		if err := adoptWhatsmeowStore(dsn); err != nil {
			t.Fatal(err)
		}
		if err := openStore(dsn); err != nil {
			t.Fatal(err)
		}
	}
}
