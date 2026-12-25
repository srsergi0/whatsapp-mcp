package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/proto/waHistorySync"
	"github.com/polymorfa/hypermeow/proto/waWeb"
	"github.com/polymorfa/hypermeow/types"
	"github.com/polymorfa/hypermeow/types/events"
	waLog "github.com/polymorfa/hypermeow/util/log"
	"google.golang.org/protobuf/proto"
)

func strPtr(s string) *string           { return &s }
func boolPtr(b bool) *bool              { return &b }
func intPtr(i int) *int                 { return &i }
func strSlicePtr(s ...string) *[]string { return &s }

// TestHookHelperProcess is invoked as a cross-platform subprocess by local command hook tests.
func TestHookHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_HOOK_HELPER_PROCESS") != "1" {
		return
	}
	args := os.Args
	sep := -1
	for i, a := range args {
		if a == "--" {
			sep = i
			break
		}
	}
	if sep < 0 || sep+1 >= len(args) {
		fmt.Fprintln(os.Stderr, "missing helper mode")
		os.Exit(2)
	}
	mode := args[sep+1]
	switch mode {
	case "capture":
		outFile := args[sep+2]
		stdinData, err := io.ReadAll(os.Stdin)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(3)
		}
		record := map[string]interface{}{
			"stdin":   string(stdinData),
			"args":    args[sep+1:],
			"event":   os.Getenv("WHATSAPP_HOOK_EVENT"),
			"rule_id": os.Getenv("WHATSAPP_HOOK_RULE_ID"),
			"session": os.Getenv("WHATSAPP_HOOK_SESSION"),
		}
		raw, _ := json.Marshal(record)
		if err := os.WriteFile(outFile, raw, 0600); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(4)
		}
		os.Exit(0)
	case "sleep":
		time.Sleep(5 * time.Second)
		os.Exit(0)
	case "fail":
		fmt.Fprintln(os.Stderr, "simulated hook failure")
		os.Exit(42)
	default:
		fmt.Fprintf(os.Stderr, "unknown mode %q\n", mode)
		os.Exit(2)
	}
}

