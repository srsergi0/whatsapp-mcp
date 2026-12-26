package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/polymorfa/hypermeow"
	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/store/sqlstore"
	"github.com/polymorfa/hypermeow/types/events"
	waLog "github.com/polymorfa/hypermeow/util/log"
)

const defaultSessionName = "default"

// SessionMeta describes a persisted WhatsApp session in store/sessions.json.
type SessionMeta struct {
	Name      string `json:"name"`
	Dir       string `json:"dir"` // relative to SessionManager.baseDir ("." for default, "sessions/<name>" for others)
	CreatedAt string `json:"created_at"`
}

// SessionsRegistry is the shared registry file read by both the Go bridge and Bun MCP server.
type SessionsRegistry struct {
	DefaultSession string                 `json:"default_session"`
	Sessions       map[string]SessionMeta `json:"sessions"`
}

// WhatsAppSession holds a single active WhatsApp account inside the shared bridge process.
type WhatsAppSession struct {
	Name      string
	Dir       string
	Client    *whatsmeow.Client
	Container *sqlstore.Container
	Store     *MessageStore
	PairMgr   *pairingManager
	Hooks     *HookManager
	Calls     *CallManager
	Logger    waLog.Logger
}

// Close disconnects the WhatsApp client and closes its SQLite handles.
func (s *WhatsAppSession) Close() {
	if s == nil {
		return
	}
	if s.Calls != nil {
		s.Calls.hangupAll()
	}
	if s.Client != nil {
		s.Client.Disconnect()
	}
	if s.Store != nil {
		_ = s.Store.Close()
	}
	if s.Container != nil {
		_ = s.Container.Close()
	}
}

// Status returns a compact snapshot of this session's state.
func (s *WhatsAppSession) Status(isDefault bool) map[string]interface{} {
	data := map[string]interface{}{
		"session":    s.Name,
		"is_default": isDefault,
		"connected":  s.Client != nil && s.Client.IsConnected(),
		"logged_in":  s.Client != nil && s.Client.IsLoggedIn(),
	}
	if s.Client != nil && s.Client.Store != nil {
		if s.Client.Store.ID != nil {
			data["own_jid"] = s.Client.Store.ID.String()
			data["own_number"] = s.Client.Store.ID.User
		}
		if s.Client.Store.PushName != "" {
			data["push_name"] = s.Client.Store.PushName
		}
	}
	if s.Client == nil || !s.Client.IsLoggedIn() {
		data["needs_pairing"] = true
		if s.PairMgr != nil {
			for k, v := range s.PairMgr.snapshot() {
				data[k] = v
			}
		}
	}
	return data
}

// normalizeSessionName validates and normalizes a session name (safe for filesystem paths).
func normalizeSessionName(raw string) (string, error) {
	name := strings.ToLower(strings.TrimSpace(raw))
	if name == "" {
		return "", fmt.Errorf("session name cannot be empty")
	}
	if len(name) > 32 {
		return "", fmt.Errorf("session name too long (max 32 chars): %q", raw)
	}
	for i, r := range name {
		isAlphaNum := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')
		isSep := r == '-' || r == '_'
		if i == 0 && !isAlphaNum {
			return "", fmt.Errorf("session name must start with a letter or digit: %q", raw)
		}
		if !isAlphaNum && !isSep {
			return "", fmt.Errorf("invalid character %q in session name %q (allowed: a-z, 0-9, -, _)", r, raw)
		}
	}
	return name, nil
}

// SessionManager manages multiple concurrent WhatsApp accounts inside one shared bridge process.
type SessionManager struct {
	mu             sync.RWMutex
	baseDir        string
	defaultSession string
	sessions       map[string]*WhatsAppSession
	meta           map[string]SessionMeta
	hooks          *HookManager
	logger         waLog.Logger
	dbLog          waLog.Logger
}

// Hooks returns the bridge-wide real-time event hook manager.
func (m *SessionManager) Hooks() *HookManager {
	if m == nil {
		return nil
	}
	return m.hooks
}

func (m *SessionManager) registryPath() string {
	return filepath.Join(m.baseDir, "sessions.json")
}

