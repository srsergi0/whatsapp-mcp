package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	neturl "net/url"
	"os"
	"strings"
	"time"

	"github.com/polymorfa/hypermeow"
	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/proto/waE2E"
	"github.com/polymorfa/hypermeow/types/events"
	waLog "github.com/polymorfa/hypermeow/util/log"
	"google.golang.org/protobuf/proto"
)

var activeProxyDisplay string

// normalizeProxyURL validates and normalizes proxy URLs (http, https, socks5, socks5h)
// and returns a password-redacted string safe for logging/status reporting.
func normalizeProxyURL(raw string) (normalized string, redacted string, err error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", nil
	}
	parsed, err := neturl.Parse(raw)
	if err != nil {
		return "", "", fmt.Errorf("invalid WHATSAPP_PROXY URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "http", "https", "socks5":
		parsed.Scheme = scheme
	case "socks5h":
		// whatsmeow.SetProxyAddress expects "socks5"; golang.org/x/net/proxy resolves hostnames through SOCKS5.
		parsed.Scheme = "socks5"
	default:
		return "", "", fmt.Errorf("unsupported proxy scheme %q (expected http, https, socks5, or socks5h)", parsed.Scheme)
	}
	if parsed.Host == "" {
		return "", "", fmt.Errorf("proxy URL missing host: %q", raw)
	}
	normalized = parsed.String()
	redactedURL := *parsed
	if redactedURL.User != nil {
		redactedURL.User = neturl.User(redactedURL.User.Username())
	}
	return normalized, redactedURL.String(), nil
}

// configureClientProxy applies WHATSAPP_PROXY (http/https/socks5/socks5h) to the whatsmeow client before Connect().
func configureClientProxy(client *whatsmeow.Client, logger waLog.Logger) string {
	raw := strings.TrimSpace(os.Getenv("WHATSAPP_PROXY"))
	if raw == "" || client == nil {
		activeProxyDisplay = ""
		return ""
	}
	normalized, redacted, err := normalizeProxyURL(raw)
	if err != nil {
		if logger != nil {
			logger.Warnf("Ignoring WHATSAPP_PROXY: %v", err)
		}
		activeProxyDisplay = ""
		return ""
	}
	opts := whatsmeow.SetProxyOptions{
		NoMedia:   os.Getenv("WHATSAPP_PROXY_NO_MEDIA") == "1",
		OnlyLogin: os.Getenv("WHATSAPP_PROXY_ONLY_LOGIN") == "1",
	}
	if err := client.SetProxyAddress(normalized, opts); err != nil {
		if logger != nil {
			logger.Warnf("Failed to configure WHATSAPP_PROXY (%s): %v", redacted, err)
		}
		activeProxyDisplay = ""
		return ""
	}
	activeProxyDisplay = redacted
	if logger != nil {
		logger.Infof("Configured WhatsApp proxy: %s (no_media=%v, only_login=%v)", redacted, opts.NoMedia, opts.OnlyLogin)
	}
	return redacted
}

func randomSecret32() []byte {
	buf := make([]byte, 32)
	_, _ = rand.Read(buf)
	return buf
}

