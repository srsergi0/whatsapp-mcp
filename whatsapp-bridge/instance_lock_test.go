package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestAcquireBridgeLockSingleInstance(t *testing.T) {
	storeDir := t.TempDir()

	lock1, info1, err := acquireBridgeLock(storeDir)
	if err != nil {
		t.Fatalf("acquireBridgeLock first failed: %v", err)
	}
	if info1.PID != os.Getpid() {
		t.Fatalf("expected PID %d, got %d", os.Getpid(), info1.PID)
	}

	if err := lock1.UpdatePort(8087); err != nil {
		t.Fatalf("UpdatePort failed: %v", err)
	}

	// Second acquisition on the same store directory must fail with ErrBridgeAlreadyRunning
	// and report the current holder's PID and port.
	lock2, existing, err := acquireBridgeLock(storeDir)
	if !errors.Is(err, ErrBridgeAlreadyRunning) {
		if lock2 != nil {
			_ = lock2.Release()
		}
		t.Fatalf("expected ErrBridgeAlreadyRunning, got lock=%v err=%v", lock2, err)
	}
	if existing.PID != os.Getpid() || existing.Port != 8087 {
		t.Fatalf("expected existing pid=%d port=8087, got %+v", os.Getpid(), existing)
	}

	if err := lock1.Release(); err != nil {
		t.Fatalf("Release failed: %v", err)
	}

	// Lock file stays on disk (truncated, not unlinked) and can be reacquired cleanly.
	lockPath := filepath.Join(storeDir, bridgeLockFilename)
	data, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("expected bridge.lock to remain on disk after Release: %v", err)
	}
	if len(strings.TrimSpace(string(data))) != 0 {
		t.Fatalf("expected empty bridge.lock after Release, got %q", string(data))
	}

	lock3, _, err := acquireBridgeLock(storeDir)
	if err != nil {
		t.Fatalf("reacquire after Release failed: %v", err)
	}
	defer lock3.Release()
}

