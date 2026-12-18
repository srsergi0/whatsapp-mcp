package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestProxyMultipleClientsReuseSharedServer(t *testing.T) {
	const secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	var nextSession atomic.Int64
	var handledCalls atomic.Int64
	var deletedSessions atomic.Int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/mcp" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+secret {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodDelete {
			deletedSessions.Add(1)
			w.WriteHeader(http.StatusNoContent)
			return
		}

		var req struct {
			ID     interface{} `json:"id"`
			Method string      `json:"method"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		handledCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")

		switch req.Method {
		case "initialize":
			sid := fmt.Sprintf("sess-%d", nextSession.Add(1))
			w.Header().Set("Mcp-Session-Id", sid)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]interface{}{
					"protocolVersion": "2024-11-05",
					"serverInfo":      map[string]string{"name": "shared-test"},
				},
			})
		case "tools/call":
			sid := r.Header.Get("Mcp-Session-Id")
			if sid == "" {
				http.Error(w, "missing session", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]interface{}{
					"bridge_pid": 99999,
					"session_id": sid,
				},
			})
		default:
			w.WriteHeader(http.StatusAccepted)
		}
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse url: %v", err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatalf("parse port: %v", err)
	}

	tokenPath := filepath.Join(t.TempDir(), "mcp-token")
	if err := os.WriteFile(tokenPath, []byte(secret+"\n"), 0600); err != nil {
		t.Fatalf("write token file: %v", err)
	}

	const clients = 4
	var wg sync.WaitGroup
	errCh := make(chan error, clients)
	for i := 0; i < clients; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			in := strings.NewReader(strings.Join([]string{
				`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}`,
				`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
				`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"session_status","arguments":{}}}`,
			}, "\n") + "\n")
			var out bytes.Buffer
			if err := run(context.Background(), in, &out, tokenPath, port); err != nil {
				errCh <- fmt.Errorf("proxy client #%d failed: %w", idx, err)
				return
			}
			lines := strings.Split(strings.TrimSpace(out.String()), "\n")
			if len(lines) != 2 {
				errCh <- fmt.Errorf("proxy client #%d expected 2 JSON-RPC responses, got %d (%q)", idx, len(lines), out.String())
				return
			}
			if !strings.Contains(lines[1], `"bridge_pid":99999`) {
				errCh <- fmt.Errorf("proxy client #%d unexpected tool response: %s", idx, lines[1])
				return
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	if got := nextSession.Load(); got != clients {
		t.Fatalf("expected %d distinct proxy sessions on shared server, got %d", clients, got)
	}
	if got := deletedSessions.Load(); got != clients {
		t.Fatalf("expected %d cleaned-up proxy sessions, got %d", clients, got)
	}
	if got := handledCalls.Load(); got != clients*3 {
		t.Fatalf("expected %d forwarded RPC requests, got %d", clients*3, got)
	}
}