// initInteractionTables creates companion tables for reactions, quotes, and event RSVPs.
func initInteractionTables(db *sql.DB) error {
	_, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS reactions (
			message_id TEXT,
			chat_jid TEXT,
			sender TEXT,
			emoji TEXT,
			timestamp TIMESTAMP,
			PRIMARY KEY (message_id, chat_jid, sender)
		);
		CREATE INDEX IF NOT EXISTS reactions_chat_msg ON reactions(chat_jid, message_id);

		CREATE TABLE IF NOT EXISTS message_quotes (
			message_id TEXT,
			chat_jid TEXT,
			quoted_id TEXT,
			quoted_sender TEXT,
			quoted_text TEXT,
			PRIMARY KEY (message_id, chat_jid)
		);

		CREATE TABLE IF NOT EXISTS event_responses (
			event_id TEXT,
			chat_jid TEXT,
			sender TEXT,
			response TEXT,
			extra_guests INTEGER,
			timestamp TIMESTAMP,
			PRIMARY KEY (event_id, chat_jid, sender)
		);
		CREATE INDEX IF NOT EXISTS event_responses_event ON event_responses(event_id, chat_jid);
	`)
	return err
}

// StoreReaction upserts a reaction emoji, or removes it when emoji is empty.
func (store *MessageStore) StoreReaction(messageID, chatJID, sender, emoji string, ts time.Time) error {
	if store == nil || messageID == "" || chatJID == "" || sender == "" {
		return nil
	}
	emoji = strings.TrimSpace(emoji)
	if emoji == "" {
		_, err := store.db.Exec(
			"DELETE FROM reactions WHERE message_id = ? AND chat_jid = ? AND sender = ?",
			messageID, chatJID, sender,
		)
		return err
	}
	if ts.IsZero() {
		ts = time.Now()
	}
	_, err := store.db.Exec(
		`INSERT INTO reactions (message_id, chat_jid, sender, emoji, timestamp) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(message_id, chat_jid, sender) DO UPDATE SET emoji = excluded.emoji, timestamp = excluded.timestamp`,
		messageID, chatJID, sender, emoji, ts,
	)
	return err
}

// StoreQuote saves the quoted parent reference for a reply or community comment.
func (store *MessageStore) StoreQuote(messageID, chatJID, quotedID, quotedSender, quotedText string) error {
	if store == nil || messageID == "" || chatJID == "" || quotedID == "" {
		return nil
	}
	_, err := store.db.Exec(
		`INSERT OR REPLACE INTO message_quotes (message_id, chat_jid, quoted_id, quoted_sender, quoted_text)
		VALUES (?, ?, ?, ?, ?)`,
		messageID, chatJID, quotedID, quotedSender, quotedText,
	)
	return err
}

// StoreEventResponse saves or updates a participant's RSVP to a WhatsApp group event.
func (store *MessageStore) StoreEventResponse(eventID, chatJID, sender, response string, extraGuests int32, ts time.Time) error {
	if store == nil || eventID == "" || chatJID == "" || sender == "" {
		return nil
	}
	if ts.IsZero() {
		ts = time.Now()
	}
	_, err := store.db.Exec(
		`INSERT INTO event_responses (event_id, chat_jid, sender, response, extra_guests, timestamp) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(event_id, chat_jid, sender) DO UPDATE SET
			response = excluded.response,
			extra_guests = excluded.extra_guests,
			timestamp = excluded.timestamp`,
		eventID, chatJID, sender, response, extraGuests, ts,
	)
	return err
}

// GetEventResponses aggregates RSVPs for a WhatsApp event ID.
func (store *MessageStore) GetEventResponses(eventID, chatJID string) (map[string]interface{}, error) {
	if store == nil || eventID == "" {
		return nil, fmt.Errorf("event_id is required")
	}
	query := "SELECT chat_jid, sender, response, extra_guests, timestamp FROM event_responses WHERE event_id = ?"
	args := []interface{}{eventID}
	if chatJID != "" {
		query += " AND chat_jid = ?"
		args = append(args, chatJID)
	}
	query += " ORDER BY timestamp DESC"

	rows, err := store.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	counts := map[string]int{"GOING": 0, "NOT_GOING": 0, "MAYBE": 0, "UNKNOWN": 0}
	totalExtraGuests := 0
	responses := []map[string]interface{}{}
	resolvedChat := chatJID

	for rows.Next() {
		var cJID, sender, resp string
		var extra int
		var ts time.Time
		if err := rows.Scan(&cJID, &sender, &resp, &extra, &ts); err != nil {
			continue
		}
		if resolvedChat == "" {
			resolvedChat = cJID
		}
		key := strings.ToUpper(strings.TrimSpace(resp))
		if _, ok := counts[key]; !ok {
			key = "UNKNOWN"
		}
		counts[key]++
		if key == "GOING" && extra > 0 {
			totalExtraGuests += extra
		}
		responses = append(responses, map[string]interface{}{
			"sender":       sender,
			"response":     key,
			"extra_guests": extra,
			"ts":           ts.Format(time.RFC3339),
		})
	}

	return map[string]interface{}{
		"event_id":           eventID,
		"chat_jid":           resolvedChat,
		"counts":             counts,
		"total_extra_guests": totalExtraGuests,
		"responses":          responses,
	}, nil
}

// extractContextInfo returns the ContextInfo from any message type that carries reply/mention metadata.
func extractContextInfo(msg *waProto.Message) *waProto.ContextInfo {
	msg = unwrapMessage(msg)
	if msg == nil {
		return nil
	}
	switch {
	case msg.GetExtendedTextMessage() != nil:
		return msg.GetExtendedTextMessage().GetContextInfo()
	case msg.GetImageMessage() != nil:
		return msg.GetImageMessage().GetContextInfo()
	case msg.GetVideoMessage() != nil:
		return msg.GetVideoMessage().GetContextInfo()
	case msg.GetAudioMessage() != nil:
		return msg.GetAudioMessage().GetContextInfo()
	case msg.GetDocumentMessage() != nil:
		return msg.GetDocumentMessage().GetContextInfo()
	case msg.GetStickerMessage() != nil:
		return msg.GetStickerMessage().GetContextInfo()
	case msg.GetLocationMessage() != nil:
		return msg.GetLocationMessage().GetContextInfo()
	case msg.GetLiveLocationMessage() != nil:
		return msg.GetLiveLocationMessage().GetContextInfo()
	case msg.GetContactMessage() != nil:
		return msg.GetContactMessage().GetContextInfo()
	case msg.GetContactsArrayMessage() != nil:
		return msg.GetContactsArrayMessage().GetContextInfo()
	default:
		return nil
	}
}

// extractQuoteInfo extracts the quoted message ID, author, and preview text from a message's ContextInfo.
func extractQuoteInfo(msg *waProto.Message) (quotedID, quotedSender, quotedText string, ok bool) {
	ci := extractContextInfo(msg)
	if ci == nil {
		return "", "", "", false
	}
	quotedID = strings.TrimSpace(ci.GetStanzaID())
	if quotedID == "" {
		return "", "", "", false
	}
	quotedSender = strings.TrimSpace(ci.GetParticipant())
	if qm := ci.GetQuotedMessage(); qm != nil {
		quotedText = extractTextContent(qm)
		if quotedText == "" {
			if mt, fn, _, _, _, _, _ := extractMediaInfo(qm); mt != "" {
				if fn != "" && mt == "document" {
					quotedText = fmt.Sprintf("[doc %s]", fn)
				} else {
					quotedText = fmt.Sprintf("[%s]", mt)
				}
			}
		}
	}
	return quotedID, quotedSender, quotedText, true
}

// handleInteractionEvent processes reactions, encrypted reactions, event RSVPs, secret edits, and community comments.
// Returns true if the event was fully handled and should not also be processed as a plain empty message.
func handleInteractionEvent(client *whatsmeow.Client, messageStore *MessageStore, evt *events.Message, logger waLog.Logger) bool {
	if evt == nil || evt.Message == nil {
		return false
	}
	ctx := context.Background()
	chatJID := evt.Info.Chat.ToNonAD().String()
	sender := evt.Info.Sender.ToNonAD().String()
	ts := evt.Info.Timestamp
	if ts.IsZero() {
		ts = time.Now()
	}

	// 1. Plain ReactionMessage
	if rm := evt.Message.GetReactionMessage(); rm != nil {
		targetID := rm.GetKey().GetID()
		emoji := rm.GetText()
		_ = messageStore.StoreReaction(targetID, chatJID, sender, emoji, ts)
		messageStore.LogEvent("reaction", map[string]interface{}{
			"chat_jid": chatJID, "sender": sender, "target_id": targetID, "emoji": emoji,
		})
		return true
	}

	// 2. Encrypted ReactionMessage (channel/community/encrypted reactions)
	if encReact := evt.Message.GetEncReactionMessage(); encReact != nil {
		targetID := encReact.GetTargetMessageKey().GetID()
		if client != nil {
			if rm, err := client.DecryptReaction(ctx, evt); err == nil && rm != nil {
				emoji := rm.GetText()
				if rm.GetKey().GetID() != "" {
					targetID = rm.GetKey().GetID()
				}
				_ = messageStore.StoreReaction(targetID, chatJID, sender, emoji, ts)
				messageStore.LogEvent("reaction", map[string]interface{}{
					"chat_jid": chatJID, "sender": sender, "target_id": targetID, "emoji": emoji,
				})
			} else if err != nil && logger != nil {
				logger.Warnf("Failed to decrypt reaction for %s: %v", targetID, err)
			}
		}
		return true
	}

	// 3. Encrypted EventResponseMessage (group event RSVPs)
	if encEventResp := evt.Message.GetEncEventResponseMessage(); encEventResp != nil {
		eventID := encEventResp.GetEventCreationMessageKey().GetID()
		if client != nil {
			plaintext, err := client.DangerousInternals().DecryptMsgSecret(
				ctx, evt, whatsmeow.EncSecretEventResponse, encEventResp, encEventResp.GetEventCreationMessageKey(),
			)
			if err == nil {
				var evResp waE2E.EventResponseMessage
				if uerr := proto.Unmarshal(plaintext, &evResp); uerr == nil {
					respStr := evResp.GetResponse().String()
					extra := evResp.GetExtraGuestCount()
					_ = messageStore.StoreEventResponse(eventID, chatJID, sender, respStr, extra, ts)
					messageStore.LogEvent("event_response", map[string]interface{}{
						"chat_jid": chatJID, "event_id": eventID, "sender": sender,
						"response": respStr, "extra_guests": extra,
					})
				} else if logger != nil {
					logger.Warnf("Failed to decode EventResponseMessage for %s: %v", eventID, uerr)
				}
			} else if logger != nil {
				logger.Warnf("Failed to decrypt EventResponseMessage for %s: %v", eventID, err)
			}
		}
		return true
	}

	// 4. SecretEncryptedMessage (EVENT_EDIT, MESSAGE_EDIT, POLL_EDIT, POLL_ADD_OPTION)
	if sec := evt.Message.GetSecretEncryptedMessage(); sec != nil {
		targetID := sec.GetTargetMessageKey().GetID()
		if client != nil {
			if dec, err := client.DecryptSecretEncryptedMessage(ctx, evt); err == nil && dec != nil {
				if updated := extractTextContent(dec); updated != "" && targetID != "" {
					_ = messageStore.UpdateMessageContent(targetID, chatJID, updated)
				}
				messageStore.LogEvent("secret_update", map[string]interface{}{
					"chat_jid": chatJID, "target_id": targetID, "sender": sender,
					"type": sec.GetSecretEncType().String(),
				})
			} else if err != nil && logger != nil {
				logger.Warnf("Failed to decrypt SecretEncryptedMessage (%s) for %s: %v", sec.GetSecretEncType().String(), targetID, err)
			}
		}
		return true
	}

	// 5. Encrypted Community Comment (EncCommentMessage)
	if encComment := evt.Message.GetEncCommentMessage(); encComment != nil {
		targetID := encComment.GetTargetMessageKey().GetID()
		targetSender := encComment.GetTargetMessageKey().GetParticipant()
		if client != nil {
			if dec, err := client.DecryptComment(ctx, evt); err == nil && dec != nil {
				storeCommentMessage(client, messageStore, evt, dec, targetID, targetSender, logger)
			} else if err != nil && logger != nil {
				logger.Warnf("Failed to decrypt community comment for %s: %v", targetID, err)
			}
		}
		return true
	}

	// 6. Plain Community Comment (CommentMessage)
	if cm := evt.Message.GetCommentMessage(); cm != nil && cm.GetMessage() != nil {
		targetID := cm.GetTargetMessageKey().GetID()
		targetSender := cm.GetTargetMessageKey().GetParticipant()
		storeCommentMessage(client, messageStore, evt, cm.GetMessage(), targetID, targetSender, logger)
		return true
	}

	return false
}

func storeCommentMessage(client *whatsmeow.Client, messageStore *MessageStore, evt *events.Message, inner *waProto.Message, targetID, targetSender string, logger waLog.Logger) {
	chatJID := evt.Info.Chat.ToNonAD().String()
	sender := evt.Info.Sender.ToNonAD().String()
	name := GetChatName(client, messageStore, evt.Info.Chat, chatJID, nil, evt.Info.Sender.User, logger)
	_ = messageStore.StoreChat(chatJID, name, evt.Info.Timestamp)

	content := extractTextContent(inner)
	mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength := extractMediaInfo(inner)
	if content == "" && mediaType == "" {
		return
	}
	if err := messageStore.StoreMessage(
		evt.Info.ID, chatJID, sender, content, evt.Info.Timestamp, evt.Info.IsFromMe,
		mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength,
	); err != nil {
		if logger != nil {
			logger.Warnf("Failed to store comment message: %v", err)
		}
		return
	}
	if targetID != "" {
		_ = messageStore.StoreQuote(evt.Info.ID, chatJID, targetID, targetSender, "")
	}
	messageStore.LogEvent("comment", map[string]interface{}{
		"chat_jid": chatJID, "message_id": evt.Info.ID, "target_id": targetID, "sender": sender,
	})
}
