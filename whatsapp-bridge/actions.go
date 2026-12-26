package main

// actions.go — generic /api/action endpoint exposing whatsmeow capabilities
// to the MCP server, plus local event logging (store/events.jsonl,
// store/poll_votes.jsonl, store/polls.jsonl).
// Added 2026-11-30 for the full MCP expansion. No logout / no delete-account
// / no bulk-send actions are exposed here by design.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/polymorfa/hypermeow"
	"github.com/polymorfa/hypermeow/appstate"
	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/proto/waE2E"
	"github.com/polymorfa/hypermeow/types"
	"github.com/polymorfa/hypermeow/types/events"
	"github.com/purpshell/meowcaller"
	"google.golang.org/protobuf/proto"
)

type ActionRequest struct {
	Session string                 `json:"session,omitempty"`
	Action  string                 `json:"action"`
	Params  map[string]interface{} `json:"params"`
}

type ActionResponse struct {
	Success bool        `json:"success"`
	Message string      `json:"message"`
	Data    interface{} `json:"data,omitempty"`
	ID      string      `json:"id,omitempty"`
}

func writeAction(w http.ResponseWriter, success bool, msg string, data interface{}, id string) {
	w.Header().Set("Content-Type", "application/json")
	if !success {
		w.WriteHeader(http.StatusInternalServerError)
	}
	json.NewEncoder(w).Encode(ActionResponse{Success: success, Message: msg, Data: data, ID: id})
}

// ---------- helpers ----------

func pStr(p map[string]interface{}, k string) string {
	if v, ok := p[k]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}
func pBool(p map[string]interface{}, k string) bool {
	if v, ok := p[k]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return false
}
func pFloat(p map[string]interface{}, k string) float64 {
	if v, ok := p[k].(float64); ok {
		return v
	}
	return 0
}

func pBoolDefault(p map[string]interface{}, k string, def bool) bool {
	if v, ok := p[k].(bool); ok {
		return v
	}
	return def
}

func pInt(p map[string]interface{}, k string) int {
	if v, ok := p[k]; ok {
		if f, ok := v.(float64); ok {
			return int(f)
		}
	}
	return 0
}
func pStrList(p map[string]interface{}, k string) []string {
	out := []string{}
	if v, ok := p[k]; ok {
		if arr, ok := v.([]interface{}); ok {
			for _, e := range arr {
				if s, ok := e.(string); ok {
					out = append(out, s)
				}
			}
		}
	}
	return out
}

func parseJID(s string) (types.JID, error) {
	if strings.Contains(s, "@") {
		return types.ParseJID(s)
	}
	return types.JID{User: s, Server: types.DefaultUserServer}, nil
}

func parseJIDList(list []string) ([]types.JID, error) {
	out := []types.JID{}
	for _, s := range list {
		j, err := parseJID(s)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, nil
}

func groupInfoData(gi *types.GroupInfo) map[string]interface{} {
	parts := []map[string]interface{}{}
	for _, pt := range gi.Participants {
		parts = append(parts, map[string]interface{}{
			"jid": pt.JID.String(), "phone_number": pt.PhoneNumber.String(),
			"lid": pt.LID.String(), "is_admin": pt.IsAdmin, "is_super_admin": pt.IsSuperAdmin,
			"display_name": pt.DisplayName,
		})
	}
	return map[string]interface{}{
		"jid": gi.JID.String(), "name": gi.Name, "topic": gi.Topic,
		"owner_jid": gi.OwnerJID.String(), "owner_pn": gi.OwnerPN.String(),
		"created": gi.GroupCreated, "participant_count": gi.ParticipantCount,
		"is_announce": gi.IsAnnounce, "is_locked": gi.IsLocked,
		"is_ephemeral": gi.IsEphemeral, "disappearing_timer": gi.DisappearingTimer,
		"member_add_mode":     string(gi.MemberAddMode),
		"membership_approval": gi.IsJoinApprovalRequired,
		"participants":        parts,
	}
}

func appendJSONL(path string, obj interface{}) {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0644)
	if err != nil {
		return
	}
	defer f.Close()
	b, _ := json.Marshal(obj)
	f.Write(append(b, '\n'))
}

func logEvent(evtType string, data map[string]interface{}) {
	data["type"] = evtType
	data["ts"] = time.Now().Format(time.RFC3339)
	appendJSONL("store/events.jsonl", data)
}

// ---------- main dispatcher ----------

