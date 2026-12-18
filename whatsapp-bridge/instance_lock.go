package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	bridgeLockFilename     = "bridge.lock"
	exitCodeAlreadyRunning = 42
)

// ErrBridgeAlreadyRunning is returned when another whatsapp-bridge process already holds
// the exclusive OS file lock for the target store directory.
var ErrBridgeAlreadyRunning = errors.New("another whatsapp-bridge instance is already running")

// BridgeLockInfo stores metadata about the process currently holding bridge.lock.
type BridgeLockInfo struct {
	PID       int    `json:"pid"`
	Port      int    `json:"port,omitempty"`
	StartedAt string `json:"started_at,omitempty"`
}

// BridgeLock owns an exclusive OS-level file lock on <storeDir>/bridge.lock.
// The kernel automatically releases the lock if the process crashes or is SIGKILL'd.
type BridgeLock struct {
	file *os.File
	path string
	meta BridgeLockInfo
}

// resolveStoreDir returns the bridge store directory (WHATSAPP_STORE_DIR or default "store").
func resolveStoreDir() string {
	if dir := strings.TrimSpace(os.Getenv("WHATSAPP_STORE_DIR")); dir != "" {
		return dir
	}
	return "store"
}

// acquireBridgeLock acquires a non-blocking exclusive OS lock on <storeDir>/bridge.lock.
// If another live whatsapp-bridge already holds the lock, it returns ErrBridgeAlreadyRunning
// together with the best-effort metadata read from the existing lock file.
func acquireBridgeLock(storeDir string) (*BridgeLock, BridgeLockInfo, error) {
	if storeDir == "" {
		storeDir = "store"
	}
	if err := os.MkdirAll(storeDir, 0700); err != nil {
		return nil, BridgeLockInfo{}, fmt.Errorf("create store directory %s: %w", storeDir, err)
	}

	lockPath := filepath.Join(storeDir, bridgeLockFilename)
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, BridgeLockInfo{}, fmt.Errorf("open bridge lock %s: %w", lockPath, err)
	}

	if err := tryLockFile(f); err != nil {
		existing := readBridgeLockInfoFromFile(f)
		_ = f.Close()
		if errors.Is(err, ErrBridgeAlreadyRunning) {
			return nil, existing, ErrBridgeAlreadyRunning
		}
		return nil, BridgeLockInfo{}, fmt.Errorf("lock %s: %w", lockPath, err)
	}

	lock := &BridgeLock{
		file: f,
		path: lockPath,
		meta: BridgeLockInfo{
			PID:       os.Getpid(),
			StartedAt: time.Now().UTC().Format(time.RFC3339),
		},
	}
	if err := lock.writeMeta(); err != nil {
		_ = lock.Release()
		return nil, BridgeLockInfo{}, fmt.Errorf("write bridge lock metadata: %w", err)
	}
	return lock, lock.meta, nil
}

// UpdatePort records the bound local HTTP port in bridge.lock in-place (preserving the locked inode).
func (l *BridgeLock) UpdatePort(port int) error {
	if l == nil || l.file == nil {
		return nil
	}
	l.meta.Port = port
	return l.writeMeta()
}

func (l *BridgeLock) writeMeta() error {
	payload, err := json.Marshal(l.meta)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	if err := l.file.Truncate(0); err != nil {
		return err
	}
	if _, err := l.file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if _, err := l.file.Write(payload); err != nil {
		return err
	}
	return l.file.Sync()
}

// Release clears metadata, releases the OS lock, and closes the file descriptor.
// The lock file itself is intentionally kept on disk (never unlinked) to avoid the
// classic flock inode-replacement race between concurrent starters.
func (l *BridgeLock) Release() error {
	if l == nil || l.file == nil {
		return nil
	}
	f := l.file
	l.file = nil
	_ = f.Truncate(0)
	_ = f.Sync()
	unlockErr := unlockFile(f)
	closeErr := f.Close()
	if unlockErr != nil {
		return unlockErr
	}
	return closeErr
}

func readBridgeLockInfoFromFile(f *os.File) BridgeLockInfo {
	if f == nil {
		return BridgeLockInfo{}
	}
	_, _ = f.Seek(0, io.SeekStart)
	data, err := io.ReadAll(io.LimitReader(f, 4096))
	if err != nil || len(data) == 0 {
		return BridgeLockInfo{}
	}
	var info BridgeLockInfo
	_ = json.Unmarshal(data, &info)
	return info
}

func readPortFile(path string) int {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	p, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || p < 1 || p > 65535 {
		return 0
	}
	return p
}
