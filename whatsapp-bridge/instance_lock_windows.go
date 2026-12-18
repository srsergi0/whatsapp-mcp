//go:build windows

package main

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

const (
	winLockfileFailImmediately = 0x00000001
	winLockfileExclusiveLock   = 0x00000002
	// Lock a 1-byte sentinel far past the JSON metadata at offset 0 so other processes
	// (e.g. Bun MCP clients) can still read bridge.lock without hitting ERROR_LOCK_VIOLATION.
	winBridgeLockOffset = 0x10000000
	winErrLockViolation = syscall.Errno(33)
	winErrSharingViol   = syscall.Errno(32)
)

var (
	modKernel32      = syscall.NewLazyDLL("kernel32.dll")
	procLockFileEx   = modKernel32.NewProc("LockFileEx")
	procUnlockFileEx = modKernel32.NewProc("UnlockFileEx")
)

func tryLockFile(f *os.File) error {
	var ol syscall.Overlapped
	ol.Offset = winBridgeLockOffset
	r1, _, err := procLockFileEx.Call(
		uintptr(f.Fd()),
		uintptr(winLockfileExclusiveLock|winLockfileFailImmediately),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&ol)),
	)
	if r1 != 0 {
		return nil
	}
	if errors.Is(err, winErrLockViolation) || errors.Is(err, winErrSharingViol) {
		return ErrBridgeAlreadyRunning
	}
	return err
}

func unlockFile(f *os.File) error {
	var ol syscall.Overlapped
	ol.Offset = winBridgeLockOffset
	r1, _, err := procUnlockFileEx.Call(
		uintptr(f.Fd()),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&ol)),
	)
	if r1 != 0 {
		return nil
	}
	return err
}