func (m *SessionManager) sessionDirFor(relDir string) string {
	if relDir == "" || relDir == "." {
		return m.baseDir
	}
	return filepath.Join(m.baseDir, filepath.FromSlash(relDir))
}

func (m *SessionManager) loadRegistryLocked() error {
	data, err := os.ReadFile(m.registryPath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var reg SessionsRegistry
	if err := json.Unmarshal(data, &reg); err != nil {
		return fmt.Errorf("failed to parse %s: %w", m.registryPath(), err)
	}
	if reg.DefaultSession != "" {
		m.defaultSession = reg.DefaultSession
	}
	for k, v := range reg.Sessions {
		if norm, nerr := normalizeSessionName(k); nerr == nil {
			v.Name = norm
			m.meta[norm] = v
		}
	}
	return nil
}

func (m *SessionManager) saveRegistryLocked() error {
	reg := SessionsRegistry{
		DefaultSession: m.defaultSession,
		Sessions:       m.meta,
	}
	payload, err := json.MarshalIndent(reg, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	tmp := m.registryPath() + ".tmp"
	if err := os.WriteFile(tmp, payload, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, m.registryPath()); err != nil {
		// Windows fallback if destination exists and Rename fails across attributes
		_ = os.Remove(m.registryPath())
		if rerr := os.Rename(tmp, m.registryPath()); rerr != nil {
			_ = os.Remove(tmp)
			return rerr
		}
	}
	return nil
}

// openSession initializes SQLite stores, whatsmeow.Client, shared proxy, and event handlers for one session.
func (m *SessionManager) openSession(meta SessionMeta) (*WhatsAppSession, error) {
	dir := m.sessionDirFor(meta.Dir)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("failed to create session directory %s: %w", dir, err)
	}

	dsn := fmt.Sprintf("file:%s?_foreign_keys=on&_journal_mode=WAL&_busy_timeout=5000", filepath.ToSlash(filepath.Join(dir, "whatsapp.db")))
	if err := adoptWhatsmeowStore(dsn); err != nil {
		return nil, fmt.Errorf("failed to update session %s whatsapp.db: %w", meta.Name, err)
	}
	container, err := sqlstore.New(context.Background(), "sqlite3", dsn, m.dbLog)
	if err != nil {
		return nil, fmt.Errorf("failed to open session %s whatsapp.db: %w", meta.Name, err)
	}

	deviceStore, err := container.GetFirstDevice(context.Background())
	if err != nil {
		if err == sql.ErrNoRows {
			deviceStore = container.NewDevice()
		} else {
			_ = container.Close()
			return nil, fmt.Errorf("failed to get device for session %s: %w", meta.Name, err)
		}
	}

	sessLogger := m.logger
	if sessLogger == nil {
		sessLogger = waLog.Noop
	}
	client := whatsmeow.NewClient(deviceStore, sessLogger)
	if client == nil {
		_ = container.Close()
		return nil, fmt.Errorf("failed to create WhatsApp client for session %s", meta.Name)
	}

	// Share proxy configuration across all sessions
	configureClientProxy(client, sessLogger)

	messageStore, err := NewMessageStoreAt(dir)
	if err != nil {
		_ = container.Close()
		return nil, fmt.Errorf("failed to initialize message store for session %s: %w", meta.Name, err)
	}

	sess := &WhatsAppSession{
		Name:      meta.Name,
		Dir:       dir,
		Client:    client,
		Container: container,
		Store:     messageStore,
		PairMgr:   &pairingManager{},
		Hooks:     m.hooks,
		Logger:    sessLogger,
	}
	attachSessionEventHandler(sess)
	sess.Calls = newCallManager(client, dir, messageStore, sessLogger, func(eventType string, data map[string]interface{}) {
		data["session"] = sess.Name
		messageStore.LogEvent(eventType, data)
	})
	return sess, nil
}

// attachSessionEventHandler wires WhatsApp events for a specific session into its isolated store.
func attachSessionEventHandler(sess *WhatsAppSession) {
	client := sess.Client
	messageStore := sess.Store
	logger := sess.Logger

	client.AddEventHandler(func(evt interface{}) {
		switch v := evt.(type) {
		case *events.Message:
			if pm := v.Message.GetProtocolMessage(); pm != nil {
				switch pm.GetType() {
				case waProto.ProtocolMessage_REVOKE:
					revokedID := pm.GetKey().GetID()
					messageStore.LogEvent("revoke", map[string]interface{}{
						"session": sess.Name, "chat_jid": v.Info.Chat.String(), "sender": v.Info.Sender.String(),
						"revoked_id": revokedID,
					})
					if err := messageStore.MarkMessageRevoked(revokedID, v.Info.Chat.String()); err != nil {
						logger.Warnf("[%s] Failed to mark revoked message %s: %v", sess.Name, revokedID, err)
					}
				case waProto.ProtocolMessage_MESSAGE_EDIT:
					targetID := pm.GetKey().GetID()
					if editedText := extractTextContent(pm.GetEditedMessage()); editedText != "" {
						if err := messageStore.UpdateMessageContent(targetID, v.Info.Chat.String(), editedText); err != nil {
							logger.Warnf("[%s] Failed to update edited message %s: %v", sess.Name, targetID, err)
						}
					}
				}
			}
			if v.Message.GetPollUpdateMessage() != nil {
				if vote, verr := client.DecryptPollVote(context.Background(), v); verr == nil && vote != nil {
					hashes := []string{}
					for _, h := range vote.SelectedOptions {
						hashes = append(hashes, fmt.Sprintf("%x", h))
					}
					pollID := v.Message.GetPollUpdateMessage().GetPollCreationMessageKey().GetID()
					appendJSONL(messageStore.Path("poll_votes.jsonl"), map[string]interface{}{
						"poll_id": pollID, "chat_jid": v.Info.Chat.String(),
						"voter": v.Info.Sender.String(), "selected_hashes": hashes,
						"ts": v.Info.Timestamp.Format(time.RFC3339Nano),
					})
					messageStore.LogEvent("poll_vote", map[string]interface{}{
						"session": sess.Name, "poll_id": pollID, "chat_jid": v.Info.Chat.String(), "voter": v.Info.Sender.String(),
					})
				}
			}
			if handleInteractionEvent(client, messageStore, v, logger) {
				return
			}
			handleMessageWithHooks(client, messageStore, sess.Name, sess.Hooks, v, logger)

		case *events.Receipt:
			ids := []string{}
			for _, id := range v.MessageIDs {
				ids = append(ids, string(id))
			}
			messageStore.LogEvent("receipt", map[string]interface{}{
				"session": sess.Name, "chat_jid": v.Chat.String(), "sender": v.Sender.String(),
				"message_ids": ids, "receipt_type": string(v.Type),
			})

		case *events.CallOffer:
			messageStore.LogEvent("call_offer", map[string]interface{}{
				"session": sess.Name, "call_id": v.CallID, "caller": v.CallCreator.String(),
				"from": v.From.String(), "group_jid": v.GroupJID.String(),
			})

		case *events.Presence:
			messageStore.LogEvent("presence", map[string]interface{}{
				"session": sess.Name, "from": v.From.String(), "unavailable": v.Unavailable,
				"last_seen": v.LastSeen.Format(time.RFC3339),
			})

		case *events.ChatPresence:
			messageStore.LogEvent("chat_presence", map[string]interface{}{
				"session": sess.Name, "chat_jid": v.Chat.String(), "sender": v.Sender.String(),
				"state": string(v.State), "media": string(v.Media),
			})

		case *events.HistorySync:
			handleHistorySync(client, messageStore, v, logger)

		case *events.Connected:
			sess.PairMgr.clearOnLogin()
			logger.Infof("[%s] Connected to WhatsApp", sess.Name)

		case *events.LoggedOut:
			logger.Warnf("[%s] Device logged out, pair again to reconnect", sess.Name)
		}
	})
}

// NewSessionManager initializes the shared session manager and opens all persisted sessions.
func NewSessionManager(baseDir string, logger, dbLog waLog.Logger) (*SessionManager, error) {
	if baseDir == "" {
		baseDir = "store"
	}
	if err := os.MkdirAll(baseDir, 0700); err != nil {
		return nil, fmt.Errorf("failed to create base store directory: %w", err)
	}
	hooksPath := resolveHooksConfigPath(baseDir)
	hooksMgr, err := NewHookManager(hooksPath, logger)
	if err != nil {
		if logger != nil {
			logger.Warnf("Could not load hooks config, starting with empty rules: %v", err)
		}
		hooksMgr = newEmptyHookManager(hooksPath, logger)
	}
	mgr := &SessionManager{
		baseDir:        baseDir,
		defaultSession: defaultSessionName,
		sessions:       map[string]*WhatsAppSession{},
		meta:           map[string]SessionMeta{},
		hooks:          hooksMgr,
		logger:         logger,
		dbLog:          dbLog,
	}
	if err := mgr.loadRegistryLocked(); err != nil && logger != nil {
		logger.Warnf("Could not load sessions.json, starting fresh registry: %v", err)
	}
	if _, ok := mgr.meta[defaultSessionName]; !ok {
		mgr.meta[defaultSessionName] = SessionMeta{
			Name:      defaultSessionName,
			Dir:       ".",
			CreatedAt: time.Now().UTC().Format(time.RFC3339),
		}
	}
	if _, ok := mgr.meta[mgr.defaultSession]; !ok {
		mgr.defaultSession = defaultSessionName
	}

	// Open default session first (required), then any additional persisted sessions.
	defaultSess, err := mgr.openSession(mgr.meta[defaultSessionName])
	if err != nil {
		return nil, err
	}
	mgr.sessions[defaultSessionName] = defaultSess

	for name, meta := range mgr.meta {
		if name == defaultSessionName {
			continue
		}
		sess, serr := mgr.openSession(meta)
		if serr != nil {
			if logger != nil {
				logger.Warnf("Skipping session %q due to init error: %v", name, serr)
			}
			continue
		}
		mgr.sessions[name] = sess
	}
	if err := mgr.saveRegistryLocked(); err != nil && logger != nil {
		logger.Warnf("Failed to persist sessions.json: %v", err)
	}
	return mgr, nil
}

// ConnectAll connects every already-paired session concurrently inside the shared bridge process.
func (m *SessionManager) ConnectAll() {
	m.mu.RLock()
	list := make([]*WhatsAppSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.mu.RUnlock()

	var wg sync.WaitGroup
	for _, sess := range list {
		if sess.Client == nil || sess.Client.Store.ID == nil {
			continue
		}
		wg.Add(1)
		go func(s *WhatsAppSession) {
			defer wg.Done()
			if err := s.Client.Connect(); err != nil {
				s.Logger.Errorf("[%s] Failed to connect: %v", s.Name, err)
			} else {
				fmt.Printf("✓ Session %q connected to WhatsApp!\n", s.Name)
			}
		}(sess)
	}
	wg.Wait()
}

// DefaultName returns the active default session name.
func (m *SessionManager) DefaultName() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.defaultSession
}

// Count returns the number of loaded sessions.
func (m *SessionManager) Count() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.sessions)
}

