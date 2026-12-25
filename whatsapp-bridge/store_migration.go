package main

import (
	"database/sql"
	"fmt"
)

// adoptWhatsmeowStore prepares a whatsapp.db last opened by whatsmeow for hypermeow. Both number
// their schema versions alone after v15: whatsmeow's v16 is hypermeow's v19. Without this, hypermeow
// adds that column again, fails, and the linked account cannot start.
func adoptWhatsmeowStore(dsn string) error {
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return err
	}
	defer db.Close()

	var found int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='whatsmeow_version'`).Scan(&found); err != nil || found == 0 {
		return err
	}
	var version int
	if err := db.QueryRow(`SELECT version FROM whatsmeow_version`).Scan(&version); err == sql.ErrNoRows {
		return nil
	} else if err != nil {
		return err
	}
	if version != 16 {
		return nil
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('whatsmeow_chat_settings') WHERE name='wasa_root_secret_id'`).Scan(&found); err != nil || found == 0 {
		return err
	}

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, step := range []string{
		`CREATE INDEX whatsmeow_sender_keys_sender_idx ON whatsmeow_sender_keys (our_jid, sender_id)`, // hypermeow v16; v17 is PostgreSQL only
		`ALTER TABLE whatsmeow_contacts ADD COLUMN username TEXT`,                                     // v18
		`UPDATE whatsmeow_version SET version=19`,
	} {
		if _, err := tx.Exec(step); err != nil {
			return fmt.Errorf("%s: %w", step, err)
		}
	}
	return tx.Commit()
}