func waitForCondition(t *testing.T, timeout time.Duration, check func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestHookRuleFiltering(t *testing.T) {
	baseEvt := IncomingHookEvent{
		Session:    "empresa",
		ChatJID:    "51999888777@s.whatsapp.net",
		ChatName:   "Ana Lopez",
		IsGroup:    false,
		MessageID:  "MSG1",
		Sender:     "51999888777@s.whatsapp.net",
		SenderName: "Ana Lopez",
		Timestamp:  time.Now(),
		Content:    "Hola, necesito factura urgente",
		IsFromMe:   false,
	}

	t.Run("disabled rule never matches", func(t *testing.T) {
		r := &HookRule{Enabled: false}
		if r.Matches(baseEvt) {
			t.Fatal("disabled rule should not match")
		}
	})

	t.Run("ignore_from_me", func(t *testing.T) {
		mine := baseEvt
		mine.IsFromMe = true

		rIgnore := &HookRule{Enabled: true, IgnoreFromMe: true}
		if rIgnore.Matches(mine) {
			t.Fatal("expected ignore_from_me=true to skip own message")
		}
		rAllow := &HookRule{Enabled: true, IgnoreFromMe: false}
		if !rAllow.Matches(mine) {
			t.Fatal("expected ignore_from_me=false to match own message")
		}
	})

	t.Run("ignore_groups and chat_types", func(t *testing.T) {
		grp := baseEvt
		grp.ChatJID = "120363000011112222@g.us"
		grp.ChatName = "Equipo Ventas"
		grp.IsGroup = true

		rNoGroups := &HookRule{Enabled: true, IgnoreGroups: true}
		if rNoGroups.Matches(grp) {
			t.Fatal("expected ignore_groups=true to skip group message")
		}
		if !rNoGroups.Matches(baseEvt) {
			t.Fatal("expected ignore_groups=true to allow private message")
		}

		rOnlyGroup := &HookRule{Enabled: true, ChatTypes: []string{"group"}}
		if !rOnlyGroup.Matches(grp) || rOnlyGroup.Matches(baseEvt) {
			t.Fatal("expected chat_types=[group] to match only groups")
		}

		rOnlyPrivate := &HookRule{Enabled: true, ChatTypes: []string{"private"}}
		if !rOnlyPrivate.Matches(baseEvt) || rOnlyPrivate.Matches(grp) {
			t.Fatal("expected chat_types=[private] to match only private chats")
		}
	})

	t.Run("ignore_status_broadcast and ignore_newsletters independently", func(t *testing.T) {
		rBoth := &HookRule{Enabled: true, IgnoreStatusBroadcast: true, IgnoreNewsletters: true}
		for _, jid := range []string{"status@broadcast", "12345@broadcast", "120363999@newsletter"} {
			e := baseEvt
			e.ChatJID = jid
			if rBoth.Matches(e) {
				t.Fatalf("expected %s to be ignored", jid)
			}
		}

		// Disabling only ignore_status_broadcast still blocks @newsletter
		rAllowStatus := &HookRule{Enabled: true, IgnoreStatusBroadcast: false, IgnoreNewsletters: true}
		eStatus := baseEvt
		eStatus.ChatJID = "status@broadcast"
		eNews := baseEvt
		eNews.ChatJID = "120363999@newsletter"
		if !rAllowStatus.Matches(eStatus) {
			t.Fatal("expected status@broadcast to match when ignore_status_broadcast=false")
		}
		if rAllowStatus.Matches(eNews) {
			t.Fatal("expected @newsletter to stay ignored when ignore_newsletters=true")
		}

		// Disabling ignore_newsletters allows @newsletter
		rAllowNews := &HookRule{Enabled: true, IgnoreStatusBroadcast: true, IgnoreNewsletters: false}
		if !rAllowNews.Matches(eNews) {
			t.Fatal("expected @newsletter to match when ignore_newsletters=false")
		}
		if rAllowNews.Matches(eStatus) {
			t.Fatal("expected status@broadcast to stay ignored when ignore_status_broadcast=true")
		}
	})

	t.Run("sessions filter", func(t *testing.T) {
		rAll := &HookRule{Enabled: true}
		if !rAll.Matches(baseEvt) {
			t.Fatal("empty sessions list should match any session")
		}
		rEmpresa := &HookRule{Enabled: true, Sessions: []string{"Empresa"}}
		if !rEmpresa.Matches(baseEvt) {
			t.Fatal("expected case-insensitive session match")
		}
		eDef := baseEvt
		eDef.Session = "default"
		if rEmpresa.Matches(eDef) {
			t.Fatal("expected default session to be rejected when sessions=[Empresa]")
		}
	})

	t.Run("allow_chats and deny_chats", func(t *testing.T) {
		// Match by phone number with formatting
		rAllowPhone := &HookRule{Enabled: true, AllowChats: []string{"+51 999-888-777"}}
		if !rAllowPhone.Matches(baseEvt) {
			t.Fatal("expected allow_chats phone match")
		}
		other := baseEvt
		other.ChatJID = "51111222333@s.whatsapp.net"
		other.ChatName = "Otro"
		if rAllowPhone.Matches(other) {
			t.Fatal("expected non-listed chat to be rejected")
		}

		// Match by exact JID and deny precedence
		rDenyWins := &HookRule{
			Enabled:    true,
			AllowChats: []string{"51999888777@s.whatsapp.net"},
			DenyChats:  []string{"51999888777"},
		}
		if rDenyWins.Matches(baseEvt) {
			t.Fatal("expected deny_chats to take precedence over allow_chats")
		}
	})

	t.Run("keywords case-insensitive substring", func(t *testing.T) {
		rKw := &HookRule{Enabled: true, Keywords: []string{"URGENTE", "presupuesto"}}
		if !rKw.Matches(baseEvt) {
			t.Fatal("expected keyword match on content")
		}
		noMatch := baseEvt
		noMatch.Content = "todo bien gracias"
		if rKw.Matches(noMatch) {
			t.Fatal("expected non-matching content to be rejected")
		}
		fileMatch := noMatch
		fileMatch.Filename = "Presupuesto_2026.pdf"
		if !rKw.Matches(fileMatch) {
			t.Fatal("expected keyword match on filename")
		}
	})
}

func TestLiveMessageTriggersHooks(t *testing.T) {
	tmpDir := t.TempDir()
	store, err := NewMessageStoreAt(tmpDir)
	if err != nil {
		t.Fatalf("NewMessageStoreAt: %v", err)
	}
	defer store.Close()

	var mu sync.Mutex
	var received []HookEventPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p HookEventPayload
		if err := json.NewDecoder(r.Body).Decode(&p); err == nil {
			mu.Lock()
			received = append(received, p)
			mu.Unlock()
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	mgr, err := NewHookManager(filepath.Join(tmpDir, "hooks.json"), waLog.Noop)
	if err != nil {
		t.Fatalf("NewHookManager: %v", err)
	}
	defer mgr.Shutdown()

	_, err = mgr.Create(HookRuleInput{
		Name:       strPtr("live-only"),
		Type:       strPtr(hookTypeWebhook),
		URL:        strPtr(srv.URL),
		DebounceMs: intPtr(0),
	})
	if err != nil {
		t.Fatalf("Create webhook rule: %v", err)
	}

	// Verify live incoming message via handleMessageWithHooks DOES store AND trigger hook.
	chatJID := "51987654321@s.whatsapp.net"
	_ = store.StoreChat(chatJID, "Cliente Vivo", time.Now().Add(-time.Hour))
	liveChat := types.JID{User: "51987654321", Server: types.DefaultUserServer}
	liveMsg := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:     liveChat,
				Sender:   liveChat,
				IsFromMe: false,
			},
			ID:        "LIVE_MSG_1",
			Timestamp: time.Now().UTC(),
			PushName:  "Cliente Vivo",
		},
		Message: &waProto.Message{
			Conversation: proto.String("hola en tiempo real"),
		},
	}
	handleMessageWithHooks(nil, store, "empresa", mgr, liveMsg, waLog.Noop)

	waitForCondition(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(received) == 1
	}, "live message webhook dispatch")

	mu.Lock()
	got := received[0]
	mu.Unlock()
	if got.Event != "incoming_message" || got.Session != "empresa" || got.ChatJID != chatJID {
		t.Fatalf("unexpected payload header: %+v", got)
	}
	if len(got.Messages) != 1 || got.Messages[0].MessageID != "LIVE_MSG_1" || got.Messages[0].Content != "hola en tiempo real" || got.Messages[0].SenderName != "Cliente Vivo" {
		t.Fatalf("unexpected payload messages: %+v", got.Messages)
	}
}

