package main

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mdp/qrterminal"
	"github.com/polymorfa/hypermeow"
	"github.com/polymorfa/hypermeow/store"
)

const (
	apiPortFile       = "store/api-port"
	defaultDeviceName = "WhatsApp MCP"
)

var (
	bridgeVersion    = "dev"
	activeBridgePort int
	shutdownCh       = make(chan struct{}, 1)
	pairMgr          = &pairingManager{}
)

func parseSemverTuple(raw string) [3]uint32 {
	v := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if idx := strings.IndexAny(v, "-+"); idx >= 0 {
		v = v[:idx]
	}
	parts := strings.Split(v, ".")
	if len(parts) < 3 {
		return [3]uint32{0, 3, 1}
	}
	var out [3]uint32
	for i := 0; i < 3; i++ {
		n, err := strconv.ParseUint(parts[i], 10, 32)
		if err != nil {
			return [3]uint32{0, 3, 1}
		}
		out[i] = uint32(n)
	}
	return out
}

// configureDeviceProps sets the linked-device name shown in WhatsApp -> Linked Devices
// (overriding whatsmeow's default "whatsmeow"). Takes effect when pairing a device.
func configureDeviceProps() string {
	name := strings.TrimSpace(os.Getenv("WHATSAPP_DEVICE_NAME"))
	if name == "" {
		name = defaultDeviceName
	}
	store.SetOSInfo(name, parseSemverTuple(bridgeVersion))
	return name
}

func requestGracefulShutdown() {
	select {
	case shutdownCh <- struct{}{}:
	default:
	}
}

// bindLocalListener binds to 127.0.0.1. When explicitPort > 0 it binds strictly
// to that port; otherwise it tries 8080..8099 and finally an ephemeral port.
func bindLocalListener(explicitPort int) (net.Listener, int, error) {
	if explicitPort > 0 {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", explicitPort))
		if err != nil {
			return nil, 0, err
		}
		return ln, explicitPort, nil
	}
	for p := 8080; p <= 8099; p++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err == nil {
			return ln, p, nil
		}
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	return ln, port, nil
}

func writePortFile(path string, port int) error {
	payload := []byte(strconv.Itoa(port) + "\n")
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, payload, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(path)
		if rerr := os.Rename(tmp, path); rerr != nil {
			_ = os.Remove(tmp)
			return rerr
		}
	}
	return nil
}

func removePortFileIfMatches(path string, port int) {
	if port <= 0 {
		return
	}
	if readPortFile(path) == port {
		_ = os.Remove(path)
	}
}

func digitsOnly(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

type pairingManager struct {
	mu           sync.RWMutex
	qrCode       string
	qrASCII      string
	pairingCode  string
	pairingPhone string
	lastError    string
	qrActive     bool
	cancelQR     context.CancelFunc
}

func (m *pairingManager) clearOnLogin() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.qrCode = ""
	m.qrASCII = ""
	m.pairingCode = ""
	m.pairingPhone = ""
	m.lastError = ""
	m.qrActive = false
	if m.cancelQR != nil {
		m.cancelQR()
		m.cancelQR = nil
	}
}

func (m *pairingManager) snapshot() map[string]interface{} {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := map[string]interface{}{
		"qr_active": m.qrActive,
	}
	if m.qrCode != "" {
		out["qr_code"] = m.qrCode
		out["qr_ascii"] = m.qrASCII
	}
	if m.pairingCode != "" {
		out["pairing_code"] = m.pairingCode
		out["pairing_phone"] = m.pairingPhone
	}
	if m.lastError != "" {
		out["last_error"] = m.lastError
	}
	return out
}