// Resolve returns the target WhatsAppSession by name, phone number, or default when empty.
func (m *SessionManager) Resolve(raw string) (*WhatsAppSession, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		if s, ok := m.sessions[m.defaultSession]; ok {
			return s, nil
		}
		if s, ok := m.sessions[defaultSessionName]; ok {
			return s, nil
		}
		return nil, fmt.Errorf("no active WhatsApp sessions")
	}

	if norm, err := normalizeSessionName(trimmed); err == nil {
		if s, ok := m.sessions[norm]; ok {
			return s, nil
		}
	}

	// Secondary lookup by own phone number or case-insensitive push name
	digits := digitsOnly(trimmed)
	lower := strings.ToLower(trimmed)
	var matches []*WhatsAppSession
	for _, s := range m.sessions {
		if s.Client == nil || s.Client.Store == nil {
			continue
		}
		if digits != "" && s.Client.Store.ID != nil && s.Client.Store.ID.User == digits {
			matches = append(matches, s)
		} else if s.Client.Store.PushName != "" && strings.ToLower(s.Client.Store.PushName) == lower {
			matches = append(matches, s)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}

	names := make([]string, 0, len(m.sessions))
	for k := range m.sessions {
		names = append(names, k)
	}
	sort.Strings(names)
	return nil, fmt.Errorf("session %q not found (available: %s)", raw, strings.Join(names, ", "))
}