func TestHistorySyncPathNeverInvokesHooks(t *testing.T) {
	// Verify SessionManager's HistorySync event handler does not touch HookManager.
	tmpDir := t.TempDir()
	sm, err := NewSessionManager(tmpDir, waLog.Noop, waLog.Noop)
	if err != nil {
		t.Fatalf("NewSessionManager: %v", err)
	}
	defer sm.ShutdownAll()

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	_, err = sm.Hooks().Create(HookRuleInput{
		Name:       strPtr("no-history"),
		Type:       strPtr(hookTypeWebhook),
		URL:        strPtr(srv.URL),
		DebounceMs: intPtr(0),
	})
	if err != nil {
		t.Fatalf("Create hook: %v", err)
	}

	defSess, err := sm.Resolve("default")
	if err != nil {
		t.Fatalf("Resolve default: %v", err)
	}

	chatJID := "51911223344@s.whatsapp.net"
	ts := uint64(time.Now().Add(-5 * time.Minute).Unix())
	hist := &events.HistorySync{
		Data: &waHistorySync.HistorySync{
			Conversations: []*waHistorySync.Conversation{
				{
					ID:          proto.String(chatJID),
					DisplayName: proto.String("Hist Contact"),
					Messages: []*waHistorySync.HistorySyncMsg{
						{
							Message: &waWeb.WebMessageInfo{
								Key: &waProto.MessageKey{
									RemoteJID: proto.String(chatJID),
									ID:        proto.String("HS_1"),
									FromMe:    proto.Bool(false),
								},
								MessageTimestamp: proto.Uint64(ts),
								Message: &waProto.Message{
									Conversation: proto.String("synced historical message"),
								},
							},
						},
					},
				},
			},
		},
	}

	// Invoke handleHistorySync with the real session client & store.
	handleHistorySync(defSess.Client, defSess.Store, hist, waLog.Noop)

	// Confirm the message was persisted in SQLite.
	msgs, err := defSess.Store.GetMessages(chatJID, 5)
	if err != nil || len(msgs) != 1 || msgs[0].Content != "synced historical message" {
		t.Fatalf("expected history message to be stored, got msgs=%+v err=%v", msgs, err)
	}

	// Give async queue time; hooks must remain at 0 hits.
	time.Sleep(150 * time.Millisecond)
	if hits.Load() != 0 {
		t.Fatalf("expected 0 hook deliveries during HistorySync, got %d", hits.Load())
	}
	if dlvs := sm.Hooks().Deliveries(10, ""); len(dlvs) != 0 {
		t.Fatalf("expected 0 recorded deliveries during HistorySync, got %d", len(dlvs))
	}
}