func TestStartRESTServerHealthAndPortFile(t *testing.T) {
	storeDir := t.TempDir()

	lock, _, err := acquireBridgeLock(storeDir)
	if err != nil {
		t.Fatalf("acquireBridgeLock failed: %v", err)
	}
	defer lock.Release()

	token, err := bridgeTokenAt(storeDir)
	if err != nil {
		t.Fatalf("bridgeTokenAt failed: %v", err)
	}
	mgr, err := NewSessionManager(storeDir, nil, nil)
	if err != nil {
		t.Fatalf("NewSessionManager failed: %v", err)
	}
	defer mgr.ShutdownAll()

	srv, port, err := startRESTServer(mgr, storeDir, 0, token, lock)
	if err != nil {
		t.Fatalf("startRESTServer failed: %v", err)
	}
	defer func() {
		_ = srv.Close()
		removePortFileIfMatches(filepath.Join(storeDir, "api-port"), port)
	}()

	if got := readPortFile(filepath.Join(storeDir, "api-port")); got != port {
		t.Fatalf("expected api-port=%d, got %d", port, got)
	}

	// Unauthenticated request must be rejected.
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/health", port))
	if err != nil {
		t.Fatalf("unauthenticated /api/health request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", resp.StatusCode)
	}

	// Authenticated /api/health must return PID and bound port.
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/api/health", port), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("authenticated /api/health request failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/health, got %d", resp.StatusCode)
	}
	var payload struct {
		Success bool   `json:"success"`
		Status  string `json:"status"`
		PID     int    `json:"pid"`
		Port    int    `json:"port"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode /api/health failed: %v", err)
	}
	if !payload.Success || payload.Status != "ok" || payload.PID != os.Getpid() || payload.Port != port {
		t.Fatalf("unexpected /api/health payload: %+v", payload)
	}
}

func TestSingleBridgeBinaryEnforcedAcrossProcesses(t *testing.T) {
	binDir := t.TempDir()
	binPath := filepath.Join(binDir, "whatsapp-bridge-test")
	build := exec.Command("go", "build", "-o", binPath, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=1")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("failed to build test whatsapp-bridge binary: %v\n%s", err, string(out))
	}

	storeDir := t.TempDir()
	baseEnv := make([]string, 0, len(os.Environ())+2)
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "WHATSAPP_STORE_DIR=") || strings.HasPrefix(kv, "WHATSAPP_BRIDGE_PORT=") {
			continue
		}
		baseEnv = append(baseEnv, kv)
	}
	baseEnv = append(baseEnv, "WHATSAPP_STORE_DIR="+storeDir)

	// Start primary bridge process (port auto-selected, no WHATSAPP_BRIDGE_PORT set).
	primary := exec.Command(binPath)
	primary.Env = baseEnv
	var primaryOut bytes.Buffer
	primary.Stdout = &primaryOut
	primary.Stderr = &primaryOut
	if err := primary.Start(); err != nil {
		t.Fatalf("start primary bridge failed: %v", err)
	}
	defer func() {
		if primary.Process != nil {
			_ = primary.Process.Kill()
			_ = primary.Wait()
		}
	}()

	// Wait for primary bridge to become healthy.
	var primaryPort int
	var token string
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		p := readPortFile(filepath.Join(storeDir, "api-port"))
		tokBytes, err := os.ReadFile(filepath.Join(storeDir, "api-token"))
		if p > 0 && err == nil {
			tok := strings.TrimSpace(string(tokBytes))
			req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/api/health", p), nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			if resp, rerr := http.DefaultClient.Do(req); rerr == nil {
				resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					primaryPort = p
					token = tok
					break
				}
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if primaryPort == 0 {
		t.Fatalf("primary bridge did not become healthy in time:\n%s", primaryOut.String())
	}

	// Launch 3 concurrent duplicate bridge processes against the same storeDir.
	// Every duplicate must exit immediately with exitCodeAlreadyRunning (42) without
	// binding another port or overwriting api-port / bridge.lock.
	const duplicates = 3
	var wg sync.WaitGroup
	errCh := make(chan error, duplicates)
	for i := 0; i < duplicates; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			dup := exec.Command(binPath)
			dup.Env = baseEnv
			out, err := dup.CombinedOutput()
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) {
				errCh <- fmt.Errorf("duplicate #%d did not exit with error (err=%v, out=%s)", idx, err, string(out))
				return
			}
			if exitErr.ExitCode() != exitCodeAlreadyRunning {
				errCh <- fmt.Errorf("duplicate #%d exited with code %d, want %d (out=%s)", idx, exitErr.ExitCode(), exitCodeAlreadyRunning, string(out))
				return
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	// Verify api-port and bridge.lock still point exclusively to the primary bridge.
	if got := readPortFile(filepath.Join(storeDir, "api-port")); got != primaryPort {
		t.Fatalf("api-port was overwritten: got %d, want %d", got, primaryPort)
	}
	lockBytes, err := os.ReadFile(filepath.Join(storeDir, bridgeLockFilename))
	if err != nil {
		t.Fatalf("read bridge.lock failed: %v", err)
	}
	var lockInfo BridgeLockInfo
	if err := json.Unmarshal(lockBytes, &lockInfo); err != nil {
		t.Fatalf("parse bridge.lock failed: %v", err)
	}
	if lockInfo.PID != primary.Process.Pid || lockInfo.Port != primaryPort {
		t.Fatalf("bridge.lock corrupted: got %+v, want pid=%d port=%d", lockInfo, primary.Process.Pid, primaryPort)
	}

	// Gracefully shut down the primary bridge and verify a fresh bridge can start cleanly afterward.
	shutdownReq, _ := http.NewRequest(
		http.MethodPost,
		fmt.Sprintf("http://127.0.0.1:%d/api/action", primaryPort),
		strings.NewReader(`{"action":"shutdown"}`),
	)
	shutdownReq.Header.Set("Authorization", "Bearer "+token)
	shutdownReq.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(shutdownReq)
	if err != nil {
		t.Fatalf("shutdown request failed: %v", err)
	}
	resp.Body.Close()

	waitDone := make(chan error, 1)
	go func() { waitDone <- primary.Wait() }()
	select {
	case <-waitDone:
	case <-time.After(10 * time.Second):
		t.Fatalf("primary bridge did not exit after shutdown:\n%s", primaryOut.String())
	}

	// Verify lock is now released and can be acquired immediately.
	lockAfter, _, err := acquireBridgeLock(storeDir)
	if err != nil {
		t.Fatalf("expected bridge.lock to be released after primary shutdown, got: %v", err)
	}
	_ = lockAfter.Release()
}
