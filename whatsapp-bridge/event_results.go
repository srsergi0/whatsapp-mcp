package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"time"
)

func visitJSONL(path string, visit func(map[string]any)) error {
	file, err := os.Open(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		var row map[string]any
		if json.Unmarshal(scanner.Bytes(), &row) == nil && row != nil {
			visit(row)
		}
	}
	return scanner.Err()
}

func recentEvents(path string, limit int, eventType, chat string) ([]map[string]any, error) {
	rows := make([]map[string]any, 0, limit)
	err := visitJSONL(path, func(row map[string]any) {
		if (eventType != "" && row["type"] != eventType) || (chat != "" && row["chat_jid"] != chat) {
			return
		}
		if len(rows) == limit {
			copy(rows, rows[1:])
			rows[len(rows)-1] = row
			return
		}
		rows = append(rows, row)
	})
	return rows, err
}

func pollResults(pollsPath, votesPath, id string, canonical func(string) string) (map[string]any, error) {
	var poll map[string]any
	if err := visitJSONL(pollsPath, func(row map[string]any) {
		if row["id"] == id {
			poll = row
		}
	}); err != nil {
		return nil, err
	}
	if poll == nil {
		return nil, fmt.Errorf("poll %s not found in local store (only polls created by this bridge are tracked)", id)
	}

	latest := make(map[string]map[string]any)
	identities := make(map[string]string)
	if err := visitJSONL(votesPath, func(row map[string]any) {
		if row["poll_id"] != id {
			return
		}
		voter, _ := row["voter"].(string)
		if voter == "" {
			return
		}
		if identities[voter] == "" {
			identities[voter] = canonical(voter)
		}
		key := identities[voter]
		when, _ := time.Parse(time.RFC3339Nano, pStr(row, "ts"))
		previous, _ := time.Parse(time.RFC3339Nano, pStr(latest[key], "ts"))
		if !when.Before(previous) {
			latest[key] = row
		}
	}); err != nil {
		return nil, err
	}

	options := pStrList(poll, "options")
	byHash := make(map[string]string, len(options))
	tally := make(map[string]int, len(options))
	for _, option := range options {
		hash := sha256.Sum256([]byte(option))
		byHash[hex.EncodeToString(hash[:])] = option
		tally[option] = 0
	}
	voters := make([]map[string]any, 0, len(latest))
	keys := make([]string, 0, len(latest))
	for voter := range latest {
		keys = append(keys, voter)
	}
	sort.Strings(keys)
	for _, voter := range keys {
		row := latest[voter]
		selected := make([]string, 0)
		counted := make(map[string]bool)
		for _, hash := range pStrList(row, "selected_hashes") {
			if option, ok := byHash[hash]; ok && !counted[option] {
				tally[option]++
				selected = append(selected, option)
				counted[option] = true
			}
		}
		voters = append(voters, map[string]any{"voter": voter, "selected": selected, "ts": row["ts"]})
	}
	return map[string]any{"poll": poll, "tally": tally, "voters": voters}, nil
}