func TestDebounceBatchingCoalescesMessages(t *testing.T) {
	tmpDir := t.TempDir()

	var mu sync.Mutex
	var payloads []HookEventPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p HookEventPayload
		if err := json.NewDecoder(r.Body).Decode(&p); err == nil {
			mu.Lock()
			payloads = append(payloads, p)
			mu.Unlock()
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	mgr, err := NewHookManager(filepath.Join(tmpDir, "hooks.json"), waLog.Noop)
	if err != nil {
		t.Fatalf("NewHookManager: %v", err)
	}
	defer mgr.Shutdown()

	rule, err := mgr.Create(HookRuleInput{
		Name:         strPtr("batch-rule"),
		Type:         strPtr(hookTypeWebhook),
		URL:          strPtr(srv.URL),
		IgnoreGroups: boolPtr(false),
		DebounceMs:   intPtr(80),
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	t0 := time.Now().UTC()
	// 3 rapid messages in chat A (empresa) -> should coalesce into 1 dispatch with 3 ordered messages
	for i, text := range []string{"hola", "una consulta", "por favor"} {
		mgr.OnIncomingMessage(IncomingHookEvent{
			Session:    "empresa",
			ChatJID:    "51900000001@s.whatsapp.net",
			ChatName:   "Carlos",
			MessageID:  fmt.Sprintf("A%d", i+1),
			Sender:     "51900000001@s.whatsapp.net",
			SenderName: "Carlos",
			Timestamp:  t0.Add(time.Duration(i) * 15 * time.Millisecond),
			Content:    text,
		})
		time.Sleep(15 * time.Millisecond)
	}

	// 1 message in chat B (empresa) -> separate dispatch
	mgr.OnIncomingMessage(IncomingHookEvent{
		Session:    "empresa",
		ChatJID:    "120363000000000002@g.us",
		ChatName:   "Soporte",
		IsGroup:    true,
		MessageID:  "B1",
		Sender:     "51900000002@s.whatsapp.net",
		SenderName: "Lucia",
		Timestamp:  t0,
		Content:    "ayuda",
		MediaType:  "document",
		Filename:   "error.pdf",
	})

	// 1 message in chat A on session "default" -> separate dispatch (session isolation)
	mgr.OnIncomingMessage(IncomingHookEvent{
		Session:    "default",
		ChatJID:    "51900000001@s.whatsapp.net",
		ChatName:   "Carlos",
		MessageID:  "D1",
		Sender:     "51900000001@s.whatsapp.net",
		SenderName: "Carlos",
		Timestamp:  t0,
		Content:    "en cuenta personal",
	})

	waitForCondition(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(payloads) == 3
	}, "3 debounced dispatches")

	// Give extra window to ensure no duplicate flushes occur
	time.Sleep(120 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(payloads) != 3 {
		t.Fatalf("expected exactly 3 dispatches, got %d", len(payloads))
	}

	var foundA, foundB, foundD bool
	for _, p := range payloads {
		if p.RuleID != rule.ID || p.RuleName != "batch-rule" || p.Event != "incoming_message" || p.DispatchedAt == "" {
			t.Fatalf("unexpected envelope metadata: %+v", p)
		}
		switch {
		case p.Session == "empresa" && p.ChatJID == "51900000001@s.whatsapp.net":
			foundA = true
			if len(p.Messages) != 3 {
				t.Fatalf("expected 3 coalesced messages for chat A, got %d: %+v", len(p.Messages), p.Messages)
			}
			if p.Messages[0].MessageID != "A1" || p.Messages[1].MessageID != "A2" || p.Messages[2].MessageID != "A3" {
				t.Fatalf("messages out of order: %+v", p.Messages)
			}
			if p.Messages[2].Content != "por favor" {
				t.Fatalf("unexpected last message content: %+v", p.Messages[2])
			}
		case p.Session == "empresa" && p.ChatJID == "120363000000000002@g.us":
			foundB = true
			if !p.IsGroup || len(p.Messages) != 1 || p.Messages[0].MediaType != "document" || p.Messages[0].Filename != "error.pdf" {
				t.Fatalf("unexpected group payload: %+v", p)
			}
		case p.Session == "default" && p.ChatJID == "51900000001@s.whatsapp.net":
			foundD = true
			if len(p.Messages) != 1 || p.Messages[0].MessageID != "D1" {
				t.Fatalf("unexpected default session payload: %+v", p)
			}
		}
	}
	if !foundA || !foundB || !foundD {
		t.Fatalf("missing expected dispatches: foundA=%v foundB=%v foundD=%v", foundA, foundB, foundD)
	}
}

func TestLocalCommandHookExecutionTimeoutAndSecurity(t *testing.T) {
	tmpDir := t.TempDir()
	mgr, err := NewHookManager(filepath.Join(tmpDir, "hooks.json"), waLog.Noop)
	if err != nil {
		t.Fatalf("NewHookManager: %v", err)
	}
	defer mgr.Shutdown()

	// 1. Disabled by default when WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS is not set
	t.Setenv(envAllowCommandHooks, "")
	if mgr.CommandHooksAllowed() {
		t.Fatal("expected command hooks to be disabled by default")
	}
	_, err = mgr.Create(HookRuleInput{
		Name:    strPtr("blocked-cmd"),
		Type:    strPtr(hookTypeCommand),
		Command: strPtr(os.Args[0]),
	})
	if err == nil || !strings.Contains(err.Error(), envAllowCommandHooks) {
		t.Fatalf("expected security guard error mentioning %s, got %v", envAllowCommandHooks, err)
	}

	// 2. Enable command hooks explicitly
	t.Setenv(envAllowCommandHooks, "1")
	t.Setenv("GO_WANT_HOOK_HELPER_PROCESS", "1")
	if !mgr.CommandHooksAllowed() {
		t.Fatal("expected command hooks to be allowed when env=1")
	}

	captureFile := filepath.Join(tmpDir, "captured.json")
	sentinelFile := filepath.Join(tmpDir, "must-not-exist")
	captureRule, err := mgr.Create(HookRuleInput{
		Name:       strPtr("orca-local"),
		Type:       strPtr(hookTypeCommand),
		Command:    strPtr(os.Args[0]),
		Args:       strSlicePtr("-test.run=TestHookHelperProcess", "--", "capture", captureFile),
		DebounceMs: intPtr(0),
		TimeoutMs:  intPtr(5000),
	})
	if err != nil {
		t.Fatalf("Create command hook: %v", err)
	}

	// Payload contains shell metacharacters; must be delivered strictly as JSON on stdin without shell execution.
	injectionText := fmt.Sprintf("$(touch %s); `touch %s` | rm -rf / ; echo 'pwned'", sentinelFile, sentinelFile)
	mgr.OnIncomingMessage(IncomingHookEvent{
		Session:    "empresa",
		ChatJID:    "51955555555@s.whatsapp.net",
		ChatName:   "Cliente",
		MessageID:  "INJ1",
		Sender:     "51955555555@s.whatsapp.net",
		SenderName: "Cliente",
		Timestamp:  time.Now().UTC(),
		Content:    injectionText,
	})

	waitForCondition(t, 3*time.Second, func() bool {
		_, statErr := os.Stat(captureFile)
		return statErr == nil
	}, "command hook capture file")

	if _, statErr := os.Stat(sentinelFile); !os.IsNotExist(statErr) {
		t.Fatalf("shell injection sentinel file should not exist!")
	}

	raw, err := os.ReadFile(captureFile)
	if err != nil {
		t.Fatalf("read capture file: %v", err)
	}
	var captured struct {
		Stdin   string   `json:"stdin"`
		Args    []string `json:"args"`
		Event   string   `json:"event"`
		RuleID  string   `json:"rule_id"`
		Session string   `json:"session"`
	}
	if err := json.Unmarshal(raw, &captured); err != nil {
		t.Fatalf("unmarshal captured record: %v", err)
	}
	if captured.Event != "incoming_message" || captured.RuleID != captureRule.ID || captured.Session != "empresa" {
		t.Fatalf("unexpected captured env metadata: %+v", captured)
	}

	var payload HookEventPayload
	if err := json.Unmarshal([]byte(captured.Stdin), &payload); err != nil {
		t.Fatalf("stdin was not valid JSON: %v (raw=%q)", err, captured.Stdin)
	}
	if len(payload.Messages) != 1 || payload.Messages[0].Content != injectionText {
		t.Fatalf("stdin JSON payload mismatch: %+v", payload)
	}

	// 3. Test timeout handling
	slowRule, err := mgr.Create(HookRuleInput{
		Name:       strPtr("slow-cmd"),
		Type:       strPtr(hookTypeCommand),
		Command:    strPtr(os.Args[0]),
		Args:       strSlicePtr("-test.run=TestHookHelperProcess", "--", "sleep"),
		DebounceMs: intPtr(0),
		TimeoutMs:  intPtr(200),
	})
	if err != nil {
		t.Fatalf("Create slow command hook: %v", err)
	}

	dlv, err := mgr.Test(slowRule.ID, HookTestRequest{})
	if err != nil {
		t.Fatalf("Test slow hook returned error: %v", err)
	}
	if dlv.Success || !strings.Contains(strings.ToLower(dlv.Error), "timed out") {
		t.Fatalf("expected timeout failure delivery, got %+v", dlv)
	}

	// 4. Test non-zero exit code recording
	failRule, err := mgr.Create(HookRuleInput{
		Name:       strPtr("fail-cmd"),
		Type:       strPtr(hookTypeCommand),
		Command:    strPtr(os.Args[0]),
		Args:       strSlicePtr("-test.run=TestHookHelperProcess", "--", "fail"),
		DebounceMs: intPtr(0),
		TimeoutMs:  intPtr(5000),
	})
	if err != nil {
		t.Fatalf("Create fail command hook: %v", err)
	}
	failDlv, err := mgr.Test(failRule.ID, HookTestRequest{})
	if err != nil {
		t.Fatalf("Test fail hook: %v", err)
	}
	if failDlv.Success || failDlv.ExitCode == nil || *failDlv.ExitCode != 42 || !strings.Contains(failDlv.Error, "simulated hook failure") {
		t.Fatalf("expected exit code 42 and stderr snippet, got %+v", failDlv)
	}
}

func TestWebhookDeliveryHMACSignatureAndRetries(t *testing.T) {
	tmpDir := t.TempDir()
	secret := "whsec_super_secret_12345"

	var attempts atomic.Int32
	var mu sync.Mutex
	var gotBody []byte
	var gotSig, gotEvent, gotDelivery, gotCustom, gotContentType string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		body, _ := io.ReadAll(r.Body)
		if n < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("temporary overload"))
			return
		}
		mu.Lock()
		gotBody = body
		gotSig = r.Header.Get("X-WhatsApp-Signature-256")
		gotEvent = r.Header.Get("X-WhatsApp-Event")
		gotDelivery = r.Header.Get("X-WhatsApp-Delivery")
		gotCustom = r.Header.Get("X-Custom-Header")
		gotContentType = r.Header.Get("Content-Type")
		mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()

	mgr, err := NewHookManager(filepath.Join(tmpDir, "hooks.json"), waLog.Noop)
	if err != nil {
		t.Fatalf("NewHookManager: %v", err)
	}
	mgr.retryBackoff = 15 * time.Millisecond // keep retry test fast
	defer mgr.Shutdown()

	rule, err := mgr.Create(HookRuleInput{
		Name:       strPtr("signed-webhook"),
		Type:       strPtr(hookTypeWebhook),
		URL:        strPtr(srv.URL),
		Secret:     strPtr(secret),
		Headers:    map[string]string{"X-Custom-Header": "orca-bridge"},
		MaxRetries: intPtr(3),
		DebounceMs: intPtr(0),
	})
	if err != nil {
		t.Fatalf("Create webhook: %v", err)
	}

	dlv, err := mgr.Test(rule.ID, HookTestRequest{
		Session: "empresa",
		Content: "hello signed webhook",
	})
	if err != nil {
		t.Fatalf("Test webhook: %v", err)
	}
	if !dlv.Success || dlv.StatusCode != http.StatusAccepted || dlv.Attempts != 3 {
		t.Fatalf("expected success after 3 attempts with 202, got %+v", dlv)
	}

	mu.Lock()
	defer mu.Unlock()
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(gotBody)
	expectedSig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	if gotSig != expectedSig {
		t.Fatalf("HMAC signature mismatch: got %q want %q", gotSig, expectedSig)
	}
	if gotEvent != "test" || gotDelivery == "" || gotCustom != "orca-bridge" || gotContentType != "application/json" {
		t.Fatalf("unexpected headers: event=%q delivery=%q custom=%q ct=%q", gotEvent, gotDelivery, gotCustom, gotContentType)
	}

	// Non-retryable 400 should not retry
	var badAttempts atomic.Int32
	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		badAttempts.Add(1)
		http.Error(w, "bad payload", http.StatusBadRequest)
	}))
	defer badSrv.Close()

	badRule, err := mgr.Create(HookRuleInput{
		Name:       strPtr("bad-400"),
		Type:       strPtr(hookTypeWebhook),
		URL:        strPtr(badSrv.URL),
		MaxRetries: intPtr(3),
		DebounceMs: intPtr(0),
	})
	if err != nil {
		t.Fatalf("Create bad-400: %v", err)
	}
	badDlv, err := mgr.Test(badRule.ID, HookTestRequest{})
	if err != nil {
		t.Fatalf("Test bad-400: %v", err)
	}
	if badDlv.Success || badDlv.StatusCode != http.StatusBadRequest || badDlv.Attempts != 1 || badAttempts.Load() != 1 {
		t.Fatalf("expected 400 to stop after 1 attempt, got dlv=%+v hits=%d", badDlv, badAttempts.Load())
	}
}

