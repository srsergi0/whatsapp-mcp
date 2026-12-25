package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/polymorfa/hypermeow"
	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/types/events"
	waLog "github.com/polymorfa/hypermeow/util/log"
)

const (
	hookTypeCommand = "command"
	hookTypeWebhook = "webhook"

	defaultHookDebounceMs      = 5000
	maxHookDebounceMs          = 300000
	defaultCommandTimeoutMs    = 15000
	defaultWebhookTimeoutMs    = 10000
	minHookTimeoutMs           = 100
	maxHookTimeoutMs           = 120000
	defaultWebhookMaxRetries   = 3
	maxWebhookRetries          = 5
	defaultWebhookBackoff      = 500 * time.Millisecond
	maxHookDeliveryHistory     = 50
	maxHookBatchMessages       = 200
	hookWorkerCount            = 4
	hookDispatchQueueSize      = 256
	hookMaxCapturedOutputBytes = 4096
	hookRedactedPlaceholder    = "[REDACTED]"
	envAllowCommandHooks       = "WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS"
	envHooksConfigPath         = "WHATSAPP_HOOKS_FILE"
)

var errCommandHooksDisabled = errors.New("local command hooks are disabled by default for security; start whatsapp-bridge with WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS=1 to enable command hooks")

// HookRule defines a persisted real-time incoming-message event hook rule.
type HookRule struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Type      string `json:"type"` // "command" | "webhook"
	Enabled   bool   `json:"enabled"`
	CreatedAt string `json:"created_at,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`

	// Command target (type == "command")
	Command string   `json:"command,omitempty"`
	Args    []string `json:"args,omitempty"`
	WorkDir string   `json:"workdir,omitempty"`

	// Webhook target (type == "webhook")
	URL        string            `json:"url,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	Secret     string            `json:"secret,omitempty"`
	MaxRetries int               `json:"max_retries"`

	// Delivery tuning
	TimeoutMs  int `json:"timeout_ms"`
	DebounceMs int `json:"debounce_ms"`

	// Anti-spam / anti-noise filters
	Sessions              []string `json:"sessions,omitempty"`
	IgnoreFromMe          bool     `json:"ignore_from_me"`
	IgnoreGroups          bool     `json:"ignore_groups"`
	ChatTypes             []string `json:"chat_types,omitempty"` // optional: "private", "group"
	IgnoreStatusBroadcast bool     `json:"ignore_status_broadcast"`
	IgnoreNewsletters     bool     `json:"ignore_newsletters"`
	AllowGroups           []string `json:"allow_groups,omitempty"` // VIP group allowlist (passes even when ignore_groups=true)
	AllowChats            []string `json:"allow_chats,omitempty"`
	DenyChats             []string `json:"deny_chats,omitempty"`
	OnlyMentions          bool     `json:"only_mentions"` // for groups: only fire when owner is @-mentioned
	Keywords              []string `json:"keywords,omitempty"`
}

// HookRuleView is the API-safe representation of HookRule with secrets redacted.
type HookRuleView struct {
	ID                    string            `json:"id"`
	Name                  string            `json:"name"`
	Type                  string            `json:"type"`
	Enabled               bool              `json:"enabled"`
	CreatedAt             string            `json:"created_at,omitempty"`
	UpdatedAt             string            `json:"updated_at,omitempty"`
	Command               string            `json:"command,omitempty"`
	Args                  []string          `json:"args,omitempty"`
	WorkDir               string            `json:"workdir,omitempty"`
	URL                   string            `json:"url,omitempty"`
	Headers               map[string]string `json:"headers,omitempty"`
	HasSecret             bool              `json:"has_secret"`
	MaxRetries            int               `json:"max_retries,omitempty"`
	TimeoutMs             int               `json:"timeout_ms"`
	DebounceMs            int               `json:"debounce_ms"`
	Sessions              []string          `json:"sessions,omitempty"`
	IgnoreFromMe          bool              `json:"ignore_from_me"`
	IgnoreGroups          bool              `json:"ignore_groups"`
	ChatTypes             []string          `json:"chat_types,omitempty"`
	IgnoreStatusBroadcast bool              `json:"ignore_status_broadcast"`
	IgnoreNewsletters     bool              `json:"ignore_newsletters"`
	AllowGroups           []string          `json:"allow_groups,omitempty"`
	AllowChats            []string          `json:"allow_chats,omitempty"`
	DenyChats             []string          `json:"deny_chats,omitempty"`
	OnlyMentions          bool              `json:"only_mentions"`
	Keywords              []string          `json:"keywords,omitempty"`
}

// HookRuleInput represents create/update request parameters with pointer fields to distinguish omitted values.
type HookRuleInput struct {
	ID                    string            `json:"id,omitempty"`
	Name                  *string           `json:"name,omitempty"`
	Type                  *string           `json:"type,omitempty"`
	Enabled               *bool             `json:"enabled,omitempty"`
	Command               *string           `json:"command,omitempty"`
	Args                  *[]string         `json:"args,omitempty"`
	WorkDir               *string           `json:"workdir,omitempty"`
	URL                   *string           `json:"url,omitempty"`
	Headers               map[string]string `json:"headers,omitempty"`
	ClearHeaders          bool              `json:"clear_headers,omitempty"`
	Secret                *string           `json:"secret,omitempty"`
	MaxRetries            *int              `json:"max_retries,omitempty"`
	TimeoutMs             *int              `json:"timeout_ms,omitempty"`
	DebounceMs            *int              `json:"debounce_ms,omitempty"`
	Sessions              *[]string         `json:"sessions,omitempty"`
	IgnoreFromMe          *bool             `json:"ignore_from_me,omitempty"`
	IgnoreGroups          *bool             `json:"ignore_groups,omitempty"`
	ChatTypes             *[]string         `json:"chat_types,omitempty"`
	IgnoreStatusBroadcast *bool             `json:"ignore_status_broadcast,omitempty"`
	IgnoreNewsletters     *bool             `json:"ignore_newsletters,omitempty"`
	AllowGroups           *[]string         `json:"allow_groups,omitempty"`
	AddAllowGroups        []string          `json:"add_allow_groups,omitempty"`
	RemoveAllowGroups     []string          `json:"remove_allow_groups,omitempty"`
	AllowChats            *[]string         `json:"allow_chats,omitempty"`
	AddAllowChats         []string          `json:"add_allow_chats,omitempty"`
	RemoveAllowChats      []string          `json:"remove_allow_chats,omitempty"`
	DenyChats             *[]string         `json:"deny_chats,omitempty"`
	AddDenyChats          []string          `json:"add_deny_chats,omitempty"`
	RemoveDenyChats       []string          `json:"remove_deny_chats,omitempty"`
	OnlyMentions          *bool             `json:"only_mentions,omitempty"`
	Keywords              *[]string         `json:"keywords,omitempty"`
}

// HooksConfigFile is the JSON structure persisted to store/hooks.json.
type HooksConfigFile struct {
	Version int         `json:"version"`
	Rules   []*HookRule `json:"rules"`
}

// IncomingHookEvent represents a single live WhatsApp message eligible for hook evaluation.
type IncomingHookEvent struct {
	Session       string
	ChatJID       string
	ChatName      string
	IsGroup       bool
	MessageID     string
	Sender        string
	SenderName    string
	Timestamp     time.Time
	Content       string
	MediaType     string
	Filename      string
	IsFromMe      bool
	MentionsMe    bool
	MentionedJIDs []string
}

// HookMessage is one message item inside a dispatched HookEventPayload.
type HookMessage struct {
	MessageID  string `json:"message_id"`
	Sender     string `json:"sender"`
	SenderName string `json:"sender_name"`
	Timestamp  string `json:"timestamp"`
	Content    string `json:"content"`
	MediaType  string `json:"media_type"`
	Filename   string `json:"filename"`
	IsFromMe   bool   `json:"is_from_me"`
	MentionsMe bool   `json:"mentions_me,omitempty"`
}

// HookEventPayload is the structured JSON payload sent on stdin (command) or HTTP POST body (webhook).
type HookEventPayload struct {
	Event        string        `json:"event"`
	DeliveryID   string        `json:"delivery_id"`
	Session      string        `json:"session"`
	ChatJID      string        `json:"chat_jid"`
	ChatName     string        `json:"chat_name"`
	IsGroup      bool          `json:"is_group"`
	RuleID       string        `json:"rule_id"`
	RuleName     string        `json:"rule_name"`
	DispatchedAt string        `json:"dispatched_at"`
	Messages     []HookMessage `json:"messages"`
}

// HookDelivery records one delivery attempt/result in the in-memory ring buffer.
type HookDelivery struct {
	ID           string `json:"id"`
	Timestamp    string `json:"timestamp"`
	RuleID       string `json:"rule_id"`
	RuleName     string `json:"rule_name"`
	TargetType   string `json:"target_type"`
	Session      string `json:"session"`
	ChatJID      string `json:"chat_jid"`
	MessageCount int    `json:"message_count"`
	Success      bool   `json:"success"`
	StatusCode   int    `json:"status_code,omitempty"`
	ExitCode     *int   `json:"exit_code,omitempty"`
	Attempts     int    `json:"attempts"`
	DurationMs   int64  `json:"duration_ms"`
	Error        string `json:"error,omitempty"`
	Test         bool   `json:"test,omitempty"`
}

// HookTestRequest configures an optional synthetic test payload for testing a hook rule.
type HookTestRequest struct {
	Session    string `json:"session,omitempty"`
	ChatJID    string `json:"chat_jid,omitempty"`
	ChatName   string `json:"chat_name,omitempty"`
	Sender     string `json:"sender,omitempty"`
	SenderName string `json:"sender_name,omitempty"`
	Content    string `json:"content,omitempty"`
	IsGroup    bool   `json:"is_group,omitempty"`
}

type debounceKey struct {
	session string
	chatJID string
	ruleID  string
}

type pendingBatch struct {
	key      debounceKey
	chatName string
	isGroup  bool
	firstAt  time.Time
	messages []HookMessage
	timer    *time.Timer
}

type dispatchJob struct {
	rule     HookRule
	payload  HookEventPayload
	isTest   bool
	resultCh chan HookDelivery // optional; non-nil for synchronous Test()
}

// HookManager manages real-time incoming-message event hooks, persistence, debouncing, and async delivery.
type HookManager struct {
	mu           sync.RWMutex
	configPath   string
	rules        map[string]*HookRule
	ruleOrder    []string
	logger       waLog.Logger
	httpClient   *http.Client
	retryBackoff time.Duration
	allowCmdFlag *bool // nil => evaluate WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS dynamically

	debounceMu sync.Mutex
	pending    map[debounceKey]*pendingBatch

	deliveryMu    sync.RWMutex
	deliveries    []HookDelivery
	deliveryHead  int
	deliveryCount int

	ctx       context.Context
	cancel    context.CancelFunc
	jobs      chan dispatchJob
	wg        sync.WaitGroup
	closeOnce sync.Once
	closed    bool
}

func isEnvTruthy(key string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

func resolveHooksConfigPath(baseDir string) string {
	if override := strings.TrimSpace(os.Getenv(envHooksConfigPath)); override != "" {
		return override
	}
	if baseDir == "" {
		baseDir = "store"
	}
	return filepath.Join(baseDir, "hooks.json")
}

// newEmptyHookManager initializes a HookManager with no loaded rules (used as a safe fallback if config is corrupt).
func newEmptyHookManager(configPath string, logger waLog.Logger) *HookManager {
	if strings.TrimSpace(configPath) == "" {
		configPath = resolveHooksConfigPath("store")
	}
	if logger == nil {
		logger = waLog.Noop
	}
	ctx, cancel := context.WithCancel(context.Background())
	m := &HookManager{
		configPath:   configPath,
		rules:        make(map[string]*HookRule),
		logger:       logger,
		httpClient:   &http.Client{},
		retryBackoff: defaultWebhookBackoff,
		pending:      make(map[debounceKey]*pendingBatch),
		deliveries:   make([]HookDelivery, maxHookDeliveryHistory),
		ctx:          ctx,
		cancel:       cancel,
		jobs:         make(chan dispatchJob, hookDispatchQueueSize),
	}
	for i := 0; i < hookWorkerCount; i++ {
		m.wg.Add(1)
		go m.worker()
	}
	return m
}

// NewHookManager loads persisted hooks from configPath (if present) and starts background delivery workers.
func NewHookManager(configPath string, logger waLog.Logger) (*HookManager, error) {
	if strings.TrimSpace(configPath) == "" {
		configPath = resolveHooksConfigPath("store")
	}
	if logger == nil {
		logger = waLog.Noop
	}
	ctx, cancel := context.WithCancel(context.Background())
	m := &HookManager{
		configPath:   configPath,
		rules:        make(map[string]*HookRule),
		logger:       logger,
		httpClient:   &http.Client{},
		retryBackoff: defaultWebhookBackoff,
		pending:      make(map[debounceKey]*pendingBatch),
		deliveries:   make([]HookDelivery, maxHookDeliveryHistory),
		ctx:          ctx,
		cancel:       cancel,
		jobs:         make(chan dispatchJob, hookDispatchQueueSize),
	}
	if err := m.loadLocked(); err != nil {
		cancel()
		return nil, err
	}
	for i := 0; i < hookWorkerCount; i++ {
		m.wg.Add(1)
		go m.worker()
	}
	return m, nil
}

// CommandHooksAllowed reports whether local command hook creation and execution are currently permitted.
func (m *HookManager) CommandHooksAllowed() bool {
	m.mu.RLock()
	override := m.allowCmdFlag
	m.mu.RUnlock()
	if override != nil {
		return *override
	}
	return isEnvTruthy(envAllowCommandHooks)
}

func generateHookID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

func cloneHookRule(r *HookRule) HookRule {
	cp := *r
	if r.Args != nil {
		cp.Args = append([]string(nil), r.Args...)
	}
	if r.Headers != nil {
		cp.Headers = make(map[string]string, len(r.Headers))
		for k, v := range r.Headers {
			cp.Headers[k] = v
		}
	}
	if r.Sessions != nil {
		cp.Sessions = append([]string(nil), r.Sessions...)
	}
	if r.ChatTypes != nil {
		cp.ChatTypes = append([]string(nil), r.ChatTypes...)
	}
	if r.AllowGroups != nil {
		cp.AllowGroups = append([]string(nil), r.AllowGroups...)
	}
	if r.AllowChats != nil {
		cp.AllowChats = append([]string(nil), r.AllowChats...)
	}
	if r.DenyChats != nil {
		cp.DenyChats = append([]string(nil), r.DenyChats...)
	}
	if r.Keywords != nil {
		cp.Keywords = append([]string(nil), r.Keywords...)
	}
	return cp
}

func isSensitiveHeaderKey(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	sensitiveTokens := []string{
		"authorization", "token", "secret", "api-key", "apikey",
		"key", "cookie", "password", "passwd", "signature", "credential", "auth",
	}
	for _, tok := range sensitiveTokens {
		if strings.Contains(lower, tok) {
			return true
		}
	}
	return false
}

// Redacted converts a HookRule into an API-safe HookRuleView with secrets and sensitive headers masked.
func (r *HookRule) Redacted() HookRuleView {
	view := HookRuleView{
		ID:                    r.ID,
		Name:                  r.Name,
		Type:                  r.Type,
		Enabled:               r.Enabled,
		CreatedAt:             r.CreatedAt,
		UpdatedAt:             r.UpdatedAt,
		Command:               r.Command,
		Args:                  append([]string(nil), r.Args...),
		WorkDir:               r.WorkDir,
		URL:                   r.URL,
		HasSecret:             r.Secret != "",
		TimeoutMs:             r.TimeoutMs,
		DebounceMs:            r.DebounceMs,
		Sessions:              append([]string(nil), r.Sessions...),
		IgnoreFromMe:          r.IgnoreFromMe,
		IgnoreGroups:          r.IgnoreGroups,
		ChatTypes:             append([]string(nil), r.ChatTypes...),
		IgnoreStatusBroadcast: r.IgnoreStatusBroadcast,
		IgnoreNewsletters:     r.IgnoreNewsletters,
		AllowGroups:           append([]string(nil), r.AllowGroups...),
		AllowChats:            append([]string(nil), r.AllowChats...),
		DenyChats:             append([]string(nil), r.DenyChats...),
		OnlyMentions:          r.OnlyMentions,
		Keywords:              append([]string(nil), r.Keywords...),
	}
	if r.Type == hookTypeWebhook {
		view.MaxRetries = r.MaxRetries
	}
	if len(r.Headers) > 0 {
		view.Headers = make(map[string]string, len(r.Headers))
		for k, v := range r.Headers {
			if isSensitiveHeaderKey(k) {
				view.Headers[k] = hookRedactedPlaceholder
			} else {
				view.Headers[k] = v
			}
		}
	}
	return view
}

func cleanStringSlice(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, s := range in {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			continue
		}
		key := strings.ToLower(trimmed)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func validateAndNormalizeRule(r *HookRule) error {
	r.ID = strings.TrimSpace(r.ID)
	if r.ID == "" {
		r.ID = generateHookID("hook")
	}
	if strings.ContainsAny(r.ID, "/\\ \t\r\n") {
		return fmt.Errorf("invalid hook id %q", r.ID)
	}
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" {
		r.Name = r.ID
	}
	r.Type = strings.ToLower(strings.TrimSpace(r.Type))
	switch r.Type {
	case hookTypeCommand:
		r.Command = strings.TrimSpace(r.Command)
		if r.Command == "" {
			return fmt.Errorf("command is required for type %q", hookTypeCommand)
		}
		if strings.ContainsRune(r.Command, 0) {
			return fmt.Errorf("command contains invalid NUL byte")
		}
		for _, a := range r.Args {
			if strings.ContainsRune(a, 0) {
				return fmt.Errorf("command arg contains invalid NUL byte")
			}
		}
		r.URL = ""
		r.Headers = nil
		r.Secret = ""
		r.MaxRetries = 0
		if r.TimeoutMs <= 0 {
			r.TimeoutMs = defaultCommandTimeoutMs
		}
	case hookTypeWebhook:
		r.URL = strings.TrimSpace(r.URL)
		if r.URL == "" {
			return fmt.Errorf("url is required for type %q", hookTypeWebhook)
		}
		parsed, err := neturl.Parse(r.URL)
		if err != nil {
			return fmt.Errorf("invalid webhook url: %w", err)
		}
		scheme := strings.ToLower(parsed.Scheme)
		if (scheme != "http" && scheme != "https") || parsed.Host == "" {
			return fmt.Errorf("webhook url must use http or https with a valid host")
		}
		r.Command = ""
		r.Args = nil
		r.WorkDir = ""
		if r.TimeoutMs <= 0 {
			r.TimeoutMs = defaultWebhookTimeoutMs
		}
		if r.MaxRetries < 0 {
			r.MaxRetries = 0
		} else if r.MaxRetries > maxWebhookRetries {
			r.MaxRetries = maxWebhookRetries
		}
		if len(r.Headers) > 0 {
			cleaned := make(map[string]string, len(r.Headers))
			for k, v := range r.Headers {
				ck := strings.TrimSpace(k)
				if ck == "" || strings.EqualFold(ck, "host") {
					continue
				}
				cleaned[ck] = v
			}
			if len(cleaned) == 0 {
				r.Headers = nil
			} else {
				r.Headers = cleaned
			}
		}
	default:
		return fmt.Errorf("invalid hook type %q (expected %q or %q)", r.Type, hookTypeCommand, hookTypeWebhook)
	}

	if r.TimeoutMs < minHookTimeoutMs {
		r.TimeoutMs = minHookTimeoutMs
	} else if r.TimeoutMs > maxHookTimeoutMs {
		r.TimeoutMs = maxHookTimeoutMs
	}

	if r.DebounceMs < 0 {
		r.DebounceMs = 0
	} else if r.DebounceMs > maxHookDebounceMs {
		r.DebounceMs = maxHookDebounceMs
	}

	r.Sessions = cleanStringSlice(r.Sessions)
	r.AllowGroups = cleanStringSlice(r.AllowGroups)
	r.AllowChats = cleanStringSlice(r.AllowChats)
	r.DenyChats = cleanStringSlice(r.DenyChats)
	r.Keywords = cleanStringSlice(r.Keywords)

	if len(r.ChatTypes) > 0 {
		normalized := make([]string, 0, len(r.ChatTypes))
		seen := make(map[string]struct{}, 2)
		for _, ct := range r.ChatTypes {
			c := strings.ToLower(strings.TrimSpace(ct))
			if c == "" {
				continue
			}
			if c != "private" && c != "group" {
				return fmt.Errorf("invalid chat_types value %q (expected \"private\" or \"group\")", ct)
			}
			if _, ok := seen[c]; !ok {
				seen[c] = struct{}{}
				normalized = append(normalized, c)
			}
		}
		r.ChatTypes = normalized
	}
	return nil
}

func (m *HookManager) loadLocked() error {
	data, err := os.ReadFile(m.configPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("failed to read hooks config %s: %w", m.configPath, err)
	}
	var cfg HooksConfigFile
	if err := json.Unmarshal(data, &cfg); err != nil {
		return fmt.Errorf("failed to parse hooks config %s: %w", m.configPath, err)
	}
	for _, r := range cfg.Rules {
		if r == nil {
			continue
		}
		if err := validateAndNormalizeRule(r); err != nil {
			m.logger.Warnf("Skipping invalid hook rule %q: %v", r.ID, err)
			continue
		}
		m.rules[r.ID] = r
		m.ruleOrder = append(m.ruleOrder, r.ID)
	}
	return nil
}

func (m *HookManager) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(m.configPath), 0700); err != nil {
		return fmt.Errorf("failed to create hooks config directory: %w", err)
	}
	rules := make([]*HookRule, 0, len(m.ruleOrder))
	for _, id := range m.ruleOrder {
		if r, ok := m.rules[id]; ok {
			cp := cloneHookRule(r)
			rules = append(rules, &cp)
		}
	}
	cfg := HooksConfigFile{
		Version: 1,
		Rules:   rules,
	}
	payload, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')

	tmp := m.configPath + ".tmp"
	if err := os.WriteFile(tmp, payload, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, m.configPath); err != nil {
		// Windows fallback if destination exists and Rename fails across attributes
		_ = os.Remove(m.configPath)
		if rerr := os.Rename(tmp, m.configPath); rerr != nil {
			_ = os.Remove(tmp)
			return rerr
		}
	}
	return nil
}

// List returns redacted views of all configured hook rules.
func (m *HookManager) List() []HookRuleView {
	m.mu.RLock()
	defer m.mu.RUnlock()

	out := make([]HookRuleView, 0, len(m.ruleOrder))
	for _, id := range m.ruleOrder {
		if r, ok := m.rules[id]; ok {
			out = append(out, r.Redacted())
		}
	}
	return out
}

// Get returns the redacted view of a single hook rule by ID.
func (m *HookManager) Get(id string) (HookRuleView, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	r, ok := m.rules[strings.TrimSpace(id)]
	if !ok {
		return HookRuleView{}, fmt.Errorf("hook rule %q not found", id)
	}
	return r.Redacted(), nil
}

// Create validates, persists, and registers a new hook rule.
func (m *HookManager) Create(in HookRuleInput) (HookRuleView, error) {
	if in.Type == nil || strings.TrimSpace(*in.Type) == "" {
		return HookRuleView{}, fmt.Errorf("type is required (\"command\" or \"webhook\")")
	}
	ruleType := strings.ToLower(strings.TrimSpace(*in.Type))
	if ruleType == hookTypeCommand && !m.CommandHooksAllowed() {
		return HookRuleView{}, errCommandHooksDisabled
	}

	now := time.Now().UTC().Format(time.RFC3339)
	rule := &HookRule{
		ID:                    strings.TrimSpace(in.ID),
		Type:                  ruleType,
		Enabled:               true,
		CreatedAt:             now,
		UpdatedAt:             now,
		DebounceMs:            defaultHookDebounceMs,
		IgnoreFromMe:          true,
		IgnoreGroups:          true, // safe anti-noise default; override via ignore_groups=false or allow_groups
		IgnoreStatusBroadcast: true,
		IgnoreNewsletters:     true,
		MaxRetries:            defaultWebhookMaxRetries,
	}
	if in.Name != nil {
		rule.Name = *in.Name
	}
	if in.Enabled != nil {
		rule.Enabled = *in.Enabled
	}
	if in.Command != nil {
		rule.Command = *in.Command
	}
	if in.Args != nil {
		rule.Args = append([]string(nil), (*in.Args)...)
	}
	if in.WorkDir != nil {
		rule.WorkDir = *in.WorkDir
	}
	if in.URL != nil {
		rule.URL = *in.URL
	}
	if len(in.Headers) > 0 {
		rule.Headers = make(map[string]string, len(in.Headers))
		for k, v := range in.Headers {
			rule.Headers[k] = v
		}
	}
	if in.Secret != nil {
		rule.Secret = *in.Secret
	}
	if in.MaxRetries != nil {
		rule.MaxRetries = *in.MaxRetries
	}
	if in.TimeoutMs != nil {
		rule.TimeoutMs = *in.TimeoutMs
	}
	if in.DebounceMs != nil {
		rule.DebounceMs = *in.DebounceMs
	}
	if in.Sessions != nil {
		rule.Sessions = append([]string(nil), (*in.Sessions)...)
	}
	if in.IgnoreFromMe != nil {
		rule.IgnoreFromMe = *in.IgnoreFromMe
	}
	if in.ChatTypes != nil {
		rule.ChatTypes = append([]string(nil), (*in.ChatTypes)...)
	}
	if in.IgnoreStatusBroadcast != nil {
		rule.IgnoreStatusBroadcast = *in.IgnoreStatusBroadcast
	}
	if in.IgnoreNewsletters != nil {
		rule.IgnoreNewsletters = *in.IgnoreNewsletters
	}
	if in.AllowGroups != nil {
		rule.AllowGroups = append([]string(nil), (*in.AllowGroups)...)
	}
	if len(in.AddAllowGroups) > 0 {
		rule.AllowGroups = applyChatListEdits(rule.AllowGroups, in.AddAllowGroups, nil)
	}
	if in.AllowChats != nil {
		rule.AllowChats = append([]string(nil), (*in.AllowChats)...)
	}
	if len(in.AddAllowChats) > 0 {
		rule.AllowChats = applyChatListEdits(rule.AllowChats, in.AddAllowChats, nil)
	}
	if in.DenyChats != nil {
		rule.DenyChats = append([]string(nil), (*in.DenyChats)...)
	}
	if len(in.AddDenyChats) > 0 {
		rule.DenyChats = applyChatListEdits(rule.DenyChats, in.AddDenyChats, nil)
	}
	if in.OnlyMentions != nil {
		rule.OnlyMentions = *in.OnlyMentions
	}
	if in.IgnoreGroups != nil {
		rule.IgnoreGroups = *in.IgnoreGroups
	} else if len(rule.AllowGroups) == 0 {
		// If caller explicitly targets groups via chat_types=["group"] or only_mentions=true without allow_groups,
		// enable group matching automatically instead of silently dropping all groups.
		if rule.OnlyMentions {
			rule.IgnoreGroups = false
		} else {
			for _, ct := range rule.ChatTypes {
				if strings.EqualFold(strings.TrimSpace(ct), "group") {
					rule.IgnoreGroups = false
					break
				}
			}
		}
	}
	if in.Keywords != nil {
		rule.Keywords = append([]string(nil), (*in.Keywords)...)
	}

	if err := validateAndNormalizeRule(rule); err != nil {
		return HookRuleView{}, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.rules[rule.ID]; exists {
		return HookRuleView{}, fmt.Errorf("hook rule %q already exists", rule.ID)
	}
	m.rules[rule.ID] = rule
	m.ruleOrder = append(m.ruleOrder, rule.ID)
	if err := m.saveLocked(); err != nil {
		delete(m.rules, rule.ID)
		m.ruleOrder = m.ruleOrder[:len(m.ruleOrder)-1]
		return HookRuleView{}, err
	}
	return rule.Redacted(), nil
}

// Update modifies an existing hook rule by ID, preserving omitted fields and masked secrets/headers.
func (m *HookManager) Update(id string, in HookRuleInput) (HookRuleView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return HookRuleView{}, fmt.Errorf("hook id is required")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	existing, ok := m.rules[id]
	if !ok {
		return HookRuleView{}, fmt.Errorf("hook rule %q not found", id)
	}
	updated := cloneHookRule(existing)

	if in.Type != nil {
		updated.Type = strings.ToLower(strings.TrimSpace(*in.Type))
	}
	if updated.Type == hookTypeCommand && !m.CommandHooksAllowed() {
		return HookRuleView{}, errCommandHooksDisabled
	}

	if in.Name != nil {
		updated.Name = *in.Name
	}
	if in.Enabled != nil {
		updated.Enabled = *in.Enabled
	}
	if in.Command != nil {
		updated.Command = *in.Command
	}
	if in.Args != nil {
		updated.Args = append([]string(nil), (*in.Args)...)
	}
	if in.WorkDir != nil {
		updated.WorkDir = *in.WorkDir
	}
	if in.URL != nil {
		updated.URL = *in.URL
	}
	if in.ClearHeaders {
		updated.Headers = nil
	} else if in.Headers != nil {
		merged := make(map[string]string, len(in.Headers))
		for k, v := range in.Headers {
			if v == hookRedactedPlaceholder {
				if prev, had := existing.Headers[k]; had {
					merged[k] = prev
					continue
				}
			}
			merged[k] = v
		}
		updated.Headers = merged
	}
	if in.Secret != nil {
		if *in.Secret != hookRedactedPlaceholder {
			updated.Secret = *in.Secret
		}
	}
	if in.MaxRetries != nil {
		updated.MaxRetries = *in.MaxRetries
	}
	if in.TimeoutMs != nil {
		updated.TimeoutMs = *in.TimeoutMs
	}
	if in.DebounceMs != nil {
		updated.DebounceMs = *in.DebounceMs
	}
	if in.Sessions != nil {
		updated.Sessions = append([]string(nil), (*in.Sessions)...)
	}
	if in.IgnoreFromMe != nil {
		updated.IgnoreFromMe = *in.IgnoreFromMe
	}
	if in.IgnoreGroups != nil {
		updated.IgnoreGroups = *in.IgnoreGroups
	}
	if in.ChatTypes != nil {
		updated.ChatTypes = append([]string(nil), (*in.ChatTypes)...)
	}
	if in.IgnoreStatusBroadcast != nil {
		updated.IgnoreStatusBroadcast = *in.IgnoreStatusBroadcast
	}
	if in.IgnoreNewsletters != nil {
		updated.IgnoreNewsletters = *in.IgnoreNewsletters
	}
	if in.AllowGroups != nil {
		updated.AllowGroups = append([]string(nil), (*in.AllowGroups)...)
	}
	if len(in.AddAllowGroups) > 0 || len(in.RemoveAllowGroups) > 0 {
		updated.AllowGroups = applyChatListEdits(updated.AllowGroups, in.AddAllowGroups, in.RemoveAllowGroups)
	}
	if in.AllowChats != nil {
		updated.AllowChats = append([]string(nil), (*in.AllowChats)...)
	}
	if len(in.AddAllowChats) > 0 || len(in.RemoveAllowChats) > 0 {
		updated.AllowChats = applyChatListEdits(updated.AllowChats, in.AddAllowChats, in.RemoveAllowChats)
	}
	if in.DenyChats != nil {
		updated.DenyChats = append([]string(nil), (*in.DenyChats)...)
	}
	if len(in.AddDenyChats) > 0 || len(in.RemoveDenyChats) > 0 {
		updated.DenyChats = applyChatListEdits(updated.DenyChats, in.AddDenyChats, in.RemoveDenyChats)
	}
	if in.OnlyMentions != nil {
		updated.OnlyMentions = *in.OnlyMentions
	}
	if in.Keywords != nil {
		updated.Keywords = append([]string(nil), (*in.Keywords)...)
	}
	updated.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	if err := validateAndNormalizeRule(&updated); err != nil {
		return HookRuleView{}, err
	}

	m.rules[id] = &updated
	if err := m.saveLocked(); err != nil {
		m.rules[id] = existing
		return HookRuleView{}, err
	}
	if !updated.Enabled {
		m.cancelPendingForRule(id)
	}
	return updated.Redacted(), nil
}

// SetEnabled enables or disables a hook rule.
func (m *HookManager) SetEnabled(id string, enabled bool) (HookRuleView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return HookRuleView{}, fmt.Errorf("hook id is required")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	r, ok := m.rules[id]
	if !ok {
		return HookRuleView{}, fmt.Errorf("hook rule %q not found", id)
	}
	if enabled && r.Type == hookTypeCommand && !m.CommandHooksAllowed() {
		return HookRuleView{}, errCommandHooksDisabled
	}
	prev := r.Enabled
	prevUpdated := r.UpdatedAt
	r.Enabled = enabled
	r.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	if err := m.saveLocked(); err != nil {
		r.Enabled = prev
		r.UpdatedAt = prevUpdated
		return HookRuleView{}, err
	}
	if !enabled {
		m.cancelPendingForRule(id)
	}
	return r.Redacted(), nil
}

// Delete removes a hook rule by ID and cancels any pending debounced batches for it.
func (m *HookManager) Delete(id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return fmt.Errorf("hook id is required")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	existing, ok := m.rules[id]
	if !ok {
		return fmt.Errorf("hook rule %q not found", id)
	}
	delete(m.rules, id)
	oldOrder := append([]string(nil), m.ruleOrder...)
	newOrder := make([]string, 0, len(m.ruleOrder)-1)
	for _, oid := range m.ruleOrder {
		if oid != id {
			newOrder = append(newOrder, oid)
		}
	}
	m.ruleOrder = newOrder
	if err := m.saveLocked(); err != nil {
		m.rules[id] = existing
		m.ruleOrder = oldOrder
		return err
	}
	m.cancelPendingForRule(id)
	return nil
}

func (m *HookManager) cancelPendingForRule(ruleID string) {
	m.debounceMu.Lock()
	defer m.debounceMu.Unlock()
	for k, batch := range m.pending {
		if k.ruleID == ruleID {
			if batch.timer != nil {
				batch.timer.Stop()
			}
			delete(m.pending, k)
		}
	}
}

func applyChatListEdits(base, add, remove []string) []string {
	out := cleanStringSlice(append(append([]string(nil), base...), add...))
	if len(remove) == 0 || len(out) == 0 {
		return out
	}
	filtered := make([]string, 0, len(out))
	for _, item := range out {
		removed := false
		for _, rem := range remove {
			if matchesChatPattern(rem, item, item) || matchesChatPattern(item, rem, rem) {
				removed = true
				break
			}
		}
		if !removed {
			filtered = append(filtered, item)
		}
	}
	if len(filtered) == 0 {
		return nil
	}
	return filtered
}

func isStatusOrBroadcastJID(jid string) bool {
	lower := strings.ToLower(strings.TrimSpace(jid))
	return lower == "status@broadcast" || strings.HasSuffix(lower, "@broadcast")
}

func isNewsletterJID(jid string) bool {
	lower := strings.ToLower(strings.TrimSpace(jid))
	return strings.HasSuffix(lower, "@newsletter")
}

func jidUserPart(jid string) string {
	s := strings.TrimSpace(jid)
	if idx := strings.Index(s, "@"); idx >= 0 {
		s = s[:idx]
	}
	if idx := strings.Index(s, ":"); idx >= 0 {
		s = s[:idx]
	}
	return s
}

func normalizeJIDNonAD(jid string) string {
	s := strings.ToLower(strings.TrimSpace(jid))
	at := strings.Index(s, "@")
	if at < 0 {
		return s
	}
	user := s[:at]
	server := s[at+1:]
	if colon := strings.Index(user, ":"); colon >= 0 {
		user = user[:colon]
	}
	return user + "@" + server
}

func matchesChatPattern(pattern, chatJID, chatName string) bool {
	p := strings.TrimSpace(pattern)
	if p == "" {
		return false
	}
	if strings.EqualFold(p, chatJID) {
		return true
	}
	if chatName != "" && strings.EqualFold(p, chatName) {
		return true
	}
	if !strings.Contains(p, "@") {
		user := jidUserPart(chatJID)
		if user != "" && strings.EqualFold(p, user) {
			return true
		}
		pDigits := digitsOnly(p)
		uDigits := digitsOnly(user)
		if len(pDigits) >= 4 && pDigits == uDigits {
			return true
		}
	}
	return false
}

func matchesAnyChat(patterns []string, chatJID, chatName string) bool {
	for _, p := range patterns {
		if matchesChatPattern(p, chatJID, chatName) {
			return true
		}
	}
	return false
}

// matchesExplicitGroupInAllowChats reports whether allow_chats explicitly whitelists this group JID.
func matchesExplicitGroupInAllowChats(allowChats []string, chatJID string) bool {
	for _, p := range allowChats {
		trimmed := strings.TrimSpace(p)
		if strings.HasSuffix(strings.ToLower(trimmed), "@g.us") && strings.EqualFold(trimmed, chatJID) {
			return true
		}
	}
	return false
}

func containsAtToken(content, token string) bool {
	if token == "" || content == "" {
		return false
	}
	needle := "@" + strings.ToLower(token)
	lower := strings.ToLower(content)
	start := 0
	for {
		idx := strings.Index(lower[start:], needle)
		if idx < 0 {
			return false
		}
		abs := start + idx
		end := abs + len(needle)
		beforeOK := abs == 0 || !isIdentChar(lower[abs-1])
		afterOK := end == len(lower) || !isIdentChar(lower[end])
		if beforeOK && afterOK {
			return true
		}
		start = abs + 1
	}
}

func isIdentChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_'
}

// checkMentionsOwner determines whether a message mentions the account owner via JID, LID, or @phone text.
func checkMentionsOwner(mentionedJIDs []string, content, ownPN, ownLID string) bool {
	ownPNNorm := normalizeJIDNonAD(ownPN)
	ownLIDNorm := normalizeJIDNonAD(ownLID)
	ownPNUser := jidUserPart(ownPN)
	ownLIDUser := jidUserPart(ownLID)

	for _, raw := range mentionedJIDs {
		norm := normalizeJIDNonAD(raw)
		if norm == "" {
			continue
		}
		if ownPNNorm != "" && norm == ownPNNorm {
			return true
		}
		if ownLIDNorm != "" && norm == ownLIDNorm {
			return true
		}
		u := jidUserPart(raw)
		if ownPNUser != "" && u == ownPNUser {
			return true
		}
		if ownLIDUser != "" && u == ownLIDUser {
			return true
		}
	}
	if ownPNUser != "" && containsAtToken(content, ownPNUser) {
		return true
	}
	if ownLIDUser != "" && containsAtToken(content, ownLIDUser) {
		return true
	}
	return false
}

// extractMentionsInfo extracts mentioned JIDs from ContextInfo and checks whether the owner was @-mentioned.
func extractMentionsInfo(client *whatsmeow.Client, msg *waProto.Message, content string) ([]string, bool) {
	var mentioned []string
	if ci := extractContextInfo(msg); ci != nil {
		mentioned = append(mentioned, ci.GetMentionedJID()...)
	}
	ownPN := ""
	ownLID := ""
	if client != nil && client.Store != nil {
		if client.Store.ID != nil {
			ownPN = client.Store.ID.ToNonAD().String()
		}
		if !client.Store.LID.IsEmpty() {
			ownLID = client.Store.LID.ToNonAD().String()
		}
	}
	return mentioned, checkMentionsOwner(mentioned, content, ownPN, ownLID)
}

// Matches evaluates all filters on the rule against a live incoming message event.
func (r *HookRule) Matches(evt IncomingHookEvent) bool {
	if !r.Enabled {
		return false
	}
	if r.IgnoreFromMe && evt.IsFromMe {
		return false
	}
	if r.IgnoreStatusBroadcast && isStatusOrBroadcastJID(evt.ChatJID) {
		return false
	}
	if r.IgnoreNewsletters && isNewsletterJID(evt.ChatJID) {
		return false
	}
	if len(r.Sessions) > 0 {
		matched := false
		for _, s := range r.Sessions {
			if strings.EqualFold(s, evt.Session) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	// deny_chats always takes precedence over allow lists and chat types
	if len(r.DenyChats) > 0 && matchesAnyChat(r.DenyChats, evt.ChatJID, evt.ChatName) {
		return false
	}
	if len(r.ChatTypes) > 0 {
		wantType := "private"
		if evt.IsGroup {
			wantType = "group"
		}
		matched := false
		for _, ct := range r.ChatTypes {
			if strings.EqualFold(ct, wantType) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}

	if evt.IsGroup {
		inAllowGroups := len(r.AllowGroups) > 0 && matchesAnyChat(r.AllowGroups, evt.ChatJID, evt.ChatName)
		inAllowChats := len(r.AllowChats) > 0 && matchesAnyChat(r.AllowChats, evt.ChatJID, evt.ChatName)

		if len(r.AllowGroups) > 0 {
			// VIP groups mode: allow only groups listed in allow_groups (or explicitly listed as @g.us in allow_chats)
			if !inAllowGroups && !matchesExplicitGroupInAllowChats(r.AllowChats, evt.ChatJID) {
				return false
			}
		} else if r.IgnoreGroups {
			// Safe default: ignore noisy groups unless explicitly whitelisted by @g.us JID in allow_chats
			if !matchesExplicitGroupInAllowChats(r.AllowChats, evt.ChatJID) {
				return false
			}
		} else if len(r.AllowChats) > 0 && !inAllowChats {
			// Groups allowed, but whitelist-only allow_chats is active
			return false
		}

		if r.OnlyMentions && !evt.MentionsMe {
			return false
		}
	} else {
		// Private 1:1 chat
		if len(r.AllowChats) > 0 && !matchesAnyChat(r.AllowChats, evt.ChatJID, evt.ChatName) {
			return false
		}
	}

	if len(r.Keywords) > 0 {
		lowerContent := strings.ToLower(evt.Content)
		lowerFile := strings.ToLower(evt.Filename)
		matched := false
		for _, kw := range r.Keywords {
			lkw := strings.ToLower(strings.TrimSpace(kw))
			if lkw == "" {
				continue
			}
			if strings.Contains(lowerContent, lkw) || (lowerFile != "" && strings.Contains(lowerFile, lkw)) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

// OnIncomingMessage evaluates all enabled rules and schedules non-blocking debounced/immediate dispatches.
// It must only be called for live incoming messages (never during HistorySync).
func (m *HookManager) OnIncomingMessage(evt IncomingHookEvent) {
	if m == nil {
		return
	}
	m.mu.RLock()
	if m.closed {
		m.mu.RUnlock()
		return
	}
	matched := make([]HookRule, 0, len(m.rules))
	for _, id := range m.ruleOrder {
		r, ok := m.rules[id]
		if !ok {
			continue
		}
		if r.Matches(evt) {
			matched = append(matched, cloneHookRule(r))
		}
	}
	m.mu.RUnlock()

	if len(matched) == 0 {
		return
	}

	ts := evt.Timestamp
	if ts.IsZero() {
		ts = time.Now().UTC()
	} else {
		ts = ts.UTC()
	}
	msg := HookMessage{
		MessageID:  evt.MessageID,
		Sender:     evt.Sender,
		SenderName: evt.SenderName,
		Timestamp:  ts.Format(time.RFC3339Nano),
		Content:    evt.Content,
		MediaType:  evt.MediaType,
		Filename:   evt.Filename,
		IsFromMe:   evt.IsFromMe,
		MentionsMe: evt.MentionsMe,
	}

	for _, rule := range matched {
		if rule.DebounceMs <= 0 {
			payload := HookEventPayload{
				Event:        "incoming_message",
				DeliveryID:   generateHookID("dlv"),
				Session:      evt.Session,
				ChatJID:      evt.ChatJID,
				ChatName:     evt.ChatName,
				IsGroup:      evt.IsGroup,
				RuleID:       rule.ID,
				RuleName:     rule.Name,
				DispatchedAt: time.Now().UTC().Format(time.RFC3339),
				Messages:     []HookMessage{msg},
			}
			m.enqueueJob(dispatchJob{rule: rule, payload: payload})
			continue
		}
		m.bufferDebounced(rule, evt.Session, evt.ChatJID, evt.ChatName, evt.IsGroup, msg)
	}
}

func (m *HookManager) bufferDebounced(rule HookRule, session, chatJID, chatName string, isGroup bool, msg HookMessage) {
	key := debounceKey{session: session, chatJID: chatJID, ruleID: rule.ID}
	delay := time.Duration(rule.DebounceMs) * time.Millisecond
	maxWait := delay * 4
	if maxWait < 100*time.Millisecond {
		maxWait = 100 * time.Millisecond
	}

	m.debounceMu.Lock()
	if m.closed {
		m.debounceMu.Unlock()
		return
	}
	batch, exists := m.pending[key]
	if !exists {
		batch = &pendingBatch{
			key:      key,
			chatName: chatName,
			isGroup:  isGroup,
			firstAt:  time.Now(),
			messages: []HookMessage{msg},
		}
		m.pending[key] = batch
		batch.timer = time.AfterFunc(delay, func() {
			m.flushBatch(key, batch)
		})
		m.debounceMu.Unlock()
		return
	}

	if chatName != "" {
		batch.chatName = chatName
	}
	batch.messages = append(batch.messages, msg)
	shouldFlushNow := len(batch.messages) >= maxHookBatchMessages || time.Since(batch.firstAt) >= maxWait
	if shouldFlushNow {
		if batch.timer != nil {
			batch.timer.Stop()
		}
		delete(m.pending, key)
		m.debounceMu.Unlock()
		m.dispatchBatch(key, batch)
		return
	}

	if batch.timer != nil {
		batch.timer.Reset(delay)
	}
	m.debounceMu.Unlock()
}

func (m *HookManager) flushBatch(key debounceKey, target *pendingBatch) {
	m.debounceMu.Lock()
	current, ok := m.pending[key]
	if !ok || current != target {
		m.debounceMu.Unlock()
		return
	}
	delete(m.pending, key)
	m.debounceMu.Unlock()
	m.dispatchBatch(key, target)
}

func (m *HookManager) dispatchBatch(key debounceKey, batch *pendingBatch) {
	m.mu.RLock()
	if m.closed {
		m.mu.RUnlock()
		return
	}
	rulePtr, ok := m.rules[key.ruleID]
	if !ok || !rulePtr.Enabled {
		m.mu.RUnlock()
		return
	}
	rule := cloneHookRule(rulePtr)
	m.mu.RUnlock()

	payload := HookEventPayload{
		Event:        "incoming_message",
		DeliveryID:   generateHookID("dlv"),
		Session:      key.session,
		ChatJID:      key.chatJID,
		ChatName:     batch.chatName,
		IsGroup:      batch.isGroup,
		RuleID:       rule.ID,
		RuleName:     rule.Name,
		DispatchedAt: time.Now().UTC().Format(time.RFC3339),
		Messages:     batch.messages,
	}
	m.enqueueJob(dispatchJob{rule: rule, payload: payload})
}

func (m *HookManager) enqueueJob(job dispatchJob) {
	m.mu.RLock()
	closed := m.closed
	m.mu.RUnlock()
	if closed {
		return
	}
	select {
	case m.jobs <- job:
	default:
		dlv := HookDelivery{
			ID:           job.payload.DeliveryID,
			Timestamp:    time.Now().UTC().Format(time.RFC3339),
			RuleID:       job.rule.ID,
			RuleName:     job.rule.Name,
			TargetType:   job.rule.Type,
			Session:      job.payload.Session,
			ChatJID:      job.payload.ChatJID,
			MessageCount: len(job.payload.Messages),
			Success:      false,
			Error:        "hook dispatch queue full; delivery dropped",
			Test:         job.isTest,
		}
		m.recordDelivery(dlv)
		m.logger.Warnf("[hooks] Dispatch queue full; dropped delivery for rule %q (%s)", job.rule.ID, job.payload.ChatJID)
		if job.resultCh != nil {
			job.resultCh <- dlv
		}
	}
}

func (m *HookManager) worker() {
	defer m.wg.Done()
	for job := range m.jobs {
		dlv := m.executeJob(job)
		m.recordDelivery(dlv)
		if job.resultCh != nil {
			job.resultCh <- dlv
		}
	}
}

// Test triggers a synthetic event directly against a rule and returns the delivery record.
func (m *HookManager) Test(id string, req HookTestRequest) (HookDelivery, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return HookDelivery{}, fmt.Errorf("hook id is required")
	}

	m.mu.RLock()
	r, ok := m.rules[id]
	if !ok {
		m.mu.RUnlock()
		return HookDelivery{}, fmt.Errorf("hook rule %q not found", id)
	}
	rule := cloneHookRule(r)
	closed := m.closed
	m.mu.RUnlock()

	if closed {
		return HookDelivery{}, fmt.Errorf("hook manager is shutting down")
	}
	if rule.Type == hookTypeCommand && !m.CommandHooksAllowed() {
		return HookDelivery{}, errCommandHooksDisabled
	}

	session := strings.TrimSpace(req.Session)
	if session == "" {
		session = defaultSessionName
	}
	chatJID := strings.TrimSpace(req.ChatJID)
	if chatJID == "" {
		if req.IsGroup {
			chatJID = "120363000000000000@g.us"
		} else {
			chatJID = "51999999999@s.whatsapp.net"
		}
	}
	chatName := strings.TrimSpace(req.ChatName)
	if chatName == "" {
		chatName = "Test Chat"
	}
	sender := strings.TrimSpace(req.Sender)
	if sender == "" {
		sender = "51999999999@s.whatsapp.net"
	}
	senderName := strings.TrimSpace(req.SenderName)
	if senderName == "" {
		senderName = "Test Sender"
	}
	content := req.Content
	if content == "" {
		content = "Test message from WhatsApp MCP event hook"
	}

	now := time.Now().UTC()
	payload := HookEventPayload{
		Event:        "test",
		DeliveryID:   generateHookID("dlv"),
		Session:      session,
		ChatJID:      chatJID,
		ChatName:     chatName,
		IsGroup:      req.IsGroup || strings.HasSuffix(chatJID, "@g.us"),
		RuleID:       rule.ID,
		RuleName:     rule.Name,
		DispatchedAt: now.Format(time.RFC3339),
		Messages: []HookMessage{
			{
				MessageID:  generateHookID("testmsg"),
				Sender:     sender,
				SenderName: senderName,
				Timestamp:  now.Format(time.RFC3339Nano),
				Content:    content,
				MediaType:  "",
				Filename:   "",
				IsFromMe:   false,
			},
		},
	}

	dlv := m.executeJob(dispatchJob{rule: rule, payload: payload, isTest: true})
	m.recordDelivery(dlv)
	return dlv, nil
}

func (m *HookManager) executeJob(job dispatchJob) HookDelivery {
	start := time.Now()
	dlv := HookDelivery{
		ID:           job.payload.DeliveryID,
		Timestamp:    start.UTC().Format(time.RFC3339),
		RuleID:       job.rule.ID,
		RuleName:     job.rule.Name,
		TargetType:   job.rule.Type,
		Session:      job.payload.Session,
		ChatJID:      job.payload.ChatJID,
		MessageCount: len(job.payload.Messages),
		Test:         job.isTest,
	}

	payloadBytes, err := json.Marshal(job.payload)
	if err != nil {
		dlv.Error = fmt.Sprintf("failed to marshal hook payload: %v", err)
		dlv.DurationMs = time.Since(start).Milliseconds()
		return dlv
	}

	switch job.rule.Type {
	case hookTypeCommand:
		m.executeCommand(&dlv, job.rule, job.payload, payloadBytes)
	case hookTypeWebhook:
		m.executeWebhook(&dlv, job.rule, job.payload, payloadBytes)
	default:
		dlv.Error = fmt.Sprintf("unsupported hook type %q", job.rule.Type)
	}

	dlv.DurationMs = time.Since(start).Milliseconds()
	return dlv
}

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	remaining := l.max - l.buf.Len()
	if remaining > 0 {
		if len(p) <= remaining {
			_, _ = l.buf.Write(p)
		} else {
			_, _ = l.buf.Write(p[:remaining])
		}
	}
	return len(p), nil
}

func (l *limitedBuffer) String() string {
	return strings.TrimSpace(l.buf.String())
}

func (m *HookManager) executeCommand(dlv *HookDelivery, rule HookRule, payload HookEventPayload, payloadBytes []byte) {
	dlv.Attempts = 1
	if !m.CommandHooksAllowed() {
		code := -1
		dlv.ExitCode = &code
		dlv.Error = errCommandHooksDisabled.Error()
		return
	}

	timeout := time.Duration(rule.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = defaultCommandTimeoutMs * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(m.ctx, timeout)
	defer cancel()

	// Execute executable + explicit args directly via exec.CommandContext (never through a shell).
	cmd := exec.CommandContext(ctx, rule.Command, rule.Args...)
	if strings.TrimSpace(rule.WorkDir) != "" {
		cmd.Dir = rule.WorkDir
	}
	cmd.Stdin = bytes.NewReader(payloadBytes)
	cmd.Env = append(os.Environ(),
		"WHATSAPP_HOOK_EVENT="+payload.Event,
		"WHATSAPP_HOOK_RULE_ID="+rule.ID,
		"WHATSAPP_HOOK_SESSION="+payload.Session,
	)
	outBuf := &limitedBuffer{max: hookMaxCapturedOutputBytes}
	cmd.Stdout = outBuf
	cmd.Stderr = outBuf

	err := cmd.Run()
	if err == nil {
		code := 0
		dlv.ExitCode = &code
		dlv.Success = true
		return
	}

	code := -1
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code = exitErr.ExitCode()
	}
	dlv.ExitCode = &code
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		dlv.Error = fmt.Sprintf("command timed out after %dms", rule.TimeoutMs)
	} else if snippet := outBuf.String(); snippet != "" {
		if len(snippet) > 300 {
			snippet = snippet[:300] + "..."
		}
		dlv.Error = fmt.Sprintf("%v: %s", err, snippet)
	} else {
		dlv.Error = err.Error()
	}
}

func computeWebhookSignature(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func (m *HookManager) executeWebhook(dlv *HookDelivery, rule HookRule, payload HookEventPayload, payloadBytes []byte) {
	maxAttempts := 1 + rule.MaxRetries
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	timeout := time.Duration(rule.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = defaultWebhookTimeoutMs * time.Millisecond
	}
	backoff := m.retryBackoff
	if backoff <= 0 {
		backoff = defaultWebhookBackoff
	}

	sig := ""
	if rule.Secret != "" {
		sig = computeWebhookSignature(rule.Secret, payloadBytes)
	}

	var lastErr string
	var lastStatus int

	for attempt := 1; attempt <= maxAttempts; attempt++ {
		dlv.Attempts = attempt
		attemptCtx, cancel := context.WithTimeout(m.ctx, timeout)
		req, err := http.NewRequestWithContext(attemptCtx, http.MethodPost, rule.URL, bytes.NewReader(payloadBytes))
		if err != nil {
			cancel()
			dlv.Error = fmt.Sprintf("invalid webhook request: %v", err)
			return
		}

		for k, v := range rule.Headers {
			if strings.TrimSpace(k) != "" && !strings.EqualFold(k, "host") {
				req.Header.Set(k, v)
			}
		}
		if req.Header.Get("Content-Type") == "" {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("User-Agent", "whatsapp-mcp-bridge/"+bridgeVersion)
		req.Header.Set("X-WhatsApp-Event", payload.Event)
		req.Header.Set("X-WhatsApp-Delivery", payload.DeliveryID)
		if sig != "" {
			req.Header.Set("X-WhatsApp-Signature-256", sig)
		}

		resp, err := m.httpClient.Do(req)
		if err != nil {
			cancel()
			lastErr = err.Error()
			lastStatus = 0
		} else {
			snippetBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
			_ = resp.Body.Close()
			cancel()
			lastStatus = resp.StatusCode
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				dlv.StatusCode = resp.StatusCode
				dlv.Success = true
				dlv.Error = ""
				return
			}
			snippet := strings.TrimSpace(string(snippetBytes))
			if snippet != "" {
				lastErr = fmt.Sprintf("HTTP %d: %s", resp.StatusCode, snippet)
			} else {
				lastErr = fmt.Sprintf("HTTP %d", resp.StatusCode)
			}
			// Do not retry non-429 4xx client errors
			if resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests {
				dlv.StatusCode = lastStatus
				dlv.Error = lastErr
				return
			}
		}

		if attempt < maxAttempts {
			wait := backoff << (attempt - 1)
			timer := time.NewTimer(wait)
			select {
			case <-m.ctx.Done():
				timer.Stop()
				dlv.StatusCode = lastStatus
				dlv.Error = "hook manager shutting down"
				return
			case <-timer.C:
			}
		}
	}

	dlv.StatusCode = lastStatus
	dlv.Error = lastErr
}

func (m *HookManager) recordDelivery(dlv HookDelivery) {
	m.deliveryMu.Lock()
	defer m.deliveryMu.Unlock()
	m.deliveries[m.deliveryHead] = dlv
	m.deliveryHead = (m.deliveryHead + 1) % len(m.deliveries)
	if m.deliveryCount < len(m.deliveries) {
		m.deliveryCount++
	}
}

// Deliveries returns recent delivery records newest-first, optionally filtered by ruleID and capped by limit.
func (m *HookManager) Deliveries(limit int, ruleID string) []HookDelivery {
	if limit <= 0 || limit > maxHookDeliveryHistory {
		limit = maxHookDeliveryHistory
	}
	ruleID = strings.TrimSpace(ruleID)

	m.deliveryMu.RLock()
	defer m.deliveryMu.RUnlock()

	out := make([]HookDelivery, 0, min(limit, m.deliveryCount))
	n := len(m.deliveries)
	for i := 0; i < m.deliveryCount && len(out) < limit; i++ {
		idx := (m.deliveryHead - 1 - i + n) % n
		d := m.deliveries[idx]
		if ruleID != "" && d.RuleID != ruleID {
			continue
		}
		out = append(out, d)
	}
	return out
}

// Shutdown cancels pending debounce timers and in-flight jobs, and waits for workers to exit cleanly.
func (m *HookManager) Shutdown() {
	if m == nil {
		return
	}
	m.closeOnce.Do(func() {
		m.mu.Lock()
		m.closed = true
		m.mu.Unlock()

		m.debounceMu.Lock()
		for k, batch := range m.pending {
			if batch.timer != nil {
				batch.timer.Stop()
			}
			delete(m.pending, k)
		}
		m.debounceMu.Unlock()

		m.cancel()
		close(m.jobs)

		done := make(chan struct{})
		go func() {
			m.wg.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	})
}

// resolveSenderName safely resolves a human-readable sender name without panicking on nil clients.
func resolveSenderName(client *whatsmeow.Client, msg *events.Message) string {
	if msg == nil {
		return ""
	}
	if client != nil && client.Store != nil && client.Store.Contacts != nil {
		contact, err := client.Store.Contacts.GetContact(context.Background(), msg.Info.Sender.ToNonAD())
		if err == nil {
			if contact.FullName != "" {
				return contact.FullName
			}
			if contact.BusinessName != "" {
				return contact.BusinessName
			}
			if contact.PushName != "" {
				return contact.PushName
			}
		}
	}
	if strings.TrimSpace(msg.Info.PushName) != "" {
		return strings.TrimSpace(msg.Info.PushName)
	}
	return msg.Info.Sender.User
}

// ---------- Local Bridge HTTP REST API (/api/hooks*) ----------

func registerHookHandlers(mux *http.ServeMux, hooks *HookManager) {
	if mux == nil || hooks == nil {
		return
	}

	mux.HandleFunc("/api/hooks", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			list := hooks.List()
			writeAction(w, true, "hooks", map[string]interface{}{
				"command_hooks_allowed": hooks.CommandHooksAllowed(),
				"count":                 len(list),
				"hooks":                 list,
			}, "")
		case http.MethodPost:
			var in HookRuleInput
			if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
				writeHookError(w, http.StatusBadRequest, "invalid request body: "+err.Error())
				return
			}
			created, err := hooks.Create(in)
			if err != nil {
				writeHookError(w, hookHTTPStatusForErr(err), err.Error())
				return
			}
			writeAction(w, true, "hook created", created, created.ID)
		default:
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/api/hooks/deliveries", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		limit := maxHookDeliveryHistory
		if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
			var parsed int
			if _, err := fmt.Sscan(raw, &parsed); err == nil && parsed > 0 {
				limit = parsed
			}
		}
		ruleID := strings.TrimSpace(r.URL.Query().Get("rule_id"))
		items := hooks.Deliveries(limit, ruleID)
		writeAction(w, true, "hook deliveries", map[string]interface{}{
			"count":      len(items),
			"deliveries": items,
		}, "")
	})

	mux.HandleFunc("/api/hooks/", func(w http.ResponseWriter, r *http.Request) {
		rel := strings.TrimPrefix(r.URL.Path, "/api/hooks/")
		rel = strings.Trim(rel, "/")
		if rel == "" {
			http.NotFound(w, r)
			return
		}
		parts := strings.Split(rel, "/")
		id := parts[0]

		if len(parts) == 1 {
			switch r.Method {
			case http.MethodGet:
				rule, err := hooks.Get(id)
				if err != nil {
					writeHookError(w, hookHTTPStatusForErr(err), err.Error())
					return
				}
				writeAction(w, true, "hook", rule, rule.ID)
			case http.MethodPut, http.MethodPatch:
				var in HookRuleInput
				if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
					writeHookError(w, http.StatusBadRequest, "invalid request body: "+err.Error())
					return
				}
				updated, err := hooks.Update(id, in)
				if err != nil {
					writeHookError(w, hookHTTPStatusForErr(err), err.Error())
					return
				}
				writeAction(w, true, "hook updated", updated, updated.ID)
			case http.MethodDelete:
				if err := hooks.Delete(id); err != nil {
					writeHookError(w, hookHTTPStatusForErr(err), err.Error())
					return
				}
				writeAction(w, true, "hook deleted", map[string]interface{}{"deleted": id}, id)
			default:
				http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			}
			return
		}

		if len(parts) == 2 && r.Method == http.MethodPost {
			switch parts[1] {
			case "enable":
				rule, err := hooks.SetEnabled(id, true)
				if err != nil {
					writeHookError(w, hookHTTPStatusForErr(err), err.Error())
					return
				}
				writeAction(w, true, "hook enabled", rule, rule.ID)
				return
			case "disable":
				rule, err := hooks.SetEnabled(id, false)
				if err != nil {
					writeHookError(w, hookHTTPStatusForErr(err), err.Error())
					return
				}
				writeAction(w, true, "hook disabled", rule, rule.ID)
				return
			case "test":
				var req HookTestRequest
				if r.Body != nil {
					_ = json.NewDecoder(r.Body).Decode(&req)
				}
				dlv, err := hooks.Test(id, req)
				if err != nil {
					writeHookError(w, hookHTTPStatusForErr(err), err.Error())
					return
				}
				writeAction(w, true, "hook tested", dlv, dlv.ID)
				return
			}
		}
		http.NotFound(w, r)
	})
}

func writeHookError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(ActionResponse{Success: false, Message: msg})
}

func hookHTTPStatusForErr(err error) int {
	if err == nil {
		return http.StatusOK
	}
	if errors.Is(err, errCommandHooksDisabled) {
		return http.StatusForbidden
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "not found") {
		return http.StatusNotFound
	}
	if strings.Contains(msg, "already exists") {
		return http.StatusConflict
	}
	return http.StatusBadRequest
}

// decodeHookRuleInput converts a generic /api/action params map into a typed HookRuleInput.
func decodeHookRuleInput(params map[string]interface{}) (HookRuleInput, error) {
	raw, err := json.Marshal(params)
	if err != nil {
		return HookRuleInput{}, err
	}
	var in HookRuleInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return HookRuleInput{}, fmt.Errorf("invalid hook parameters: %w", err)
	}
	return in, nil
}

// decodeHookTestRequest converts a generic /api/action params map into HookTestRequest.
func decodeHookTestRequest(params map[string]interface{}) HookTestRequest {
	raw, err := json.Marshal(params)
	if err != nil {
		return HookTestRequest{}
	}
	var req HookTestRequest
	_ = json.Unmarshal(raw, &req)
	return req
}