func registerActionHandler(mux *http.ServeMux, sessions *SessionManager) {
	if mux == nil {
		mux = http.DefaultServeMux
	}
	mux.HandleFunc("/api/action", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req ActionRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid request format", http.StatusBadRequest)
			return
		}
		if req.Params == nil {
			req.Params = map[string]interface{}{}
		}
		p := req.Params
		ctx := context.Background()

		fail := func(err error) { writeAction(w, false, err.Error(), nil, "") }
		ok := func(msg string, data interface{}) { writeAction(w, true, msg, data, "") }

		// Global / session-lifecycle actions that operate on SessionManager directly
		switch req.Action {
		case "shutdown":
			ok("shutting down bridge", map[string]interface{}{"bridge_version": bridgeVersion})
			requestGracefulShutdown()
			return

		case "list_sessions":
			ok("sessions", sessions.List())
			return

		case "create_session":
			sess, created, err := sessions.Create(pStr(p, "name"), pBool(p, "set_default"))
			if err != nil {
				fail(err)
				return
			}
			msg := "session ready"
			if created {
				msg = "session created"
			}
			data := sess.Status(sess.Name == sessions.DefaultName())
			data["created"] = created
			data["next_step"] = fmt.Sprintf("Call session_pair(session=%q, phone=\"519XXXXXXXX\") to link this WhatsApp account.", sess.Name)
			ok(msg, data)
			return

		case "set_default_session":
			name, err := sessions.SetDefault(pStr(p, "name"))
			if err != nil {
				fail(err)
				return
			}
			ok("default session updated", map[string]interface{}{"default_session": name})
			return

		case "remove_session":
			name := pStr(p, "name")
			if err := sessions.Remove(name, pBool(p, "delete_data")); err != nil {
				fail(err)
				return
			}
			ok("session removed", map[string]interface{}{
				"removed":         name,
				"default_session": sessions.DefaultName(),
			})
			return

		case "list_hooks":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			list := hooks.List()
			ok("hooks", map[string]interface{}{
				"command_hooks_allowed": hooks.CommandHooksAllowed(),
				"count":                 len(list),
				"hooks":                 list,
			})
			return

		case "get_hook":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			rule, err := hooks.Get(pStr(p, "id"))
			if err != nil {
				fail(err)
				return
			}
			ok("hook", rule)
			return

		case "create_hook":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			in, err := decodeHookRuleInput(p)
			if err != nil {
				fail(err)
				return
			}
			created, err := hooks.Create(in)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "hook created", created, created.ID)
			return

		case "update_hook":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			id := pStr(p, "id")
			in, err := decodeHookRuleInput(p)
			if err != nil {
				fail(err)
				return
			}
			updated, err := hooks.Update(id, in)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "hook updated", updated, updated.ID)
			return

		case "delete_hook":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			id := pStr(p, "id")
			if err := hooks.Delete(id); err != nil {
				fail(err)
				return
			}
			ok("hook deleted", map[string]interface{}{"deleted": id})
			return

		case "enable_hook":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			rule, err := hooks.SetEnabled(pStr(p, "id"), true)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "hook enabled", rule, rule.ID)
			return

		case "disable_hook":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			rule, err := hooks.SetEnabled(pStr(p, "id"), false)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "hook disabled", rule, rule.ID)
			return

		case "test_hook":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			dlv, err := hooks.Test(pStr(p, "id"), decodeHookTestRequest(p))
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "hook tested", dlv, dlv.ID)
			return

		case "get_hook_deliveries":
			hooks := sessions.Hooks()
			if hooks == nil {
				fail(fmt.Errorf("hook manager not initialized"))
				return
			}
			items := hooks.Deliveries(pInt(p, "limit"), pStr(p, "rule_id"))
			ok("hook deliveries", map[string]interface{}{
				"count":      len(items),
				"deliveries": items,
			})
			return
		}

		// Resolve target session (auto-creating named sessions on start_pairing for 1-step UX)
		sessionRef := strings.TrimSpace(req.Session)
		if sessionRef == "" {
			sessionRef = strings.TrimSpace(pStr(p, "session"))
		}
		var sess *WhatsAppSession
		var err error
		if req.Action == "start_pairing" && sessionRef != "" {
			sess, _, err = sessions.Create(sessionRef, false)
		} else {
			sess, err = sessions.Resolve(sessionRef)
		}
		if err != nil {
			fail(err)
			return
		}
		client := sess.Client
		messageStore := sess.Store
		sessPairMgr := sess.PairMgr

		switch req.Action {

		case "get_session_status":
			data := map[string]interface{}{
				"session":         sess.Name,
				"default_session": sessions.DefaultName(),
				"sessions_count":  sessions.Count(),
				"connected":       client.IsConnected(),
				"logged_in":       client.IsLoggedIn(),
				"bridge_port":     activeBridgePort,
				"bridge_version":  bridgeVersion,
			}
			if client.Store.ID != nil {
				data["own_jid"] = client.Store.ID.String()
				data["own_number"] = client.Store.ID.User
			}
			data["push_name"] = client.Store.PushName
			if activeProxyDisplay != "" {
				data["proxy"] = activeProxyDisplay
			}
			if !client.IsLoggedIn() {
				data["needs_pairing"] = true
				for k, v := range sessPairMgr.snapshot() {
					data[k] = v
				}
			}
			ok("session status", data)

		case "send_login_code":
			account, err := sendLoginCode(ctx, sess, pStr(p, "text"))
			if err != nil {
				fail(err)
				return
			}
			ok("login code sent", map[string]interface{}{"session": sess.Name, "account": account})

		case "start_pairing":
			if client.IsLoggedIn() {
				data := map[string]interface{}{
					"session":        sess.Name,
					"connected":      client.IsConnected(),
					"logged_in":      true,
					"already_linked": true,
					"bridge_port":    activeBridgePort,
				}
				if client.Store.ID != nil {
					data["own_jid"] = client.Store.ID.String()
					data["own_number"] = client.Store.ID.User
				}
				ok("already linked", data)
				return
			}
			if phone := pStr(p, "phone"); phone != "" {
				code, err := sessPairMgr.requestPairingCode(client, phone)
				if err != nil {
					fail(err)
					return
				}
				ok("pairing code generated", map[string]interface{}{
					"session":      sess.Name,
					"method":       "pairing_code",
					"phone":        digitsOnly(phone),
					"pairing_code": code,
					"instructions": "Open WhatsApp -> Linked devices -> Link a device -> Link with phone number instead, and enter this 8-digit code immediately.",
				})
				return
			}
			if pStr(p, "method") != "qr" {
				ok("phone required for pairing code", map[string]interface{}{
					"session":      sess.Name,
					"needs_phone":  true,
					"logged_in":    false,
					"instructions": fmt.Sprintf("Ask the user for their WhatsApp phone number in international format (digits only, e.g. 519XXXXXXXX) and call session_pair(session=%q, phone=\"...\"). Pass method='qr' only if the user explicitly requests a QR code.", sess.Name),
				})
				return
			}
			qrCode, qrASCII, err := sessPairMgr.waitForQR(client, 15*time.Second)
			if err != nil {
				fail(err)
				return
			}
			if client.IsLoggedIn() {
				ok("already linked", map[string]interface{}{"session": sess.Name, "connected": client.IsConnected(), "logged_in": true})
				return
			}
			ok("qr ready", map[string]interface{}{
				"session":      sess.Name,
				"method":       "qr",
				"qr_code":      qrCode,
				"qr_ascii":     qrASCII,
				"instructions": "Open WhatsApp -> Linked devices -> Link a device and scan this QR code.",
			})

		case "send_message_ex":
			recipient := pStr(p, "recipient")
			jid, err := parseJID(recipient)
			if err != nil {
				fail(err)
				return
			}
			text := pStr(p, "message")
			mentionedJIDs, err := resolveMentionJIDs(ctx, client, jid, pStrList(p, "mentions"), pBool(p, "mention_all"))
			if err != nil {
				fail(err)
				return
			}
			var sentMsg *waProto.Message
			if len(mentionedJIDs) > 0 {
				sentMsg = &waProto.Message{
					ExtendedTextMessage: &waProto.ExtendedTextMessage{
						Text: proto.String(text),
						ContextInfo: &waProto.ContextInfo{
							MentionedJID: mentionedJIDs,
						},
					},
				}
			} else {
				sentMsg = &waProto.Message{Conversation: proto.String(text)}
			}
			resp, err := client.SendMessage(ctx, jid, sentMsg)
			if err != nil {
				fail(err)
				return
			}
			storeOutgoingMessage(client, messageStore, jid, string(resp.ID), resp.Timestamp, sentMsg, text, "")
			outData := map[string]interface{}{"timestamp": resp.Timestamp}
			if len(mentionedJIDs) > 0 {
				outData["mentioned_count"] = len(mentionedJIDs)
			}
			writeAction(w, true, "sent", outData, string(resp.ID))

		case "send_reaction":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			var sender types.JID
			if s := pStr(p, "sender"); s != "" {
				sender, _ = parseJID(s)
			}
			targetID := pStr(p, "message_id")
			emoji := pStr(p, "reaction")
			msg := client.BuildReaction(chat, sender, types.MessageID(targetID), emoji)
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			if client.Store.ID != nil {
				_ = messageStore.StoreReaction(targetID, chat.ToNonAD().String(), client.Store.ID.ToNonAD().String(), emoji, resp.Timestamp)
			}
			writeAction(w, true, "reaction sent", nil, string(resp.ID))

		case "mark_messages_read":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			var sender types.JID
			if s := pStr(p, "sender"); s != "" {
				sender, _ = parseJID(s)
			}
			ids := []types.MessageID{}
			for _, id := range pStrList(p, "message_ids") {
				ids = append(ids, types.MessageID(id))
			}
			if err := client.MarkRead(ctx, ids, time.Now(), chat, sender); err != nil {
				fail(err)
				return
			}
			ok("marked read", nil)

		case "mark_as_unread":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := sendAppStateWithSync(ctx, client, appstate.BuildMarkChatAsRead(jid, false, time.Time{}, nil)); err != nil {
				fail(err)
				return
			}
			ok("chat marked as unread", nil)

		case "edit_message":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			msgID := pStr(p, "message_id")
			newText := pStr(p, "new_text")
			newMsg := &waProto.Message{Conversation: proto.String(newText)}
			msg := client.BuildEdit(chat, types.MessageID(msgID), newMsg)
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			_ = messageStore.UpdateMessageContent(msgID, chat.String(), newText)
			writeAction(w, true, "message edited", nil, string(resp.ID))

		case "revoke_message":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			msgID := pStr(p, "message_id")
			resp, err := client.RevokeMessage(ctx, chat, types.MessageID(msgID))
			if err != nil {
				fail(err)
				return
			}
			_ = messageStore.MarkMessageRevoked(msgID, chat.String())
			writeAction(w, true, "message revoked", nil, string(resp.ID))

		case "send_poll":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			options := pStrList(p, "options")
			sel := pInt(p, "selectable_count")
			msg := client.BuildPollCreation(pStr(p, "question"), options, sel)
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			appendJSONL(messageStore.Path("polls.jsonl"), map[string]interface{}{
				"id": string(resp.ID), "chat_jid": chat.String(), "question": pStr(p, "question"),
				"options": options, "ts": time.Now().Format(time.RFC3339),
			})
			writeAction(w, true, "poll sent", nil, string(resp.ID))

		case "get_poll_results":
			result, err := pollResults(messageStore.Path("polls.jsonl"), messageStore.Path("poll_votes.jsonl"), pStr(p, "poll_id"), func(voter string) string {
				jid, err := parseJID(voter)
				if err != nil {
					return voter
				}
				jid = jid.ToNonAD()
				if jid.Server == types.HiddenUserServer {
					if pn, err := client.Store.GetAltJID(ctx, jid); err == nil && !pn.IsEmpty() {
						jid = pn
					}
				}
				return jid.String()
			})
			if err != nil {
				fail(err)
				return
			}
			ok("poll results", result)

		case "reply_with_quote":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			var participant types.JID
			if s := pStr(p, "quoted_sender"); s != "" {
				participant, err = parseJID(s)
				if err != nil {
					fail(err)
					return
				}
			} else {
				participant = chat
			}
			mentionedJIDs, err := resolveMentionJIDs(ctx, client, chat, pStrList(p, "mentions"), pBool(p, "mention_all"))
			if err != nil {
				fail(err)
				return
			}
			ctxInfo := &waProto.ContextInfo{
				StanzaID:    proto.String(pStr(p, "quoted_message_id")),
				Participant: proto.String(participant.String()),
				QuotedMessage: &waProto.Message{
					Conversation: proto.String(pStr(p, "quoted_text")),
				},
				MentionedJID: mentionedJIDs,
			}
			text := pStr(p, "message")
			mediaPath := pStr(p, "media_path")
			var msg *waProto.Message
			storedFilename := ""
			if mediaPath != "" {
				msg, storedFilename, err = buildMediaMessage(ctx, client, mediaPath, text, SendMediaOptions{
					VoiceNote:   pBool(p, "voice_note"),
					Gif:         pBool(p, "gif"),
					ContextInfo: ctxInfo,
				})
				if err != nil {
					fail(err)
					return
				}
			} else {
				msg = &waProto.Message{
					ExtendedTextMessage: &waProto.ExtendedTextMessage{
						Text:        proto.String(text),
						ContextInfo: ctxInfo,
					},
				}
			}
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			storeOutgoingMessage(client, messageStore, chat, string(resp.ID), resp.Timestamp, msg, text, storedFilename)
			outData := map[string]interface{}(nil)
			if len(mentionedJIDs) > 0 {
				outData = map[string]interface{}{"mentioned_count": len(mentionedJIDs)}
			}
			writeAction(w, true, "reply sent", outData, string(resp.ID))

		case "forward_message":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			target, err := parseJID(pStr(p, "target_jid"))
			if err != nil {
				fail(err)
				return
			}
			msgID := pStr(p, "message_id")
			var content, mediaType, origFilename string
			row := messageStore.db.QueryRow(
				"SELECT coalesce(content,''), coalesce(media_type,''), coalesce(filename,'') FROM messages WHERE id=? AND chat_jid=?",
				msgID, chat.String(),
			)
			if err := row.Scan(&content, &mediaType, &origFilename); err != nil {
				fail(fmt.Errorf("message not found in local store: %v", err))
				return
			}
			if mediaType != "" {
				okDL, _, dlName, dlPath, dlErr := downloadMedia(client, messageStore, msgID, chat.String())
				if !okDL || dlErr != nil {
					fail(fmt.Errorf("failed to download media for forwarding: %v", dlErr))
					return
				}
				if origFilename == "" {
					origFilename = dlName
				}
				if mediaType == "sticker" {
					data, isAnimated, serr := prepareStickerBytes(dlPath)
					if serr != nil {
						fail(serr)
						return
					}
					up, uerr := client.Upload(ctx, data, whatsmeow.MediaImage)
					if uerr != nil {
						fail(uerr)
						return
					}
					stkMsg := &waProto.Message{StickerMessage: &waProto.StickerMessage{
						URL: &up.URL, FileSHA256: up.FileSHA256, FileEncSHA256: up.FileEncSHA256,
						MediaKey: up.MediaKey, Mimetype: proto.String("image/webp"),
						DirectPath: &up.DirectPath, FileLength: &up.FileLength,
						IsAnimated: proto.Bool(isAnimated),
					}}
					resp, serr := client.SendMessage(ctx, target, stkMsg)
					if serr != nil {
						fail(serr)
						return
					}
					storeOutgoingMessage(client, messageStore, target, string(resp.ID), resp.Timestamp, stkMsg, "", origFilename)
					writeAction(w, true, "forwarded (sticker)", nil, string(resp.ID))
					return
				}
				sentOK, sendMsg, newID := sendWhatsAppMessageWithName(client, messageStore, target.String(), content, dlPath, origFilename)
				if !sentOK {
					fail(fmt.Errorf("%s", sendMsg))
					return
				}
				writeAction(w, true, fmt.Sprintf("forwarded (%s)", mediaType), nil, newID)
				return
			}
			if content == "" {
				fail(fmt.Errorf("message has no text or media content to forward"))
				return
			}
			fwdMsg := &waProto.Message{Conversation: proto.String(content)}
			resp, err := client.SendMessage(ctx, target, fwdMsg)
			if err != nil {
				fail(err)
				return
			}
			storeOutgoingMessage(client, messageStore, target, string(resp.ID), resp.Timestamp, fwdMsg, content, "")
			writeAction(w, true, "forwarded (text)", nil, string(resp.ID))

		case "send_chat_presence":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			state := types.ChatPresenceComposing
			if pStr(p, "state") == "paused" {
				state = types.ChatPresencePaused
			}
			media := types.ChatPresenceMediaText
			if pStr(p, "media") == "audio" {
				media = types.ChatPresenceMediaAudio
			}
			if err := client.SendChatPresence(ctx, jid, state, media); err != nil {
				fail(err)
				return
			}
			ok("chat presence sent", nil)

		case "send_presence":
			state := types.PresenceAvailable
			if pStr(p, "state") == "unavailable" {
				state = types.PresenceUnavailable
			}
			if err := client.SendPresence(ctx, state); err != nil {
				fail(err)
				return
			}
			ok("presence sent", nil)

		case "subscribe_presence":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.SubscribePresence(ctx, jid); err != nil {
				fail(err)
				return
			}
			ok("subscribed to presence; updates are logged as events", nil)

		// ---------- groups ----------
		case "get_group_info":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			gi, err := client.GetGroupInfo(ctx, jid)
			if err != nil {
				fail(err)
				return
			}
			ok("group info", groupInfoData(gi))

		case "get_joined_groups":
			groups, err := client.GetJoinedGroups(ctx)
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, gi := range groups {
				out = append(out, map[string]interface{}{
					"jid": gi.JID.String(), "name": gi.Name, "participant_count": gi.ParticipantCount,
					"owner_jid": gi.OwnerJID.String(), "owner_pn": gi.OwnerPN.String(), "created": gi.GroupCreated,
				})
			}
			ok("joined groups", out)

		case "get_group_invite_link":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			link, err := client.GetGroupInviteLink(ctx, jid, pBool(p, "reset"))
			if err != nil {
				fail(err)
				return
			}
			ok("invite link", map[string]interface{}{"link": link})

		case "get_group_info_from_link":
			link := pStr(p, "link")
			code := link
			if i := strings.LastIndex(link, "/"); i >= 0 {
				code = link[i+1:]
			}
			gi, err := client.GetGroupInfoFromLink(ctx, code)
			if err != nil {
				fail(err)
				return
			}
			ok("group info from link", groupInfoData(gi))

		case "create_group":
			parts, err := parseJIDList(pStrList(p, "participants"))
			if err != nil {
				fail(err)
				return
			}
			req := whatsmeow.ReqCreateGroup{Name: pStr(p, "name"), Participants: parts}
			req.IsAnnounce = pBool(p, "is_announce")
			req.IsLocked = pBool(p, "is_locked")
			req.IsJoinApprovalRequired = pBool(p, "join_approval")
			if m := pStr(p, "member_add_mode"); m != "" {
				req.MemberAddMode = types.GroupMemberAddMode(m)
			}
			if t := pInt(p, "disappearing_timer"); t > 0 {
				req.IsEphemeral = true
				req.DisappearingTimer = uint32(t)
			}
			req.IsParent = pBool(p, "is_parent")
			if lp := pStr(p, "linked_parent_jid"); lp != "" {
				if lpj, e2 := parseJID(lp); e2 == nil {
					req.LinkedParentJID = lpj
				}
			}
			gi, err := client.CreateGroup(ctx, req)
			if err != nil {
				fail(err)
				return
			}
			if messageStore != nil {
				_ = messageStore.StoreChat(gi.JID.String(), gi.Name, time.Now())
			}
			ok("group created", groupInfoData(gi))

		case "get_sub_groups":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			subs, err := client.GetSubGroups(ctx, jid)
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, sg := range subs {
				out = append(out, map[string]interface{}{"jid": sg.JID.String(), "name": sg.Name, "is_default_sub": sg.IsDefaultSubGroup})
			}
			ok("sub groups", out)

		case "get_linked_groups_participants":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			parts, err := client.GetLinkedGroupsParticipants(ctx, jid)
			if err != nil {
				fail(err)
				return
			}
			out := []string{}
			for _, pj := range parts {
				out = append(out, pj.String())
			}
			ok("linked groups participants", out)

		case "link_group":
			parent, err := parseJID(pStr(p, "parent_jid"))
			if err != nil {
				fail(err)
				return
			}
			child, err := parseJID(pStr(p, "child_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.LinkGroup(ctx, parent, child); err != nil {
				fail(err)
				return
			}
			ok("group linked to community", nil)

		case "unlink_group":
			parent, err := parseJID(pStr(p, "parent_jid"))
			if err != nil {
				fail(err)
				return
			}
			child, err := parseJID(pStr(p, "child_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.UnlinkGroup(ctx, parent, child); err != nil {
				fail(err)
				return
			}
			ok("group unlinked from community", nil)

		case "join_group_with_invite":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			inviter, _ := parseJID(pStr(p, "inviter"))
			if err := client.JoinGroupWithInvite(ctx, jid, inviter, pStr(p, "code"), int64(pInt(p, "expiration"))); err != nil {
				fail(err)
				return
			}
			ok("joined group with invite", nil)

		case "remove_group_photo":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if _, err := client.SetGroupPhoto(ctx, jid, nil); err != nil {
				fail(err)
				return
			}
			ok("group photo removed", nil)

		case "leave_group":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.LeaveGroup(ctx, jid); err != nil {
				fail(err)
				return
			}
			ok("left group", nil)

		case "join_group_with_link":
			link := pStr(p, "link")
			code := link
			if i := strings.LastIndex(link, "/"); i >= 0 {
				code = link[i+1:]
			}
			jid, err := client.JoinGroupWithLink(ctx, code)
			if err != nil {
				fail(err)
				return
			}
			ok("joined group", map[string]interface{}{"jid": jid.String()})

		case "update_group_participants":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			parts, err := parseJIDList(pStrList(p, "participants"))
			if err != nil {
				fail(err)
				return
			}
			var action whatsmeow.ParticipantChange
			switch pStr(p, "action") {
			case "add":
				action = whatsmeow.ParticipantChangeAdd
			case "remove":
				action = whatsmeow.ParticipantChangeRemove
			case "promote":
				action = whatsmeow.ParticipantChangePromote
			case "demote":
				action = whatsmeow.ParticipantChangeDemote
			default:
				fail(fmt.Errorf("action must be add|remove|promote|demote"))
				return
			}
			res, err := client.UpdateGroupParticipants(ctx, jid, parts, action)
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, r := range res {
				out = append(out, map[string]interface{}{"jid": r.JID.String(), "error": r.Error})
			}
			ok("participants updated", out)

		case "set_group_name":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			newName := pStr(p, "name")
			if err := client.SetGroupName(ctx, jid, newName); err != nil {
				fail(err)
				return
			}
			if messageStore != nil {
				_ = messageStore.StoreChat(jid.String(), newName, time.Now())
			}
			ok("group name set", nil)

		case "set_group_description":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.SetGroupDescription(ctx, jid, pStr(p, "description")); err != nil {
				fail(err)
				return
			}
			ok("group description set", nil)

		case "set_group_photo":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			var data []byte
			if mp := pStr(p, "media_path"); mp != "" {
				data, err = os.ReadFile(mp)
				if err != nil {
					fail(err)
					return
				}
			}
			id, err := client.SetGroupPhoto(ctx, jid, data)
			if err != nil {
				fail(err)
				return
			}
			ok("group photo set", map[string]interface{}{"picture_id": id})

		case "set_group_announce":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.SetGroupAnnounce(ctx, jid, pBool(p, "announce")); err != nil {
				fail(err)
				return
			}
			ok("group announce set", nil)

		case "set_group_locked":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.SetGroupLocked(ctx, jid, pBool(p, "locked")); err != nil {
				fail(err)
				return
			}
			ok("group locked set", nil)

		case "set_group_join_approval":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.SetGroupJoinApprovalMode(ctx, jid, pBool(p, "approval_required")); err != nil {
				fail(err)
				return
			}
			ok("group join approval set", nil)

		case "set_group_member_add_mode":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			mode := types.GroupMemberAddModeAdmin
			if pStr(p, "mode") == "all_member_add" {
				mode = types.GroupMemberAddModeAllMember
			}
			if err := client.SetGroupMemberAddMode(ctx, jid, mode); err != nil {
				fail(err)
				return
			}
			ok("group member add mode set", nil)

		case "get_group_requests":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			reqs, err := client.GetGroupRequestParticipants(ctx, jid)
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, rq := range reqs {
				out = append(out, map[string]interface{}{"jid": rq.JID.String(), "requested_at": rq.RequestedAt})
			}
			ok("group requests", out)

		case "update_group_requests":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			parts, err := parseJIDList(pStrList(p, "participants"))
			if err != nil {
				fail(err)
				return
			}
			var action whatsmeow.ParticipantRequestChange
			if pStr(p, "action") == "reject" {
				action = whatsmeow.ParticipantChangeReject
			} else {
				action = whatsmeow.ParticipantChangeApprove
			}
			res, err := client.UpdateGroupRequestParticipants(ctx, jid, parts, action)
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, r := range res {
				out = append(out, map[string]interface{}{"jid": r.JID.String(), "error": r.Error})
			}
			ok("group requests updated", out)

		// ---------- contacts / users ----------
		case "is_on_whatsapp":
			phones := pStrList(p, "phones")
			if len(phones) == 0 && pStr(p, "phone") != "" {
				phones = []string{pStr(p, "phone")}
			}
			res, err := client.IsOnWhatsApp(ctx, phones)
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, r := range res {
				out = append(out, map[string]interface{}{
					"query": r.Query, "is_in": r.IsIn, "jid": r.JID.String(),
					"verified_name": func() string {
						if r.VerifiedName != nil {
							return r.VerifiedName.Details.GetVerifiedName()
						}
						return ""
					}(),
				})
			}
			ok("is on whatsapp", out)

		case "get_user_info":
			jids, err := parseJIDList([]string{pStr(p, "jid")})
			if err != nil {
				fail(err)
				return
			}
			infos, err := client.GetUserInfo(ctx, jids)
			if err != nil {
				fail(err)
				return
			}
			out := map[string]interface{}{}
			for j, info := range infos {
				devs := []string{}
				for _, d := range info.Devices {
					devs = append(devs, d.String())
				}
				vn := ""
				if info.VerifiedName != nil {
					vn = info.VerifiedName.Details.GetVerifiedName()
				}
				out[j.String()] = map[string]interface{}{
					"status": info.Status, "picture_id": info.PictureID,
					"verified_name": vn, "devices": devs, "lid": info.LID.String(),
				}
			}
			ok("user info", out)

		case "get_profile_picture":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			info, err := client.GetProfilePictureInfo(ctx, jid, nil)
			if err != nil {
				fail(err)
				return
			}
			if info == nil {
				ok("no profile picture", nil)
				return
			}
			ok("profile picture", map[string]interface{}{"url": info.URL, "id": info.ID, "type": info.Type, "direct_path": info.DirectPath})

		case "get_business_profile":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			bp, err := client.GetBusinessProfile(ctx, jid)
			if err != nil {
				fail(err)
				return
			}
			if bp == nil {
				ok("no business profile", nil)
				return
			}
			cats := []string{}
			for _, c := range bp.Categories {
				cats = append(cats, c.Name)
			}
			ok("business profile", map[string]interface{}{
				"jid": bp.JID.String(), "address": bp.Address, "email": bp.Email,
				"categories": cats, "timezone": bp.BusinessHoursTimeZone, "options": bp.ProfileOptions,
			})

		case "get_user_devices":
			jids, err := parseJIDList([]string{pStr(p, "jid")})
			if err != nil {
				fail(err)
				return
			}
			devs, err := client.GetUserDevices(ctx, jids)
			if err != nil {
				fail(err)
				return
			}
			out := []string{}
			for _, d := range devs {
				out = append(out, d.String())
			}
			ok("user devices", out)

		case "get_contact_qr_link":
			link, err := client.GetContactQRLink(ctx, pBool(p, "revoke"))
			if err != nil {
				fail(err)
				return
			}
			ok("contact qr link", map[string]interface{}{"link": link})

		case "resolve_contact_qr":
			code := pStr(p, "code")
			if i := strings.LastIndex(code, "/"); i >= 0 {
				code = code[i+1:]
			}
			tgt, err := client.ResolveContactQRLink(ctx, code)
			if err != nil {
				fail(err)
				return
			}
			ok("contact qr target", map[string]interface{}{"jid": tgt.JID.String(), "push_name": tgt.PushName})

		// ---------- status / newsletters ----------
		case "post_status":
			// Text status broadcast to status@broadcast using current status privacy.
			resp, err := client.SendMessage(ctx, types.StatusBroadcastJID, &waProto.Message{Conversation: proto.String(pStr(p, "message"))})
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "status posted", nil, string(resp.ID))

		case "set_profile_status_text":
			txt := pStr(p, "text")
			if err := client.SetStatusMessage(ctx, types.SetStatusInput{Text: &txt}); err != nil {
				fail(err)
				return
			}
			ok("profile status text set", nil)

		case "get_status_privacy":
			list, err := client.GetStatusPrivacy(ctx)
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, sp := range list {
				jids := []string{}
				for _, j := range sp.List {
					jids = append(jids, j.String())
				}
				out = append(out, map[string]interface{}{"type": string(sp.Type), "list": jids, "is_default": sp.IsDefault})
			}
			ok("status privacy", out)

		case "get_newsletter_info":
			var meta *types.NewsletterMetadata
			var err error
			if inv := pStr(p, "invite"); inv != "" {
				meta, err = client.GetNewsletterInfoWithInvite(ctx, inv)
			} else {
				var jid types.JID
				jid, err = parseJID(pStr(p, "jid"))
				if err == nil {
					meta, err = client.GetNewsletterInfo(ctx, jid)
				}
			}
			if err != nil {
				fail(err)
				return
			}
			ok("newsletter info", meta)

		case "follow_newsletter":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.FollowNewsletter(ctx, jid); err != nil {
				fail(err)
				return
			}
			ok("newsletter followed", nil)

		case "unfollow_newsletter":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.UnfollowNewsletter(ctx, jid); err != nil {
				fail(err)
				return
			}
			ok("newsletter unfollowed", nil)

		case "get_subscribed_newsletters":
			list, err := client.GetSubscribedNewsletters(ctx)
			if err != nil {
				fail(err)
				return
			}
			ok("subscribed newsletters", list)

		case "create_newsletter":
			nlParams := whatsmeow.CreateNewsletterParams{
				Name: pStr(p, "name"), Description: pStr(p, "description"),
			}
			if mp := pStr(p, "picture_path"); mp != "" {
				if data, e2 := os.ReadFile(mp); e2 == nil {
					nlParams.Picture = data
				}
			}
			meta, err := client.CreateNewsletter(ctx, nlParams)
			if err != nil {
				fail(err)
				return
			}
			ok("newsletter created", meta)

		case "get_newsletter_messages":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			count := pInt(p, "count")
			if count <= 0 {
				count = 20
			}
			msgs, err := client.GetNewsletterMessages(ctx, jid, &whatsmeow.GetNewsletterMessagesParams{Count: count, Before: types.MessageServerID(pInt(p, "before"))})
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, m := range msgs {
				out = append(out, newsletterMsgData(m))
			}
			ok("newsletter messages", out)

		case "get_newsletter_message_updates":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			count := pInt(p, "count")
			if count <= 0 {
				count = 20
			}
			msgs, err := client.GetNewsletterMessageUpdates(ctx, jid, &whatsmeow.GetNewsletterUpdatesParams{Count: count})
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, m := range msgs {
				out = append(out, newsletterMsgData(m))
			}
			ok("newsletter message updates", out)

		case "newsletter_mark_viewed":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			ids := []types.MessageServerID{}
			for _, s := range pStrList(p, "server_ids") {
				var n int
				fmt.Sscan(s, &n)
				ids = append(ids, types.MessageServerID(n))
			}
			if err := client.NewsletterMarkViewed(ctx, jid, ids); err != nil {
				fail(err)
				return
			}
			ok("newsletter marked viewed", nil)

		case "newsletter_send_reaction":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.NewsletterSendReaction(ctx, jid, types.MessageServerID(pInt(p, "server_id")), pStr(p, "reaction"), types.MessageID(pStr(p, "message_id"))); err != nil {
				fail(err)
				return
			}
			ok("newsletter reaction sent", nil)

		case "newsletter_toggle_mute":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := client.NewsletterToggleMute(ctx, jid, pBool(p, "mute")); err != nil {
				fail(err)
				return
			}
			ok("newsletter mute toggled", nil)

		case "newsletter_subscribe_live_updates":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			dur, err := client.NewsletterSubscribeLiveUpdates(ctx, jid)
			if err != nil {
				fail(err)
				return
			}
			ok("subscribed to live updates", map[string]interface{}{"duration_seconds": dur.Seconds()})

		case "send_newsletter_message":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			resp, err := client.SendMessage(ctx, jid, &waProto.Message{Conversation: proto.String(pStr(p, "message"))})
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "posted to newsletter", map[string]interface{}{"timestamp": resp.Timestamp}, string(resp.ID))

		// ---------- app state (chat organisation) ----------
		case "pin_chat":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := sendAppStateWithSync(ctx, client, appstate.BuildPin(jid, pBool(p, "pin"))); err != nil {
				fail(err)
				return
			}
			ok("chat pin updated", nil)

		case "archive_chat":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := sendAppStateWithSync(ctx, client, appstate.BuildArchive(jid, pBool(p, "archive"), time.Time{}, nil)); err != nil {
				fail(err)
				return
			}
			ok("chat archive updated", nil)

		case "mute_chat":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			dur := time.Duration(pInt(p, "duration_hours")) * time.Hour
			if err := sendAppStateWithSync(ctx, client, appstate.BuildMute(jid, pBool(p, "mute"), dur)); err != nil {
				fail(err)
				return
			}
			ok("chat mute updated", nil)

		case "star_message":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			fromMe := pBool(p, "from_me")
			var sender types.JID
			if s := pStr(p, "sender_jid"); s != "" {
				sender, _ = parseJID(s)
			} else if fromMe && client.Store.ID != nil {
				sender = *client.Store.ID
			} else {
				sender = chat
			}
			if err := sendAppStateWithSync(ctx, client, appstate.BuildStar(chat, sender, types.MessageID(pStr(p, "message_id")), fromMe, pBool(p, "starred"))); err != nil {
				fail(err)
				return
			}
			ok("message star updated", nil)

		case "delete_chat":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := sendAppStateWithSync(ctx, client, appstate.BuildDeleteChat(jid, time.Time{}, nil, false)); err != nil {
				fail(err)
				return
			}
			ok("chat deleted", nil)

		case "set_push_name":
			if err := sendAppStateWithSync(ctx, client, appstate.BuildSettingPushName(pStr(p, "name"))); err != nil {
				fail(err)
				return
			}
			ok("push name updated", nil)

		case "create_label":
			if err := sendAppStateWithSync(ctx, client, appstate.BuildLabelEdit(pStr(p, "label_id"), pStr(p, "name"), int32(pInt(p, "color")), false)); err != nil {
				fail(err)
				return
			}
			ok("label created/edited", nil)

		case "delete_label":
			if err := sendAppStateWithSync(ctx, client, appstate.BuildLabelEdit(pStr(p, "label_id"), "", 0, true)); err != nil {
				fail(err)
				return
			}
			ok("label deleted", nil)

		case "label_chat":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := sendAppStateWithSync(ctx, client, appstate.BuildLabelChat(jid, pStr(p, "label_id"), pBool(p, "labeled"))); err != nil {
				fail(err)
				return
			}
			ok("chat label updated", nil)

		case "label_message":
			jid, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			if err := sendAppStateWithSync(ctx, client, appstate.BuildLabelMessage(jid, pStr(p, "label_id"), pStr(p, "message_id"), pBool(p, "labeled"))); err != nil {
				fail(err)
				return
			}
			ok("message label updated", nil)

		// ---------- message extras ----------
		case "vote_in_poll":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			creator, _ := parseJID(pStr(p, "poll_creator_jid"))
			info := &types.MessageInfo{
				MessageSource: types.MessageSource{Chat: chat, Sender: creator, IsFromMe: pBool(p, "poll_from_me")},
				ID:            types.MessageID(pStr(p, "message_id")),
				Timestamp:     time.Now(),
			}
			voteMsg, err := client.BuildPollVote(ctx, info, pStrList(p, "options"))
			if err != nil {
				fail(err)
				return
			}
			resp, err := client.SendMessage(ctx, chat, voteMsg)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "poll vote sent", nil, string(resp.ID))

		case "send_location":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			lat := pFloat(p, "latitude")
			lng := pFloat(p, "longitude")
			msg := &waProto.Message{LocationMessage: &waProto.LocationMessage{
				DegreesLatitude: &lat, DegreesLongitude: &lng,
				Name: proto.String(pStr(p, "name")), Address: proto.String(pStr(p, "address")),
			}}
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "location sent", nil, string(resp.ID))

		case "send_contact":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			msg := &waProto.Message{ContactMessage: &waProto.ContactMessage{
				DisplayName: proto.String(pStr(p, "display_name")), Vcard: proto.String(pStr(p, "vcard")),
			}}
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "contact sent", nil, string(resp.ID))

		case "pin_message":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			var sender types.JID
			if s := pStr(p, "sender_jid"); s != "" {
				sender, _ = parseJID(s)
			} else if pBool(p, "from_me") && client.Store.ID != nil {
				sender = *client.Store.ID
			} else {
				sender = chat
			}
			pinType := waProto.PinInChatMessage_PIN_FOR_ALL
			if !pBoolDefault(p, "pin", true) {
				pinType = waProto.PinInChatMessage_UNPIN_FOR_ALL
			}
			key := &waProto.MessageKey{
				RemoteJID: proto.String(chat.String()),
				FromMe:    proto.Bool(pBool(p, "from_me")),
				ID:        proto.String(pStr(p, "message_id")),
			}
			if chat.Server == types.GroupServer && !pBool(p, "from_me") {
				key.Participant = proto.String(sender.String())
			}
			nowMS := time.Now().UnixMilli()
			msg := &waProto.Message{PinInChatMessage: &waProto.PinInChatMessage{
				Key: key, Type: &pinType, SenderTimestampMS: &nowMS,
			}}
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "message pin updated", nil, string(resp.ID))

		case "send_event":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			ev := &waProto.EventMessage{
				Name: proto.String(pStr(p, "name")), Description: proto.String(pStr(p, "description")),
				StartTime: proto.Int64(int64(pInt(p, "start_time"))),
			}
			if et := pInt(p, "end_time"); et > 0 {
				ev.EndTime = proto.Int64(int64(et))
			}
			if ln := pStr(p, "location_name"); ln != "" {
				ev.Location = &waProto.LocationMessage{Name: proto.String(ln)}
			}
			evMsg := &waProto.Message{
				EventMessage:       ev,
				MessageContextInfo: &waProto.MessageContextInfo{MessageSecret: randomSecret32()},
			}
			resp, err := client.SendMessage(ctx, chat, evMsg)
			if err != nil {
				fail(err)
				return
			}
			storeOutgoingMessage(client, messageStore, chat, string(resp.ID), resp.Timestamp, evMsg, extractTextContent(evMsg), "")
			writeAction(w, true, "event sent", nil, string(resp.ID))

		case "get_event_responses":
			eventID := pStr(p, "event_id")
			chatStr := ""
			if c := pStr(p, "chat_jid"); c != "" {
				if parsed, perr := parseJID(c); perr == nil {
					chatStr = parsed.ToNonAD().String()
				} else {
					chatStr = c
				}
			}
			res, err := messageStore.GetEventResponses(eventID, chatStr)
			if err != nil {
				fail(err)
				return
			}
			ok("event responses", res)

		case "send_comment":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			targetID := pStr(p, "message_id")
			text := pStr(p, "message")
			var rootSender types.JID
			fromMe := pBool(p, "from_me")
			if s := pStr(p, "sender_jid"); s != "" {
				rootSender, err = parseJID(s)
				if err != nil {
					fail(err)
					return
				}
			} else {
				// Look up original author and is_from_me from messages.db when omitted
				var storedSender string
				var storedFromMe bool
				if qerr := messageStore.db.QueryRow(
					"SELECT coalesce(sender,''), coalesce(is_from_me,0) FROM messages WHERE id = ? AND chat_jid = ?",
					targetID, chat.ToNonAD().String(),
				).Scan(&storedSender, &storedFromMe); qerr == nil {
					fromMe = storedFromMe
					if storedSender != "" {
						rootSender, _ = parseJID(storedSender)
					}
				}
			}
			if rootSender.IsEmpty() && fromMe && client.Store.ID != nil {
				rootSender = client.Store.ID.ToNonAD()
			}
			rootInfo := &types.MessageInfo{
				MessageSource: types.MessageSource{
					Chat:     chat,
					Sender:   rootSender,
					IsFromMe: fromMe,
					IsGroup:  chat.Server == types.GroupServer,
				},
				ID: types.MessageID(targetID),
			}
			innerComment := &waProto.Message{Conversation: proto.String(text)}
			encMsg, err := client.EncryptComment(ctx, rootInfo, innerComment)
			if err != nil {
				fail(err)
				return
			}
			resp, err := client.SendMessage(ctx, chat, encMsg)
			if err != nil {
				fail(err)
				return
			}
			storeOutgoingMessage(client, messageStore, chat, string(resp.ID), resp.Timestamp, innerComment, text, "")
			_ = messageStore.StoreQuote(string(resp.ID), chat.ToNonAD().String(), targetID, rootSender.ToNonAD().String(), "")
			writeAction(w, true, "comment sent", nil, string(resp.ID))

		case "send_sticker":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			mediaPath := pStr(p, "media_path")
			data, isAnimated, err := prepareStickerBytes(mediaPath)
			if err != nil {
				fail(err)
				return
			}
			up, err := client.Upload(ctx, data, whatsmeow.MediaImage)
			if err != nil {
				fail(err)
				return
			}
			stickerMsg := &waProto.StickerMessage{
				URL: &up.URL, FileSHA256: up.FileSHA256, FileEncSHA256: up.FileEncSHA256,
				MediaKey: up.MediaKey, Mimetype: proto.String("image/webp"),
				DirectPath: &up.DirectPath, FileLength: &up.FileLength,
				IsAnimated: proto.Bool(isAnimated),
			}
			audioPath := pStr(p, "audio_path")
			var msg *waProto.Message
			var captionHint string
			if audioPath != "" {
				audioBytes, audioMime, audioSecs, waveform, aerr := prepareStickerAudioBytes(audioPath)
				if aerr != nil {
					fail(fmt.Errorf("failed to prepare sticker audio: %w", aerr))
					return
				}
				audUp, aerr := client.Upload(ctx, audioBytes, whatsmeow.MediaAudio)
				if aerr != nil {
					fail(fmt.Errorf("failed to upload sticker audio: %w", aerr))
					return
				}
				stickerMsg.Audio = &waE2E.StickerMessage_AudioMessage{
					AudioMessage: &waProto.AudioMessage{
						URL: &audUp.URL, DirectPath: &audUp.DirectPath,
						MediaKey: audUp.MediaKey, FileSHA256: audUp.FileSHA256,
						FileEncSHA256: audUp.FileEncSHA256, FileLength: &audUp.FileLength,
						Mimetype: proto.String(audioMime), Seconds: proto.Uint32(audioSecs),
						PTT: proto.Bool(false), Waveform: waveform,
					},
				}
				msg = &waProto.Message{
					AudioStickerMessage: &waProto.FutureProofMessage{
						Message: &waProto.Message{StickerMessage: stickerMsg},
					},
				}
				captionHint = fmt.Sprintf("[audio sticker %ds]", audioSecs)
			} else {
				msg = &waProto.Message{StickerMessage: stickerMsg}
			}
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			storeOutgoingMessage(client, messageStore, chat, string(resp.ID), resp.Timestamp, msg, captionHint, replaceFileExt(filepath.Base(mediaPath), ".webp"))
			label := "sticker sent"
			if audioPath != "" {
				label = "audio sticker sent"
			}
			writeAction(w, true, label, map[string]interface{}{"animated": isAnimated, "has_audio": audioPath != ""}, string(resp.ID))

		case "send_view_once":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			mediaPath := pStr(p, "media_path")
			data, err := os.ReadFile(mediaPath)
			if err != nil {
				fail(err)
				return
			}
			isVideo, mimeType := detectImageOrVideoMime(mediaPath)
			caption := pStr(p, "caption")
			var msg *waProto.Message
			if isVideo {
				up, err := client.Upload(ctx, data, whatsmeow.MediaVideo)
				if err != nil {
					fail(err)
					return
				}
				msg = &waProto.Message{VideoMessage: &waProto.VideoMessage{
					Caption: proto.String(caption), Mimetype: proto.String(mimeType),
					URL: &up.URL, FileSHA256: up.FileSHA256, FileEncSHA256: up.FileEncSHA256,
					MediaKey: up.MediaKey, DirectPath: &up.DirectPath, FileLength: &up.FileLength,
					ViewOnce: proto.Bool(true),
				}}
			} else {
				up, err := client.Upload(ctx, data, whatsmeow.MediaImage)
				if err != nil {
					fail(err)
					return
				}
				msg = &waProto.Message{ImageMessage: &waProto.ImageMessage{
					Caption: proto.String(caption), Mimetype: proto.String(mimeType),
					URL: &up.URL, FileSHA256: up.FileSHA256, FileEncSHA256: up.FileEncSHA256,
					MediaKey: up.MediaKey, DirectPath: &up.DirectPath, FileLength: &up.FileLength,
					ViewOnce: proto.Bool(true),
				}}
			}
			resp, err := client.SendMessage(ctx, chat, msg)
			if err != nil {
				fail(err)
				return
			}
			storeOutgoingMessage(client, messageStore, chat, string(resp.ID), resp.Timestamp, msg, caption, filepath.Base(mediaPath))
			writeAction(w, true, "view-once media sent", nil, string(resp.ID))

		case "post_status_media":
			mediaPath := pStr(p, "media_path")
			data, err := os.ReadFile(mediaPath)
			if err != nil {
				fail(err)
				return
			}
			isVideo, mimeType := detectImageOrVideoMime(mediaPath)
			caption := pStr(p, "caption")
			var msg *waProto.Message
			if isVideo {
				up, err := client.Upload(ctx, data, whatsmeow.MediaVideo)
				if err != nil {
					fail(err)
					return
				}
				msg = &waProto.Message{VideoMessage: &waProto.VideoMessage{
					Caption: proto.String(caption), Mimetype: proto.String(mimeType),
					URL: &up.URL, FileSHA256: up.FileSHA256, FileEncSHA256: up.FileEncSHA256,
					MediaKey: up.MediaKey, DirectPath: &up.DirectPath, FileLength: &up.FileLength,
				}}
			} else {
				up, err := client.Upload(ctx, data, whatsmeow.MediaImage)
				if err != nil {
					fail(err)
					return
				}
				msg = &waProto.Message{ImageMessage: &waProto.ImageMessage{
					Caption: proto.String(caption), Mimetype: proto.String(mimeType),
					URL: &up.URL, FileSHA256: up.FileSHA256, FileEncSHA256: up.FileEncSHA256,
					MediaKey: up.MediaKey, DirectPath: &up.DirectPath, FileLength: &up.FileLength,
				}}
			}
			resp, err := client.SendMessage(ctx, types.StatusBroadcastJID, msg)
			if err != nil {
				fail(err)
				return
			}
			writeAction(w, true, "status media posted", nil, string(resp.ID))

		// ---------- calls / business / misc ----------
		case "reject_call":
			caller, err := parseJID(pStr(p, "caller_jid"))
			if err != nil {
				fail(err)
				return
			}
			if call, cerr := sess.Calls.get(pStr(p, "call_id")); cerr == nil {
				err = call.Reject()
			} else {
				err = client.RejectCall(ctx, caller, pStr(p, "call_id"))
			}
			if err != nil {
				fail(err)
				return
			}
			ok("call rejected", nil)

		case "place_call":
			id, err := sess.Calls.place(ctx, pStr(p, "recipient"), pBool(p, "voice_ai"), pStr(p, "instructions"))
			if err != nil {
				fail(err)
				return
			}
			data := map[string]interface{}{"call_id": id}
			if pBool(p, "voice_ai") {
				data["next_step"] = "Follow the call now with wait_call(call_id): the voice AI may need your help while the person is on the line."
			}
			ok("calling", data)

		case "wait_call":
			data, err := sess.Calls.wait(pStr(p, "call_id"), 25*time.Second)
			if err != nil {
				fail(err)
				return
			}
			ok("call", data)

		case "answer_question":
			call, err := sess.Calls.get(pStr(p, "call_id"))
			if err != nil {
				fail(err)
				return
			}
			voice := call.voice.Load()
			if voice == nil {
				fail(fmt.Errorf("the voice AI is not in this call"))
				return
			}
			if err := voice.answer(pStr(p, "question_id"), pStr(p, "answer")); err != nil {
				fail(err)
				return
			}
			ok("answer delivered", map[string]interface{}{"next_step": "Call wait_call again."})

		case "tell_call":
			call, err := sess.Calls.get(pStr(p, "call_id"))
			if err != nil {
				fail(err)
				return
			}
			voice, message := call.voice.Load(), strings.TrimSpace(pStr(p, "message"))
			if voice == nil {
				fail(fmt.Errorf("the voice AI is not in this call"))
				return
			}
			if message == "" {
				fail(fmt.Errorf("message is required"))
				return
			}
			if err := voice.tell(message); err != nil {
				fail(err)
				return
			}
			ok("message delivered", map[string]interface{}{"next_step": "Call wait_call again."})

		case "set_auto_answer":
			numbers := pStrList(p, "numbers")
			if err := setAutoAnswer(sess.Dir, numbers, pInt(p, "after_seconds"), pStr(p, "instructions"), pBool(p, "with_chat")); err != nil {
				fail(err)
				return
			}
			ok("auto answer saved", map[string]interface{}{"enabled": len(numbers) > 0, "numbers": numbers, "after_seconds": pInt(p, "after_seconds"), "with_chat": pBool(p, "with_chat")})

		case "set_call_message":
			chat, err := parseJID(strings.TrimPrefix(strings.TrimSpace(pStr(p, "chat_jid")), "+"))
			if err == nil && (chat.User == "" || onlyDigits(chat.User) != chat.User || (chat.Server != types.DefaultUserServer && chat.Server != types.HiddenUserServer)) {
				err = fmt.Errorf("chat_jid must be one person, not a group")
			}
			message, hours := pStr(p, "message"), pInt(p, "hours")
			if hours == 0 {
				hours = 24
			}
			if err == nil && message != "" {
				_, err = readVoiceConfig(sess.Dir) // without a voice AI nobody would give the message
			}
			if err == nil && (hours < 1 || hours > 720) {
				err = fmt.Errorf("hours must be between 1 and 720")
			}
			if err == nil {
				err = sess.Store.setCallMessage(chat.ToNonAD().String(), message, time.Duration(hours)*time.Hour)
			}
			if err != nil {
				fail(err)
				return
			}
			ok("call message saved", map[string]interface{}{"chat_jid": chat.ToNonAD().String(), "active": message != "",
				"expires": time.Now().Add(time.Duration(hours) * time.Hour).Format(time.RFC3339)})

		case "list_calls":
			ok("calls", sess.Calls.list())

		case "answer_call", "hangup_call", "play_call_audio":
			call, err := sess.Calls.get(pStr(p, "call_id"))
			if err != nil {
				fail(err)
				return
			}
			msg := "call answered"
			switch req.Action {
			case "answer_call":
				if call.direction != "incoming" || call.State() != meowcaller.CallPhaseRinging {
					err = fmt.Errorf("this call is not waiting for an answer")
				} else if pBool(p, "voice_ai") {
					err = sess.Calls.answerWithVoice(ctx, call, pStr(p, "instructions"), true)
				} else {
					err = call.Answer()
				}
			case "hangup_call":
				msg, err = "call ended", call.Hangup()
			case "play_call_audio":
				msg = "audio queued"
				var pcm []byte
				if pcm, err = callPCM(pStr(p, "audio_path")); err == nil {
					err = call.audio.say(pcm)
				}
			}
			if err != nil {
				fail(err)
				return
			}
			ok(msg, map[string]interface{}{"call_id": call.ID()})

		case "get_order_details":
			od, err := client.GetOrderDetails(ctx, pStr(p, "order_id"), pStr(p, "token"))
			if err != nil {
				fail(err)
				return
			}
			ok("order details", od)

		case "resolve_business_message_link":
			tgt, err := client.ResolveBusinessMessageLink(ctx, pStr(p, "code"))
			if err != nil {
				fail(err)
				return
			}
			ok("business message link target", tgt)

		case "get_bot_list":
			bots, err := client.GetBotListV2(ctx)
			if err != nil {
				fail(err)
				return
			}
			profiles, err := client.GetBotProfiles(ctx, bots)
			if err != nil {
				ok("bot list (profiles failed)", bots)
				return
			}
			ok("bot profiles", profiles)

		case "fetch_sticker_pack":
			pack, err := client.FetchStickerPack(ctx, pStr(p, "pack_id"))
			if err != nil {
				fail(err)
				return
			}
			ok("sticker pack", pack)

		case "update_newsletter":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			meta, err := updateNewsletter(ctx, client, jid, updateNewsletterParams{
				Name: pStr(p, "name"), Description: pStr(p, "description"),
			})
			if err != nil {
				fail(err)
				return
			}
			ok("newsletter updated", meta)

		case "get_newsletter_subscribers":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			raw, err := getNewsletterSubscribers(ctx, client, jid, pInt(p, "count"))
			if err != nil {
				fail(err)
				return
			}
			var v interface{}
			_ = json.Unmarshal(raw, &v)
			ok("newsletter subscribers", v)

		case "get_recommended_newsletters":
			raw, err := getRecommendedNewsletters(ctx, client, pStrList(p, "country_codes"), pInt(p, "limit"))
			if err != nil {
				fail(err)
				return
			}
			var v interface{}
			_ = json.Unmarshal(raw, &v)
			ok("recommended newsletters", v)

		case "set_profile_photo":
			if client.Store.ID == nil {
				fail(fmt.Errorf("not logged in"))
				return
			}
			var data []byte
			if !pBool(p, "remove") {
				var err error
				data, err = os.ReadFile(pStr(p, "media_path"))
				if err != nil {
					fail(err)
					return
				}
			}
			id, err := client.SetGroupPhoto(ctx, *client.Store.ID, data)
			if err != nil {
				fail(err)
				return
			}
			ok("profile photo updated", map[string]interface{}{"picture_id": id})

		// ---------- privacy / blocklist / disappearing ----------
		case "get_privacy_settings":
			s, err := client.TryFetchPrivacySettings(ctx, true)
			if err != nil {
				fail(err)
				return
			}
			ok("privacy settings", map[string]interface{}{
				"group_add": string(s.GroupAdd), "last_seen": string(s.LastSeen),
				"status": string(s.Status), "profile": string(s.Profile),
				"read_receipts": string(s.ReadReceipts), "online": string(s.Online),
				"call_add": string(s.CallAdd), "messages": string(s.Messages),
			})

		case "set_privacy_setting":
			name := types.PrivacySettingType(pStr(p, "name"))
			value := types.PrivacySetting(pStr(p, "value"))
			s, err := client.SetPrivacySetting(ctx, name, value)
			if err != nil {
				fail(err)
				return
			}
			ok("privacy setting updated", map[string]interface{}{
				"group_add": string(s.GroupAdd), "last_seen": string(s.LastSeen),
				"status": string(s.Status), "profile": string(s.Profile),
				"read_receipts": string(s.ReadReceipts),
			})

		case "get_blocklist":
			bl, err := client.GetBlocklist(ctx, "")
			if err != nil {
				fail(err)
				return
			}
			out := []map[string]interface{}{}
			for _, it := range bl.Items {
				out = append(out, map[string]interface{}{"lid": it.LID.String(), "pn": it.PN.String(), "active": it.Active})
			}
			ok("blocklist", map[string]interface{}{"dhash": bl.DHash, "items": out})

		case "update_blocklist":
			jid, err := parseJID(pStr(p, "jid"))
			if err != nil {
				fail(err)
				return
			}
			bl, err := client.GetBlocklist(ctx, "")
			if err != nil {
				fail(err)
				return
			}
			action := events.BlocklistChangeActionBlock
			if pStr(p, "action") == "unblock" {
				action = events.BlocklistChangeActionUnblock
			}
			newBl, err := client.UpdateBlocklist(ctx, jid, action, bl.DHash)
			if err != nil {
				fail(err)
				return
			}
			if newBl == nil {
				// UpdateBlocklist returns nil when it only refreshed internally;
				// re-read the current list for the response.
				newBl, err = client.GetBlocklist(ctx, "")
				if err != nil {
					fail(err)
					return
				}
			}
			out := []map[string]interface{}{}
			for _, it := range newBl.Items {
				out = append(out, map[string]interface{}{"lid": it.LID.String(), "pn": it.PN.String(), "active": it.Active})
			}
			ok("blocklist updated", map[string]interface{}{"dhash": newBl.DHash, "items": out})

		case "set_disappearing_timer":
			chat, err := parseJID(pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			dur := time.Duration(pInt(p, "seconds")) * time.Second
			if err := client.SetDisappearingTimer(ctx, chat, dur, time.Now()); err != nil {
				fail(err)
				return
			}
			ok("disappearing timer set", nil)

		case "set_default_disappearing_timer":
			dur := time.Duration(pInt(p, "seconds")) * time.Second
			if err := client.SetDefaultDisappearingTimer(ctx, dur); err != nil {
				fail(err)
				return
			}
			ok("default disappearing timer set", nil)

		case "get_recent_events":
			limit := pInt(p, "limit")
			if limit <= 0 {
				limit = 50
			}
			rows, err := recentEvents(messageStore.Path("events.jsonl"), min(limit, 100), pStr(p, "type"), pStr(p, "chat_jid"))
			if err != nil {
				fail(err)
				return
			}
			ok("recent events", rows)

		default:
			writeAction(w, false, fmt.Sprintf("unknown action: %s", req.Action), nil, "")
		}
	})
}