// Create creates (or returns an existing) named WhatsApp session inside the shared bridge process.
func (m *SessionManager) Create(rawName string, setDefault bool) (*WhatsAppSession, bool, error) {
	name, err := normalizeSessionName(rawName)
	if err != nil {
		return nil, false, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if existing, ok := m.sessions[name]; ok {
		if setDefault && m.defaultSession != name {
			m.defaultSession = name
			_ = m.saveRegistryLocked()
		}
		return existing, false, nil
	}

	meta := SessionMeta{
		Name:      name,
		Dir:       "sessions/" + name,
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
	}
	sess, err := m.openSession(meta)
	if err != nil {
		return nil, false, err
	}
	m.sessions[name] = sess
	m.meta[name] = meta
	if setDefault {
		m.defaultSession = name
	}
	if err := m.saveRegistryLocked(); err != nil {
		sess.Close()
		delete(m.sessions, name)
		delete(m.meta, name)
		return nil, false, fmt.Errorf("failed to persist sessions.json: %w", err)
	}
	return sess, true, nil
}

// SetDefault switches the default session used when callers omit the session parameter.
func (m *SessionManager) SetDefault(rawName string) (string, error) {
	sess, err := m.Resolve(rawName)
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.defaultSession = sess.Name
	if err := m.saveRegistryLocked(); err != nil {
		return "", err
	}
	return sess.Name, nil
}

// Remove disconnects and unregisters a named session (refuses removing "default").
func (m *SessionManager) Remove(rawName string, deleteData bool) error {
	name, err := normalizeSessionName(rawName)
	if err != nil {
		return err
	}
	if name == defaultSessionName {
		return fmt.Errorf("cannot remove the primary %q session", defaultSessionName)
	}

	m.mu.Lock()
	sess, ok := m.sessions[name]
	if !ok {
		m.mu.Unlock()
		return fmt.Errorf("session %q not found", name)
	}
	meta := m.meta[name]
	delete(m.sessions, name)
	delete(m.meta, name)
	if m.defaultSession == name {
		m.defaultSession = defaultSessionName
	}
	saveErr := m.saveRegistryLocked()
	m.mu.Unlock()

	sess.Close()

	if deleteData && strings.HasPrefix(meta.Dir, "sessions/") {
		targetDir := m.sessionDirFor(meta.Dir)
		_ = os.RemoveAll(targetDir)
	}
	return saveErr
}

// List returns status information for all active sessions in the shared bridge.
func (m *SessionManager) List() map[string]interface{} {
	m.mu.RLock()
	defer m.mu.RUnlock()

	names := make([]string, 0, len(m.sessions))
	for name := range m.sessions {
		names = append(names, name)
	}
	sort.Slice(names, func(i, j int) bool {
		if names[i] == m.defaultSession {
			return true
		}
		if names[j] == m.defaultSession {
			return false
		}
		return names[i] < names[j]
	})

	items := make([]map[string]interface{}, 0, len(names))
	for _, name := range names {
		sess := m.sessions[name]
		items = append(items, sess.Status(name == m.defaultSession))
	}
	return map[string]interface{}{
		"default_session": m.defaultSession,
		"count":           len(items),
		"bridge_port":     activeBridgePort,
		"bridge_version":  bridgeVersion,
		"sessions":        items,
	}
}

// ShutdownAll cleanly disconnects and closes every active WhatsApp session and the event hook dispatcher.
func (m *SessionManager) ShutdownAll() {
	m.mu.Lock()
	list := make([]*WhatsAppSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	hooks := m.hooks
	m.mu.Unlock()

	if hooks != nil {
		hooks.Shutdown()
	}
	for _, s := range list {
		s.Close()
	}
}
