package main

import (
	"crypto/sha256"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
)

func TestPollResultsKeepsLatestVotePerIdentity(t *testing.T) {
	dir := t.TempDir()
	polls := filepath.Join(dir, "polls.jsonl")
	votes := filepath.Join(dir, "votes.jsonl")
	appendJSONL(polls, map[string]any{"id": "p", "question": "Pick one", "options": []string{"A", "B", "C"}})
	addVote := func(voter, ts, option string) {
		hashes := []string{}
		if option != "" {
			hash := fmt.Sprintf("%x", sha256.Sum256([]byte(option)))
			hashes = []string{hash, hash}
		}
		appendJSONL(votes, map[string]any{"poll_id": "p", "voter": voter, "ts": ts, "selected_hashes": hashes})
	}
	addVote("person@lid", "2026-12-01T10:00:00Z", "A")
	addVote("person@s.whatsapp.net", "2026-12-01T12:00:00Z", "B")
	addVote("person@lid", "2026-12-01T11:00:00Z", "A")
	addVote("other@s.whatsapp.net", "2026-12-01T10:00:00Z", "A")
	addVote("other@s.whatsapp.net", "2026-12-01T11:00:00Z", "")

	got, err := pollResults(polls, votes, "p", func(voter string) string {
		if voter == "person@lid" {
			return "person@s.whatsapp.net"
		}
		return voter
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := (map[string]int{"A": 0, "B": 1, "C": 0}); !reflect.DeepEqual(got["tally"], want) {
		t.Fatalf("tally = %v, want %v", got["tally"], want)
	}
	if rows := got["voters"].([]map[string]any); len(rows) != 2 {
		t.Fatalf("voters = %v, want two identities", rows)
	}
}

func TestRecentEventsAppliesFiltersBeforeLimit(t *testing.T) {
	file := filepath.Join(t.TempDir(), "events.jsonl")
	appendJSONL(file, map[string]any{"type": "receipt", "chat_jid": "a", "ts": "1"})
	appendJSONL(file, map[string]any{"type": "receipt", "chat_jid": "a", "ts": "2"})
	appendJSONL(file, map[string]any{"type": "receipt", "chat_jid": "b", "ts": "3"})
	appendJSONL(file, map[string]any{"type": "presence", "chat_jid": "a", "ts": "4"})
	got, err := recentEvents(file, 1, "receipt", "a")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0]["ts"] != "2" {
		t.Fatalf("recentEvents = %v, want the latest matching event", got)
	}
}