func (m *pairingManager) startQR(client *whatsmeow.Client, printStdout bool) error {
	if client.Store.ID != nil {
		if !client.IsConnected() {
			return client.Connect()
		}
		return nil
	}

	m.mu.Lock()
	if m.qrActive {
		m.mu.Unlock()
		return nil
	}
	if m.cancelQR != nil {
		m.cancelQR()
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancelQR = cancel
	m.qrActive = true
	m.pairingCode = ""
	m.pairingPhone = ""
	m.lastError = ""
	m.mu.Unlock()

	if client.IsConnected() {
		client.Disconnect()
	}

	qrChan, err := client.GetQRChannel(ctx)
	if err != nil {
		m.mu.Lock()
		m.qrActive = false
		m.lastError = err.Error()
		m.mu.Unlock()
		cancel()
		return err
	}

	if err := client.Connect(); err != nil {
		m.mu.Lock()
		m.qrActive = false
		m.lastError = err.Error()
		m.mu.Unlock()
		cancel()
		return err
	}

	go func() {
		defer func() {
			m.mu.Lock()
			m.qrActive = false
			m.mu.Unlock()
		}()
		for evt := range qrChan {
			switch evt.Event {
			case "code":
				var buf bytes.Buffer
				qrterminal.GenerateHalfBlock(evt.Code, qrterminal.L, &buf)
				ascii := buf.String()
				m.mu.Lock()
				m.qrCode = evt.Code
				m.qrASCII = ascii
				m.lastError = ""
				m.mu.Unlock()
				if printStdout {
					fmt.Println("\nScan this QR code with your WhatsApp app:")
					fmt.Print(ascii)
				}
			case "success":
				m.clearOnLogin()
				if printStdout {
					fmt.Println("\nSuccessfully connected and authenticated!")
				}
				return
			case "timeout":
				m.mu.Lock()
				m.qrCode = ""
				m.qrASCII = ""
				m.lastError = "QR code expired; call session_pair to generate a fresh QR code."
				m.mu.Unlock()
				return
			}
		}
	}()

	return nil
}

func (m *pairingManager) waitForQR(client *whatsmeow.Client, timeout time.Duration) (string, string, error) {
	if err := m.startQR(client, true); err != nil {
		return "", "", err
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if client.IsLoggedIn() {
			m.clearOnLogin()
			return "", "", nil
		}
		m.mu.RLock()
		code, ascii, lastErr := m.qrCode, m.qrASCII, m.lastError
		m.mu.RUnlock()
		if code != "" {
			return code, ascii, nil
		}
		if lastErr != "" {
			return "", "", fmt.Errorf("%s", lastErr)
		}
		time.Sleep(200 * time.Millisecond)
	}
	return "", "", fmt.Errorf("timed out waiting for WhatsApp QR code")
}

func (m *pairingManager) requestPairingCode(client *whatsmeow.Client, phone string) (string, error) {
	digits := digitsOnly(phone)
	if len(digits) < 7 {
		return "", fmt.Errorf("phone must include country code digits (e.g. 519XXXXXXXX)")
	}
	if client.Store.ID != nil && client.IsLoggedIn() {
		return "", fmt.Errorf("WhatsApp is already logged in")
	}

	m.mu.Lock()
	if m.cancelQR != nil {
		m.cancelQR()
		m.cancelQR = nil
	}
	m.qrActive = false
	m.qrCode = ""
	m.qrASCII = ""
	m.lastError = ""
	m.mu.Unlock()

	if client.IsConnected() {
		client.Disconnect()
		time.Sleep(300 * time.Millisecond)
	}
	if err := client.Connect(); err != nil {
		m.mu.Lock()
		m.lastError = err.Error()
		m.mu.Unlock()
		return "", err
	}
	// Give the websocket a brief moment to establish before requesting the pairing code
	time.Sleep(1500 * time.Millisecond)
	if client.Store.ID != nil && client.IsLoggedIn() {
		return "", fmt.Errorf("WhatsApp is already logged in") // removed session added back: its link was still valid
	}

	code, err := client.PairPhone(context.Background(), digits, true, whatsmeow.PairClientChrome, "Chrome (Linux)")
	if err != nil {
		m.mu.Lock()
		m.lastError = err.Error()
		m.mu.Unlock()
		return "", err
	}

	m.mu.Lock()
	m.pairingCode = code
	m.pairingPhone = digits
	m.lastError = ""
	m.mu.Unlock()
	fmt.Printf("\n=== PAIRING CODE for %s: %s ===\n", digits, code)
	return code, nil
}