func sendAppStateWithSync(ctx context.Context, client *whatsmeow.Client, patch appstate.PatchInfo) error {
	err := client.SendAppState(ctx, patch)
	if err != nil {
		_ = client.FetchAppState(ctx, patch.Type, true, false)
		err = client.SendAppState(ctx, patch)
	}
	return err
}

func newsletterMsgData(m *types.NewsletterMessage) map[string]interface{} {
	text := ""
	media := ""
	if m.Message != nil {
		switch {
		case m.Message.Conversation != nil:
			text = m.Message.GetConversation()
		case m.Message.ExtendedTextMessage != nil:
			text = m.Message.ExtendedTextMessage.GetText()
		case m.Message.ImageMessage != nil:
			media = "image"
			text = m.Message.ImageMessage.GetCaption()
		case m.Message.VideoMessage != nil:
			media = "video"
			text = m.Message.VideoMessage.GetCaption()
		case m.Message.DocumentMessage != nil:
			media = "document"
			text = m.Message.DocumentMessage.GetCaption()
		case m.Message.AudioMessage != nil:
			media = "audio"
		}
	}
	return map[string]interface{}{
		"server_id": int(m.MessageServerID), "message_id": string(m.MessageID),
		"type": m.Type, "timestamp": m.Timestamp, "text": text, "media": media,
		"views_count": m.ViewsCount, "forwards_count": m.ForwardsCount,
		"reaction_counts": m.ReactionCounts,
	}
}