func TestConfigPersistenceSecretRedactionAndHTTPAPI(t *testing.T) {
	tmpDir := t.TempDir()
	hooksPath := filepath.Join(tmpDir, "hooks.json")

	var lastAuthHeader, lastSigHeader string
	var lastBody []byte
	var mu sync.Mutex
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		lastAuthHeader = r.Header.Get("Authorization")
		lastSigHeader = r.Header.Get("X-WhatsApp-Signature-256")
		lastBody = b
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer targetSrv.Close()

	mgr, err := NewHookManager(hooksPath, waLog.Noop)
	if err != nil {
		t.Fatalf("NewHookManager: %v", err)
	}

	mux := http.NewServeMux()
	registerHookHandlers(mux, mgr)
	apiSrv := httptest.NewServer(mux)
	defer apiSrv.Close()

	secretVal := "my-ultra-secret-hmac-key"
	authVal := "Bearer very-secret-bearer-token"
	apiKeyVal := "sk_live_secret_987654"

	// 1. POST /api/hooks creates rule and redacts secrets in response
	createBody := map[string]interface{}{
		"name":   "crm-webhook",
		"type":   "webhook",
		"url":    targetSrv.URL,
		"secret": secretVal,
		"headers": map[string]string{
			"Authorization": authVal,
			"X-API-Key":     apiKeyVal,
			"X-Env":         "prod",
		},
		"debounce_ms": 2500,
	}
	rawCreate, _ := json.Marshal(createBody)
	resp, err := http.Post(apiSrv.URL+"/api/hooks", "application/json", bytes.NewReader(rawCreate))
	if err != nil {
		t.Fatalf("POST /api/hooks: %v", err)
	}
	createRespBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/hooks status=%d body=%s", resp.StatusCode, string(createRespBytes))
	}
	createRespStr := string(createRespBytes)
	for _, leak := range []string{secretVal, authVal, apiKeyVal} {
		if strings.Contains(createRespStr, leak) {
			t.Fatalf("POST /api/hooks leaked secret %q in response: %s", leak, createRespStr)
		}
	}

	var createParsed struct {
		Success bool         `json:"success"`
		ID      string       `json:"id"`
		Data    HookRuleView `json:"data"`
	}
	if err := json.Unmarshal(createRespBytes, &createParsed); err != nil || !createParsed.Success || createParsed.ID == "" {
		t.Fatalf("invalid create response: %s", createRespStr)
	}
	if !createParsed.Data.HasSecret {
		t.Fatalf("expected has_secret=true")
	}
	if createParsed.Data.Headers["Authorization"] != hookRedactedPlaceholder ||
		createParsed.Data.Headers["X-API-Key"] != hookRedactedPlaceholder ||
		createParsed.Data.Headers["X-Env"] != "prod" {
		t.Fatalf("unexpected redacted headers: %+v", createParsed.Data.Headers)
	}

	// 2. GET /api/hooks and GET /api/hooks/{id} also redact secrets
	for _, urlPath := range []string{"/api/hooks", "/api/hooks/" + createParsed.ID} {
		r, err := http.Get(apiSrv.URL + urlPath)
		if err != nil {
			t.Fatalf("GET %s: %v", urlPath, err)
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		s := string(b)
		for _, leak := range []string{secretVal, authVal, apiKeyVal} {
			if strings.Contains(s, leak) {
				t.Fatalf("GET %s leaked secret %q: %s", urlPath, leak, s)
			}
		}
	}

	// 3. PUT /api/hooks/{id} updating debounce_ms + passing redacted header preserves stored secrets
	updRaw, _ := json.Marshal(map[string]interface{}{
		"debounce_ms": 0,
		"headers": map[string]string{
			"Authorization": hookRedactedPlaceholder,
			"X-Env":         "staging",
		},
	})
	req, _ := http.NewRequest(http.MethodPut, apiSrv.URL+"/api/hooks/"+createParsed.ID, bytes.NewReader(updRaw))
	req.Header.Set("Content-Type", "application/json")
	updResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PUT /api/hooks/{id}: %v", err)
	}
	updBytes, _ := io.ReadAll(updResp.Body)
	updResp.Body.Close()
	if updResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT failed: %d %s", updResp.StatusCode, string(updBytes))
	}

	// 4. Reload a brand-new HookManager from disk and verify persistence + intact secret/header
	mgr.Shutdown()

	mgr2, err := NewHookManager(hooksPath, waLog.Noop)
	if err != nil {
		t.Fatalf("reload NewHookManager: %v", err)
	}
	defer mgr2.Shutdown()

	mux2 := http.NewServeMux()
	registerHookHandlers(mux2, mgr2)
	apiSrv2 := httptest.NewServer(mux2)
	defer apiSrv2.Close()

	// Disable, then re-enable, then test via HTTP API
	for _, suffix := range []string{"/disable", "/enable", "/test"} {
		r, err := http.Post(apiSrv2.URL+"/api/hooks/"+createParsed.ID+suffix, "application/json", strings.NewReader("{}"))
		if err != nil {
			t.Fatalf("POST %s: %v", suffix, err)
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("POST %s status=%d body=%s", suffix, r.StatusCode, string(b))
		}
	}

	mu.Lock()
	gotAuth := lastAuthHeader
	gotSig := lastSigHeader
	gotBody := append([]byte(nil), lastBody...)
	mu.Unlock()

	if gotAuth != authVal {
		t.Fatalf("preserved Authorization header lost after reload: got %q want %q", gotAuth, authVal)
	}
	if wantSig := computeWebhookSignature(secretVal, gotBody); gotSig != wantSig {
		t.Fatalf("preserved HMAC secret signature mismatch after reload: got %q want %q", gotSig, wantSig)
	}

	// 5. GET /api/hooks/deliveries returns the recorded test delivery
	dlvResp, err := http.Get(apiSrv2.URL + "/api/hooks/deliveries?limit=5&rule_id=" + createParsed.ID)
	if err != nil {
		t.Fatalf("GET /api/hooks/deliveries: %v", err)
	}
	dlvBytes, _ := io.ReadAll(dlvResp.Body)
	dlvResp.Body.Close()
	if dlvResp.StatusCode != http.StatusOK || !strings.Contains(string(dlvBytes), createParsed.ID) {
		t.Fatalf("unexpected deliveries response: %d %s", dlvResp.StatusCode, string(dlvBytes))
	}

	// 6. DELETE /api/hooks/{id}
	delReq, _ := http.NewRequest(http.MethodDelete, apiSrv2.URL+"/api/hooks/"+createParsed.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatalf("DELETE /api/hooks/{id}: %v", err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE status=%d", delResp.StatusCode)
	}
	if len(mgr2.List()) != 0 {
		t.Fatalf("expected 0 rules after delete, got %d", len(mgr2.List()))
	}
}

