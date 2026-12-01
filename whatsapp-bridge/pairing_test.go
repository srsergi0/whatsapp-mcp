package main

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestBindLocalListenerAutoFallback(t *testing.T) {
	// Occupy 8080 if free, then verify bindLocalListener(0) picks another free port
	lnBusy, err := net.Listen("tcp", "127.0.0.1:8080")
	if err == nil {
		defer lnBusy.Close()
	}

	ln, port, err := bindLocalListener(0)
	if err != nil {
		t.Fatalf("bindLocalListener(0) failed: %v", err)
	}
	defer ln.Close()

	if port == 8080 {
		t.Fatalf("expected fallback port when 8080 is busy, got 8080")
	}
	if port < 1 || port > 65535 {
		t.Fatalf("unexpected port: %d", port)
	}
}

func TestWritePortFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "api-port")
	if err := writePortFile(path, 8085); err != nil {
		t.Fatalf("writePortFile failed: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read api-port failed: %v", err)
	}
	if string(got) != fmt.Sprintf("%d\n", 8085) {
		t.Fatalf("unexpected api-port content: %q", string(got))
	}
}

func TestDigitsOnly(t *testing.T) {
	if got := digitsOnly("+51 987-654-321"); got != "51987654321" {
		t.Fatalf("expected 51987654321, got %q", got)
	}
}