func TestAntiNoiseGroupVIPMentionsAndIncrementalUpdates(t *testing.T) {
	tmpDir := t.TempDir()
	mgr, err := NewHookManager(filepath.Join(tmpDir, "hooks.json"), waLog.Noop)
	if err != nil {
		t.Fatalf("NewHookManager: %v", err)
	}
	defer mgr.Shutdown()

	// 1. Verify safe anti-noise defaults on Create
	defView, err := mgr.Create(HookRuleInput{
		Name: strPtr("safe-defaults"),
		Type: strPtr(hookTypeWebhook),
		URL:  strPtr("http://127.0.0.1:19999/hook"),
	})
	if err != nil {
		t.Fatalf("Create safe-defaults: %v", err)
	}
	if !defView.IgnoreFromMe || !defView.IgnoreStatusBroadcast || !defView.IgnoreNewsletters || !defView.IgnoreGroups {
		t.Fatalf("expected safe anti-noise defaults all true, got %+v", defView)
	}

	privateEvt := IncomingHookEvent{
		Session:  "default",
		ChatJID:  "51999888777@s.whatsapp.net",
		ChatName: "Ana",
		IsGroup:  false,
		Content:  "hola",
		IsFromMe: false,
	}
	noisyGroupEvt := IncomingHookEvent{
		Session:  "default",
		ChatJID:  "120363000099999999@g.us",
		ChatName: "Memes Random",
		IsGroup:  true,
		Content:  "jajaja",
		IsFromMe: false,
	}
	vipGroupEvt := IncomingHookEvent{
		Session:  "default",
		ChatJID:  "120363000011111111@g.us",
		ChatName: "Equipo VIP",
		IsGroup:  true,
		Content:  "deploy listo",
		IsFromMe: false,
	}
	newsletterEvt := IncomingHookEvent{
		Session: "default",
		ChatJID: "120363000055555555@newsletter",
		Content: "boletin semanal",
	}
	statusEvt := IncomingHookEvent{
		Session: "default",
		ChatJID: "status@broadcast",
		Content: "mi estado",
	}

	// 2. Scenario: "All 1:1 private chats + only VIP groups" (and deny_chats for muted private chat)
	vipRule := &HookRule{
		Enabled:               true,
		IgnoreFromMe:          true,
		IgnoreStatusBroadcast: true,
		IgnoreNewsletters:     true,
		IgnoreGroups:          true,
		AllowGroups:           []string{"120363000011111111@g.us"},
		DenyChats:             []string{"51900000000@s.whatsapp.net"},
	}
	if !vipRule.Matches(privateEvt) {
		t.Fatal("expected 1:1 private chat to match in VIP-groups mode")
	}
	if !vipRule.Matches(vipGroupEvt) {
		t.Fatal("expected VIP group in allow_groups to match even with ignore_groups=true")
	}
	if vipRule.Matches(noisyGroupEvt) {
		t.Fatal("expected noisy group NOT in allow_groups to be ignored")
	}
	if vipRule.Matches(newsletterEvt) || vipRule.Matches(statusEvt) {
		t.Fatal("expected newsletter and status@broadcast to be ignored")
	}
	mutedPrivate := privateEvt
	mutedPrivate.ChatJID = "51900000000@s.whatsapp.net"
	if vipRule.Matches(mutedPrivate) {
		t.Fatal("expected denied private chat to be ignored")
	}

	// 3. Scenario: "Whitelist-only" (only listed private contacts + listed VIP group)
	whitelistRule := &HookRule{
		Enabled:               true,
		IgnoreFromMe:          true,
		IgnoreStatusBroadcast: true,
		IgnoreNewsletters:     true,
		IgnoreGroups:          true,
		AllowChats:            []string{"51999888777@s.whatsapp.net"},
		AllowGroups:           []string{"120363000011111111@g.us"},
	}
	otherPrivate := privateEvt
	otherPrivate.ChatJID = "51911111111@s.whatsapp.net"
	if !whitelistRule.Matches(privateEvt) || whitelistRule.Matches(otherPrivate) {
		t.Fatal("whitelist rule should match only listed private chat")
	}
	if !whitelistRule.Matches(vipGroupEvt) || whitelistRule.Matches(noisyGroupEvt) {
		t.Fatal("whitelist rule should match only listed VIP group")
	}

	// Also allow explicit @g.us in allow_chats even if allow_groups is empty
	allowChatsWithGroup := &HookRule{
		Enabled:      true,
		IgnoreGroups: true,
		AllowChats:   []string{"51999888777@s.whatsapp.net", "120363000011111111@g.us"},
	}
	if !allowChatsWithGroup.Matches(vipGroupEvt) || allowChatsWithGroup.Matches(noisyGroupEvt) {
		t.Fatal("explicit @g.us in allow_chats should allow that group while ignoring others")
	}

	// 4. Scenario: only_mentions in groups (PN JID, LID JID, @phone fallback; 1:1 unaffected)
	if !checkMentionsOwner([]string{"51988887777@s.whatsapp.net"}, "hola @51988887777", "51988887777@s.whatsapp.net", "222333444555@lid") {
		t.Fatal("expected PN JID mention match")
	}
	if !checkMentionsOwner([]string{"222333444555:12@lid"}, "hola @sergio", "51988887777@s.whatsapp.net", "222333444555@lid") {
		t.Fatal("expected LID mention match")
	}
	if !checkMentionsOwner(nil, "oye @51988887777 revisa esto", "51988887777@s.whatsapp.net", "") {
		t.Fatal("expected @phone text fallback mention match")
	}
	if checkMentionsOwner([]string{"51900000001@s.whatsapp.net"}, "hola @519888877770", "51988887777@s.whatsapp.net", "222333444555@lid") {
		t.Fatal("expected non-matching JID and longer phone number not to trigger mention")
	}

	mentionRule := &HookRule{
		Enabled:      true,
		IgnoreGroups: false,
		OnlyMentions: true,
	}
	if !mentionRule.Matches(privateEvt) {
		t.Fatal("only_mentions must not block 1:1 private chats")
	}
	if mentionRule.Matches(noisyGroupEvt) {
		t.Fatal("only_mentions must block group messages that do not mention owner")
	}
	mentionedGroupEvt := noisyGroupEvt
	mentionedGroupEvt.MentionsMe = true
	if !mentionRule.Matches(mentionedGroupEvt) {
		t.Fatal("only_mentions must allow group messages that mention owner")
	}

	// Verify Create with only_mentions=true without allow_groups auto-sets ignore_groups=false
	autoMentionView, err := mgr.Create(HookRuleInput{
		Name:         strPtr("mentions-only"),
		Type:         strPtr(hookTypeWebhook),
		URL:          strPtr("http://127.0.0.1:19999/mentions"),
		OnlyMentions: boolPtr(true),
	})
	if err != nil {
		t.Fatalf("Create mentions-only: %v", err)
	}
	if autoMentionView.IgnoreGroups || !autoMentionView.OnlyMentions {
		t.Fatalf("expected only_mentions=true without allow_groups to set ignore_groups=false, got %+v", autoMentionView)
	}

	// 5. Incremental add/remove on Update
	updated, err := mgr.Update(defView.ID, HookRuleInput{
		AddAllowGroups: []string{"120363000011111111@g.us", "120363000022222222@g.us"},
		AddDenyChats:   []string{"51900000001@s.whatsapp.net"},
	})
	if err != nil {
		t.Fatalf("Update add lists: %v", err)
	}
	if len(updated.AllowGroups) != 2 || len(updated.DenyChats) != 1 {
		t.Fatalf("unexpected lists after add: allow_groups=%v deny_chats=%v", updated.AllowGroups, updated.DenyChats)
	}
	updated2, err := mgr.Update(defView.ID, HookRuleInput{
		RemoveAllowGroups: []string{"120363000011111111@g.us"},
		RemoveDenyChats:   []string{"51900000001"},
	})
	if err != nil {
		t.Fatalf("Update remove lists: %v", err)
	}
	if len(updated2.AllowGroups) != 1 || updated2.AllowGroups[0] != "120363000022222222@g.us" || len(updated2.DenyChats) != 0 {
		t.Fatalf("unexpected lists after remove: allow_groups=%v deny_chats=%v", updated2.AllowGroups, updated2.DenyChats)
	}
}

func TestDeliveryRingBufferCapAndOrdering(t *testing.T) {
	mgr, err := NewHookManager(filepath.Join(t.TempDir(), "hooks.json"), waLog.Noop)
	if err != nil {
		t.Fatalf("NewHookManager: %v", err)
	}
	defer mgr.Shutdown()

	for i := 1; i <= 65; i++ {
		mgr.recordDelivery(HookDelivery{
			ID:     fmt.Sprintf("dlv_%02d", i),
			RuleID: "r1",
		})
	}
	all := mgr.Deliveries(100, "")
	if len(all) != maxHookDeliveryHistory {
		t.Fatalf("expected %d deliveries in ring buffer, got %d", maxHookDeliveryHistory, len(all))
	}
	if all[0].ID != "dlv_65" || all[len(all)-1].ID != "dlv_16" {
		t.Fatalf("unexpected ring buffer ordering: first=%s last=%s", all[0].ID, all[len(all)-1].ID)
	}
}
