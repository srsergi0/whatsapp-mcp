package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand"
	"mime"
	"net/http"
	neturl "net/url"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"bytes"

	"github.com/polymorfa/hypermeow"
	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/types"
	"github.com/polymorfa/hypermeow/types/events"
	waLog "github.com/polymorfa/hypermeow/util/log"
	"google.golang.org/protobuf/proto"
)

// Message represents a chat message for our client
type Message struct {
	Time      time.Time
	Sender    string
	Content   string
	IsFromMe  bool
	MediaType string
	Filename  string
}

// Database handler for storing message history
type MessageStore struct {
	db  *sql.DB
	dir string
}

// Dir returns the store directory for this session (defaults to "store").
func (store *MessageStore) Dir() string {
	if store == nil || store.dir == "" {
		return "store"
	}
	return store.dir
}

// Path joins a relative file name onto this session's store directory.
func (store *MessageStore) Path(rel string) string {
	return filepath.Join(store.Dir(), rel)
}

// LogEvent appends a timestamped event record into this session's events.jsonl.
func (store *MessageStore) LogEvent(evtType string, data map[string]interface{}) {
	data["type"] = evtType
	data["ts"] = time.Now().Format(time.RFC3339)
	appendJSONL(store.Path("events.jsonl"), data)
}

// Initialize message store in the default "store" directory.
func NewMessageStore() (*MessageStore, error) {
	return NewMessageStoreAt("store")
}

// NewMessageStoreAt initializes a SQLite message store (WAL mode + busy timeout) inside dir.
func NewMessageStoreAt(dir string) (*MessageStore, error) {
	if dir == "" {
		dir = "store"
	}
	// Create directory for database if it doesn't exist
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("failed to create store directory: %v", err)
	}

	// Open SQLite database for messages with WAL + busy_timeout for safe multi-session concurrency
	dsn := fmt.Sprintf("file:%s?_foreign_keys=on&_journal_mode=WAL&_busy_timeout=5000", filepath.ToSlash(filepath.Join(dir, "messages.db")))
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, fmt.Errorf("failed to open message database: %v", err)
	}

	// Create tables if they don't exist
	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS chats (
			jid TEXT PRIMARY KEY,
			name TEXT,
			last_message_time TIMESTAMP
		);
		
		CREATE TABLE IF NOT EXISTS messages (
			id TEXT,
			chat_jid TEXT,
			sender TEXT,
			content TEXT,
			timestamp TIMESTAMP,
			is_from_me BOOLEAN,
			media_type TEXT,
			filename TEXT,
			url TEXT,
			media_key BLOB,
			file_sha256 BLOB,
			file_enc_sha256 BLOB,
			file_length INTEGER,
			PRIMARY KEY (id, chat_jid),
			FOREIGN KEY (chat_jid) REFERENCES chats(jid)
		);
		CREATE INDEX IF NOT EXISTS messages_chat_timestamp ON messages(chat_jid, timestamp);
		CREATE INDEX IF NOT EXISTS messages_short_id ON messages(substr(id, -8) COLLATE NOCASE, chat_jid);

		-- Messages this bridge sent through its API (the bot/MCP), as opposed to the owner's own phone.
		-- Separate from messages so INSERT OR REPLACE of a message never drops the mark.
		CREATE TABLE IF NOT EXISTS api_sent (
			id TEXT,
			chat_jid TEXT,
			sent_at TIMESTAMP,
			PRIMARY KEY (id, chat_jid)
		);

		-- What the owner wants the voice AI to tell someone if they call. Times are Unix seconds.
		CREATE TABLE IF NOT EXISTS call_messages (
			chat_jid TEXT PRIMARY KEY,
			message TEXT,
			created INTEGER,
			expires INTEGER
		);

		CREATE TABLE IF NOT EXISTS sticker_audio (
			message_id TEXT,
			chat_jid TEXT,
			filename TEXT,
			url TEXT,
			media_key BLOB,
			file_sha256 BLOB,
			file_enc_sha256 BLOB,
			file_length INTEGER,
			seconds INTEGER,
			PRIMARY KEY (message_id, chat_jid)
		);
	`)
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("failed to create tables: %v", err)
	}
	if err := initInteractionTables(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("failed to create interaction tables: %v", err)
	}

	return &MessageStore{db: db, dir: dir}, nil
}

// Close the database connection
func (store *MessageStore) Close() error {
	return store.db.Close()
}

// Store a chat in the database
func (store *MessageStore) StoreChat(jid, name string, lastMessageTime time.Time) error {
	_, err := store.db.Exec(
		`INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
		ON CONFLICT(jid) DO UPDATE SET
			name = CASE
				WHEN excluded.name != '' AND excluded.name != excluded.jid THEN excluded.name
				ELSE coalesce(nullif(chats.name, ''), excluded.name)
			END,
			last_message_time = CASE
				WHEN chats.last_message_time IS NULL OR julianday(excluded.last_message_time) >= julianday(chats.last_message_time) THEN excluded.last_message_time
				ELSE chats.last_message_time
			END`,
		jid, name, lastMessageTime,
	)
	return err
}

func sanitizeFilename(name string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(name), "\\", "/")
	base := path.Base(normalized)
	if base == "" || base == "." || base == "/" || base == ".." {
		return "file"
	}
	var b strings.Builder
	b.Grow(len(base))
	for _, r := range base {
		if r < 32 || strings.ContainsRune(`<>:"/\|?*`, r) {
			b.WriteByte('_')
		} else {
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimRight(strings.TrimSpace(b.String()), " .")
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return "file"
	}
	return cleaned
}

func cachedMediaFilename(messageID, safeFilename string) string {
	cleanID := sanitizeFilename(messageID)
	if cleanID == "" || cleanID == "file" {
		return safeFilename
	}
	if len(cleanID) > 8 {
		cleanID = cleanID[len(cleanID)-8:]
	}
	return cleanID + "_" + safeFilename
}

func storeOutgoingMessage(client *whatsmeow.Client, messageStore *MessageStore, chatJID types.JID, msgID string, ts time.Time, msg *waProto.Message, fallbackText, overrideFilename string) {
	if messageStore == nil || msgID == "" {
		return
	}
	if ts.IsZero() {
		ts = time.Now()
	}
	chatStr := chatJID.ToNonAD().String()
	name := GetChatName(client, messageStore, chatJID, chatStr, nil, "", waLog.Noop)
	_ = messageStore.StoreChat(chatStr, name, ts)

	sender := ""
	if client != nil && client.Store != nil && client.Store.ID != nil {
		sender = client.Store.ID.ToNonAD().String()
	}
	content := extractTextContent(msg)
	if content == "" {
		content = fallbackText
	}
	mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength := extractMediaInfo(msg)
	if mediaType != "" && overrideFilename != "" {
		filename = sanitizeFilename(overrideFilename)
	}
	// Mark before storing, so a reader never sees the row without its mark.
	_ = messageStore.MarkAPISent(msgID, chatStr, ts)
	_ = messageStore.StoreMessage(msgID, chatStr, sender, content, ts, true, mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength)
	if afn, aurl, amk, asha, aenc, alen, asecs, ok := extractStickerAudioInfo(msg); ok {
		_ = messageStore.StoreStickerAudio(msgID, chatStr, afn, aurl, amk, asha, aenc, alen, asecs)
	}
	if qID, qSender, qText, ok := extractQuoteInfo(msg); ok {
		_ = messageStore.StoreQuote(msgID, chatStr, qID, qSender, qText)
	}
}

// MarkAPISent records that the bridge itself sent this message (via its API), so consumers such as
// the webhook can tell bot messages apart from the ones the owner types on the phone.
func (store *MessageStore) MarkAPISent(id, chatJID string, ts time.Time) error {
	_, err := store.db.Exec(`INSERT OR IGNORE INTO api_sent (id, chat_jid, sent_at) VALUES (?, ?, ?)`, id, chatJID, ts)
	return err
}

// Store a message in the database
func (store *MessageStore) StoreMessage(id, chatJID, sender, content string, timestamp time.Time, isFromMe bool,
	mediaType, filename, url string, mediaKey, fileSHA256, fileEncSHA256 []byte, fileLength uint64) error {
	if isPrivateMessage(id) {
		return nil
	}
	// Only store if there's actual content or media
	if content == "" && mediaType == "" {
		return nil
	}

	_, err := store.db.Exec(
		`INSERT OR REPLACE INTO messages 
		(id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename, url, media_key, file_sha256, file_enc_sha256, file_length) 
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, chatJID, sender, content, timestamp, isFromMe, mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength,
	)
	return err
}

// Get messages from a chat
func (store *MessageStore) GetMessages(chatJID string, limit int) ([]Message, error) {
	rows, err := store.db.Query(
		"SELECT sender, content, timestamp, is_from_me, media_type, filename FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT ?",
		chatJID, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var messages []Message
	for rows.Next() {
		var msg Message
		var timestamp time.Time
		err := rows.Scan(&msg.Sender, &msg.Content, &timestamp, &msg.IsFromMe, &msg.MediaType, &msg.Filename)
		if err != nil {
			return nil, err
		}
		msg.Time = timestamp
		messages = append(messages, msg)
	}

	return messages, nil
}

// Get all chats
func (store *MessageStore) GetChats() (map[string]time.Time, error) {
	rows, err := store.db.Query("SELECT jid, last_message_time FROM chats ORDER BY last_message_time DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	chats := make(map[string]time.Time)
	for rows.Next() {
		var jid string
		var lastMessageTime time.Time
		err := rows.Scan(&jid, &lastMessageTime)
		if err != nil {
			return nil, err
		}
		chats[jid] = lastMessageTime
	}

	return chats, nil
}

// Unwrap WhatsApp container messages (ephemeral, view-once, audio/lottie sticker, document-with-caption, edited, etc.).
func unwrapMessage(msg *waProto.Message) *waProto.Message {
	if msg == nil {
		return nil
	}
	for {
		msg = (&events.Message{RawMessage: msg}).UnwrapRaw().Message
		// Containers hypermeow leaves closed.
		var inner *waProto.Message
		for _, wrapper := range []*waProto.FutureProofMessage{msg.GetSpoilerMessage(), msg.GetGroupMentionedMessage(), msg.GetAudioStickerMessage()} {
			if inner == nil {
				inner = wrapper.GetMessage()
			}
		}
		if inner == nil {
			return msg
		}
		msg = inner
	}
}

// Extract text content (caption or human-readable summary for non-text messages) from a message.
func extractTextContent(msg *waProto.Message) string {
	msg = unwrapMessage(msg)
	if msg == nil {
		return ""
	}

	if text := msg.GetConversation(); text != "" {
		return text
	} else if extendedText := msg.GetExtendedTextMessage(); extendedText != nil {
		return extendedText.GetText()
	} else if img := msg.GetImageMessage(); img != nil && img.GetCaption() != "" {
		return img.GetCaption()
	} else if vid := msg.GetVideoMessage(); vid != nil && vid.GetCaption() != "" {
		return vid.GetCaption()
	} else if doc := msg.GetDocumentMessage(); doc != nil && doc.GetCaption() != "" {
		return doc.GetCaption()
	} else if stk := msg.GetStickerMessage(); stk != nil {
		if aud := stk.GetAudioMessage(); aud != nil {
			if secs := aud.GetSeconds(); secs > 0 {
				return fmt.Sprintf("[audio sticker %ds]", secs)
			}
			return "[audio sticker]"
		}
	} else if loc := msg.GetLocationMessage(); loc != nil {
		label := fmt.Sprintf("[location %.6f,%.6f", loc.GetDegreesLatitude(), loc.GetDegreesLongitude())
		if n := strings.TrimSpace(loc.GetName()); n != "" {
			label += " " + n
		}
		if a := strings.TrimSpace(loc.GetAddress()); a != "" {
			label += " - " + a
		}
		return label + "]"
	} else if live := msg.GetLiveLocationMessage(); live != nil {
		label := fmt.Sprintf("[live location %.6f,%.6f", live.GetDegreesLatitude(), live.GetDegreesLongitude())
		if c := strings.TrimSpace(live.GetCaption()); c != "" {
			label += " " + c
		}
		return label + "]"
	} else if c := msg.GetContactMessage(); c != nil {
		return fmt.Sprintf("[contact %s]", strings.TrimSpace(c.GetDisplayName()))
	} else if ca := msg.GetContactsArrayMessage(); ca != nil {
		names := []string{}
		for _, item := range ca.GetContacts() {
			if n := strings.TrimSpace(item.GetDisplayName()); n != "" {
				names = append(names, n)
			}
		}
		if len(names) > 0 {
			return fmt.Sprintf("[contacts %s]", strings.Join(names, ", "))
		}
		return "[contacts]"
	} else if poll := firstPollCreation(msg); poll != nil {
		opts := []string{}
		for _, o := range poll.GetOptions() {
			if n := strings.TrimSpace(o.GetOptionName()); n != "" {
				opts = append(opts, n)
			}
		}
		if len(opts) > 0 {
			return fmt.Sprintf("[poll] %s: %s", poll.GetName(), strings.Join(opts, " | "))
		}
		return fmt.Sprintf("[poll] %s", poll.GetName())
	} else if ev := msg.GetEventMessage(); ev != nil {
		if d := strings.TrimSpace(ev.GetDescription()); d != "" {
			return fmt.Sprintf("[event] %s - %s", ev.GetName(), d)
		}
		return fmt.Sprintf("[event] %s", ev.GetName())
	}

	return ""
}

func firstPollCreation(msg *waProto.Message) *waProto.PollCreationMessage {
	if p := msg.GetPollCreationMessage(); p != nil {
		return p
	}
	if p := msg.GetPollCreationMessageV2(); p != nil {
		return p
	}
	return msg.GetPollCreationMessageV3()
}

// SendMessageResponse represents the response for the send message API
type SendMessageResponse struct {
	Success bool   `json:"success"`
	Message string `json:"message"`
	ID      string `json:"id,omitempty"`
}

// SendMessageRequest represents the request body for the send message API
type SendMessageRequest struct {
	Session    string   `json:"session,omitempty"`
	Recipient  string   `json:"recipient"`
	Message    string   `json:"message"`
	MediaPath  string   `json:"media_path,omitempty"`
	VoiceNote  bool     `json:"voice_note,omitempty"`
	Gif        bool     `json:"gif,omitempty"`
	Mentions   []string `json:"mentions,omitempty"`
	MentionAll bool     `json:"mention_all,omitempty"`
}

// SendMediaOptions configures optional media transcoding, quoting, and mentions when sending messages.
type SendMediaOptions struct {
	OverrideFilename string
	VoiceNote        bool
	Gif              bool
	Mentions         []string
	MentionAll       bool
	ContextInfo      *waProto.ContextInfo
}

// Function to send a WhatsApp message
func sendWhatsAppMessage(client *whatsmeow.Client, messageStore *MessageStore, recipient string, message string, mediaPath string) (bool, string, string) {
	return sendWhatsAppMessageOpts(client, messageStore, recipient, message, mediaPath, SendMediaOptions{})
}

// sendWhatsAppMessageWithName sends a text or media message with an optional clean display filename override (used by forward_message).
func sendWhatsAppMessageWithName(client *whatsmeow.Client, messageStore *MessageStore, recipient string, message string, mediaPath string, overrideName string) (bool, string, string) {
	return sendWhatsAppMessageOpts(client, messageStore, recipient, message, mediaPath, SendMediaOptions{OverrideFilename: overrideName})
}

// buildMediaMessage uploads mediaPath and constructs the corresponding WhatsApp protobuf message.
func buildMediaMessage(ctx context.Context, client *whatsmeow.Client, mediaPath string, message string, opts SendMediaOptions) (*waProto.Message, string, error) {
	msg := &waProto.Message{}
	fileExt := strings.TrimPrefix(strings.ToLower(filepath.Ext(mediaPath)), ".")
	baseName := opts.OverrideFilename
	if baseName == "" {
		baseName = filepath.Base(mediaPath)
	}

	// Force Ogg Opus voice note (PTT) when requested or when input is .ogg/.opus
	if opts.VoiceNote {
		oggBytes, seconds, waveform, err := prepareVoiceNoteBytes(mediaPath)
		if err != nil {
			return nil, "", err
		}
		resp, err := client.Upload(ctx, oggBytes, whatsmeow.MediaAudio)
		if err != nil {
			return nil, "", fmt.Errorf("error uploading voice note: %w", err)
		}
		msg.AudioMessage = &waProto.AudioMessage{
			Mimetype:      proto.String("audio/ogg; codecs=opus"),
			URL:           &resp.URL,
			DirectPath:    &resp.DirectPath,
			MediaKey:      resp.MediaKey,
			FileEncSHA256: resp.FileEncSHA256,
			FileSHA256:    resp.FileSHA256,
			FileLength:    &resp.FileLength,
			Seconds:       proto.Uint32(seconds),
			PTT:           proto.Bool(true),
			Waveform:      waveform,
			ContextInfo:   opts.ContextInfo,
		}
		return msg, replaceFileExt(baseName, ".ogg"), nil
	}

	// Real animated GIF playback (.gif auto-converted to H.264 MP4 when ffmpeg is available, or .mp4 with gif=true)
	if opts.Gif || fileExt == "gif" {
		if mp4Bytes, okGif, err := prepareGifVideoBytes(mediaPath); err != nil {
			return nil, "", err
		} else if okGif {
			resp, err := client.Upload(ctx, mp4Bytes, whatsmeow.MediaVideo)
			if err != nil {
				return nil, "", fmt.Errorf("error uploading GIF video: %w", err)
			}
			msg.VideoMessage = &waProto.VideoMessage{
				Caption:       proto.String(message),
				Mimetype:      proto.String("video/mp4"),
				GifPlayback:   proto.Bool(true),
				URL:           &resp.URL,
				DirectPath:    &resp.DirectPath,
				MediaKey:      resp.MediaKey,
				FileEncSHA256: resp.FileEncSHA256,
				FileSHA256:    resp.FileSHA256,
				FileLength:    &resp.FileLength,
				ContextInfo:   opts.ContextInfo,
			}
			return msg, replaceFileExt(baseName, ".mp4"), nil
		}
	}

	mediaData, err := os.ReadFile(mediaPath)
	if err != nil {
		return nil, "", fmt.Errorf("error reading media file: %w", err)
	}

	var mediaType whatsmeow.MediaType
	var mimeType string
	isVoiceNote := false

	switch fileExt {
	case "jpg", "jpeg":
		mediaType = whatsmeow.MediaImage
		mimeType = "image/jpeg"
	case "png":
		mediaType = whatsmeow.MediaImage
		mimeType = "image/png"
	case "gif":
		mediaType = whatsmeow.MediaImage
		mimeType = "image/gif"
	case "webp":
		mediaType = whatsmeow.MediaImage
		mimeType = "image/webp"
	case "ogg", "opus", "mp3", "m4a", "aac", "wav", "flac":
		mediaType = whatsmeow.MediaAudio
		mimeType, isVoiceNote, _ = audioMimeForExt(fileExt)
	case "mp4":
		mediaType = whatsmeow.MediaVideo
		mimeType = "video/mp4"
	case "avi":
		mediaType = whatsmeow.MediaVideo
		mimeType = "video/avi"
	case "mov":
		mediaType = whatsmeow.MediaVideo
		mimeType = "video/quicktime"
	case "mkv":
		mediaType = whatsmeow.MediaVideo
		mimeType = "video/x-matroska"
	case "webm":
		mediaType = whatsmeow.MediaVideo
		mimeType = "video/webm"
	default:
		mediaType = whatsmeow.MediaDocument
		switch fileExt {
		case "pdf":
			mimeType = "application/pdf"
		case "doc":
			mimeType = "application/msword"
		case "docx":
			mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		case "xls":
			mimeType = "application/vnd.ms-excel"
		case "xlsx":
			mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
		case "ppt":
			mimeType = "application/vnd.ms-powerpoint"
		case "pptx":
			mimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
		case "txt":
			mimeType = "text/plain"
		case "csv":
			mimeType = "text/csv"
		case "json":
			mimeType = "application/json"
		case "zip":
			mimeType = "application/zip"
		default:
			if detected := mime.TypeByExtension("." + fileExt); detected != "" {
				if i := strings.Index(detected, ";"); i >= 0 {
					detected = strings.TrimSpace(detected[:i])
				}
				mimeType = detected
			} else {
				mimeType = "application/octet-stream"
			}
		}
	}

	resp, err := client.Upload(ctx, mediaData, mediaType)
	if err != nil {
		return nil, "", fmt.Errorf("error uploading media: %w", err)
	}

	switch mediaType {
	case whatsmeow.MediaImage:
		msg.ImageMessage = &waProto.ImageMessage{
			Caption:       proto.String(message),
			Mimetype:      proto.String(mimeType),
			URL:           &resp.URL,
			DirectPath:    &resp.DirectPath,
			MediaKey:      resp.MediaKey,
			FileEncSHA256: resp.FileEncSHA256,
			FileSHA256:    resp.FileSHA256,
			FileLength:    &resp.FileLength,
			ContextInfo:   opts.ContextInfo,
		}
	case whatsmeow.MediaAudio:
		var seconds uint32 = 30
		var waveform []byte
		if strings.Contains(mimeType, "ogg") {
			if analyzedSeconds, analyzedWaveform, aerr := analyzeOggOpus(mediaData); aerr == nil {
				seconds = analyzedSeconds
				waveform = analyzedWaveform
			} else {
				fmt.Printf("Warning: Ogg Opus analysis fallback (%v)\n", aerr)
				seconds = estimateAudioSeconds(len(mediaData), 2000)
				waveform = placeholderWaveform(seconds)
			}
		} else {
			seconds = estimateAudioSeconds(len(mediaData), 8000)
		}
		msg.AudioMessage = &waProto.AudioMessage{
			Mimetype:      proto.String(mimeType),
			URL:           &resp.URL,
			DirectPath:    &resp.DirectPath,
			MediaKey:      resp.MediaKey,
			FileEncSHA256: resp.FileEncSHA256,
			FileSHA256:    resp.FileSHA256,
			FileLength:    &resp.FileLength,
			Seconds:       proto.Uint32(seconds),
			PTT:           proto.Bool(isVoiceNote),
			Waveform:      waveform,
			ContextInfo:   opts.ContextInfo,
		}
	case whatsmeow.MediaVideo:
		msg.VideoMessage = &waProto.VideoMessage{
			Caption:       proto.String(message),
			Mimetype:      proto.String(mimeType),
			URL:           &resp.URL,
			DirectPath:    &resp.DirectPath,
			MediaKey:      resp.MediaKey,
			FileEncSHA256: resp.FileEncSHA256,
			FileSHA256:    resp.FileSHA256,
			FileLength:    &resp.FileLength,
			ContextInfo:   opts.ContextInfo,
		}
	case whatsmeow.MediaDocument:
		msg.DocumentMessage = &waProto.DocumentMessage{
			Title:         proto.String(baseName),
			FileName:      proto.String(baseName),
			Caption:       proto.String(message),
			Mimetype:      proto.String(mimeType),
			URL:           &resp.URL,
			DirectPath:    &resp.DirectPath,
			MediaKey:      resp.MediaKey,
			FileEncSHA256: resp.FileEncSHA256,
			FileSHA256:    resp.FileSHA256,
			FileLength:    &resp.FileLength,
			ContextInfo:   opts.ContextInfo,
		}
	}

	return msg, baseName, nil
}

// sendWhatsAppMessageOpts sends a text or media message with full support for voice_note, gif, mentions, and quoting.
func sendWhatsAppMessageOpts(client *whatsmeow.Client, messageStore *MessageStore, recipient string, message string, mediaPath string, opts SendMediaOptions) (bool, string, string) {
	if !client.IsConnected() {
		return false, "Not connected to WhatsApp", ""
	}

	var recipientJID types.JID
	var err error
	if strings.Contains(recipient, "@") {
		recipientJID, err = types.ParseJID(recipient)
		if err != nil {
			return false, fmt.Sprintf("Error parsing JID: %v", err), ""
		}
	} else {
		recipientJID = types.JID{
			User:   recipient,
			Server: "s.whatsapp.net",
		}
	}

	ctx := context.Background()
	mentionedJIDs, err := resolveMentionJIDs(ctx, client, recipientJID, opts.Mentions, opts.MentionAll)
	if err != nil {
		return false, fmt.Sprintf("Error resolving mentions: %v", err), ""
	}
	if len(mentionedJIDs) > 0 {
		if opts.ContextInfo == nil {
			opts.ContextInfo = &waProto.ContextInfo{}
		}
		opts.ContextInfo.MentionedJID = mentionedJIDs
	}

	var msg *waProto.Message
	storedName := opts.OverrideFilename
	if mediaPath != "" {
		msg, storedName, err = buildMediaMessage(ctx, client, mediaPath, message, opts)
		if err != nil {
			return false, err.Error(), ""
		}
	} else if opts.ContextInfo != nil {
		msg = &waProto.Message{
			ExtendedTextMessage: &waProto.ExtendedTextMessage{
				Text:        proto.String(message),
				ContextInfo: opts.ContextInfo,
			},
		}
	} else {
		msg = &waProto.Message{Conversation: proto.String(message)}
	}

	resp, err := client.SendMessage(ctx, recipientJID, msg)
	if err != nil {
		return false, fmt.Sprintf("Error sending message: %v", err), ""
	}

	storeOutgoingMessage(client, messageStore, recipientJID, string(resp.ID), resp.Timestamp, msg, message, storedName)
	return true, fmt.Sprintf("Message sent to %s", recipient), string(resp.ID)
}

// preferredMediaLocation picks the best downloadable URL or DirectPath from a media protobuf.
// WhatsApp's CDN requires the signed query parameters (ccb/oh/oe/_nc_sid/mms3) present in DirectPath/URL.
func preferredMediaLocation(rawURL, directPath string) string {
	rawURL = strings.TrimSpace(rawURL)
	directPath = strings.TrimSpace(directPath)
	if directPath != "" && (rawURL == "" || !strings.Contains(rawURL, "?")) {
		return directPath
	}
	if rawURL != "" {
		return rawURL
	}
	return directPath
}

// Extract media info from a message
func extractMediaInfo(msg *waProto.Message) (mediaType string, filename string, url string, mediaKey []byte, fileSHA256 []byte, fileEncSHA256 []byte, fileLength uint64) {
	msg = unwrapMessage(msg)
	if msg == nil {
		return "", "", "", nil, nil, nil, 0
	}

	// Check for image message
	if img := msg.GetImageMessage(); img != nil {
		return "image", "image_" + time.Now().Format("20060102_150405") + ".jpg",
			preferredMediaLocation(img.GetURL(), img.GetDirectPath()),
			img.GetMediaKey(), img.GetFileSHA256(), img.GetFileEncSHA256(), img.GetFileLength()
	}

	// Check for video message
	if vid := msg.GetVideoMessage(); vid != nil {
		return "video", "video_" + time.Now().Format("20060102_150405") + ".mp4",
			preferredMediaLocation(vid.GetURL(), vid.GetDirectPath()),
			vid.GetMediaKey(), vid.GetFileSHA256(), vid.GetFileEncSHA256(), vid.GetFileLength()
	}

	// Check for audio message
	if aud := msg.GetAudioMessage(); aud != nil {
		return "audio", "audio_" + time.Now().Format("20060102_150405") + ".ogg",
			preferredMediaLocation(aud.GetURL(), aud.GetDirectPath()),
			aud.GetMediaKey(), aud.GetFileSHA256(), aud.GetFileEncSHA256(), aud.GetFileLength()
	}

	// Check for document message
	if doc := msg.GetDocumentMessage(); doc != nil {
		filename := doc.GetFileName()
		if filename == "" {
			filename = "document_" + time.Now().Format("20060102_150405")
		}
		return "document", filename,
			preferredMediaLocation(doc.GetURL(), doc.GetDirectPath()),
			doc.GetMediaKey(), doc.GetFileSHA256(), doc.GetFileEncSHA256(), doc.GetFileLength()
	}

	// Check for sticker message (regular, animated, Lottie, or audio sticker)
	if stk := msg.GetStickerMessage(); stk != nil {
		return "sticker", "sticker_" + time.Now().Format("20060102_150405") + ".webp",
			preferredMediaLocation(stk.GetURL(), stk.GetDirectPath()),
			stk.GetMediaKey(), stk.GetFileSHA256(), stk.GetFileEncSHA256(), stk.GetFileLength()
	}

	return "", "", "", nil, nil, nil, 0
}

// Handle regular incoming messages with media support
func handleMessage(client *whatsmeow.Client, messageStore *MessageStore, msg *events.Message, logger waLog.Logger) {
	handleMessageWithHooks(client, messageStore, defaultSessionName, nil, msg, logger)
}

// handleMessageWithHooks persists a live incoming message and dispatches matching real-time event hooks.
func handleMessageWithHooks(client *whatsmeow.Client, messageStore *MessageStore, sessionName string, hooks *HookManager, msg *events.Message, logger waLog.Logger) {
	if isPrivateMessage(string(msg.Info.ID)) {
		return
	}
	// Save message to database
	chatJID := msg.Info.Chat.String()
	sender := msg.Info.Sender.ToNonAD().String()

	// Get appropriate chat name (pass nil for conversation since we don't have one for regular messages)
	name := GetChatName(client, messageStore, msg.Info.Chat, chatJID, nil, msg.Info.Sender.User, logger)

	// Update chat in database with the message timestamp (keeps last message time updated)
	err := messageStore.StoreChat(chatJID, name, msg.Info.Timestamp)
	if err != nil {
		logger.Warnf("Failed to store chat: %v", err)
	}

	// Extract text content
	content := extractTextContent(msg.Message)

	// Extract media info
	mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength := extractMediaInfo(msg.Message)

	// Skip if there's no content and no media
	if content == "" && mediaType == "" {
		return
	}

	// Store message in database
	err = messageStore.StoreMessage(
		msg.Info.ID,
		chatJID,
		sender,
		content,
		msg.Info.Timestamp,
		msg.Info.IsFromMe,
		mediaType,
		filename,
		url,
		mediaKey,
		fileSHA256,
		fileEncSHA256,
		fileLength,
	)

	if err != nil {
		logger.Warnf("Failed to store message: %v", err)
	} else {
		if afn, aurl, amk, asha, aenc, alen, asecs, ok := extractStickerAudioInfo(msg.Message); ok {
			_ = messageStore.StoreStickerAudio(msg.Info.ID, chatJID, afn, aurl, amk, asha, aenc, alen, asecs)
		}
		if qID, qSender, qText, ok := extractQuoteInfo(msg.Message); ok {
			_ = messageStore.StoreQuote(msg.Info.ID, chatJID, qID, qSender, qText)
		}
		// Dispatch real-time event hooks asynchronously (live messages only, never HistorySync).
		if hooks != nil {
			if sessionName == "" {
				sessionName = defaultSessionName
			}
			mentionedJIDs, mentionsMe := extractMentionsInfo(client, msg.Message, content)
			hooks.OnIncomingMessage(IncomingHookEvent{
				Session:       sessionName,
				ChatJID:       chatJID,
				ChatName:      name,
				IsGroup:       msg.Info.Chat.Server == types.GroupServer,
				MessageID:     msg.Info.ID,
				Sender:        sender,
				SenderName:    resolveSenderName(client, msg),
				Timestamp:     msg.Info.Timestamp,
				Content:       content,
				MediaType:     mediaType,
				Filename:      filename,
				IsFromMe:      msg.Info.IsFromMe,
				MentionsMe:    mentionsMe,
				MentionedJIDs: mentionedJIDs,
			})
		}
		// Log message reception
		timestamp := msg.Info.Timestamp.Format("2006-01-02 15:04:05")
		direction := "←"
		if msg.Info.IsFromMe {
			direction = "→"
		}

		// Log based on message type
		if mediaType != "" {
			fmt.Printf("[%s] %s %s: [%s: %s] %s\n", timestamp, direction, sender, mediaType, filename, content)
		} else if content != "" {
			fmt.Printf("[%s] %s %s: %s\n", timestamp, direction, sender, content)
		}
	}
}

// DownloadMediaRequest represents the request body for the download media API
type DownloadMediaRequest struct {
	Session   string `json:"session,omitempty"`
	MessageID string `json:"message_id"`
	ChatJID   string `json:"chat_jid"`
	Part      string `json:"part,omitempty"` // ""|"sticker"|"audio"|"both" (for Audio Stickers)
}

// DownloadMediaResponse represents the response for the download media API
type DownloadMediaResponse struct {
	Success       bool   `json:"success"`
	Message       string `json:"message"`
	Filename      string `json:"filename,omitempty"`
	Path          string `json:"path,omitempty"`
	AudioFilename string `json:"audio_filename,omitempty"`
	AudioPath     string `json:"audio_path,omitempty"`
}

// Store additional media info in the database
func (store *MessageStore) StoreMediaInfo(id, chatJID, url string, mediaKey, fileSHA256, fileEncSHA256 []byte, fileLength uint64) error {
	_, err := store.db.Exec(
		"UPDATE messages SET url = ?, media_key = ?, file_sha256 = ?, file_enc_sha256 = ?, file_length = ? WHERE id = ? AND chat_jid = ?",
		url, mediaKey, fileSHA256, fileEncSHA256, fileLength, id, chatJID,
	)
	return err
}

// UpdateMessageContent updates a stored message's text after an edit.
func (store *MessageStore) UpdateMessageContent(id, chatJID, newContent string) error {
	if store == nil || id == "" || chatJID == "" {
		return nil
	}
	_, err := store.db.Exec(
		"UPDATE messages SET content = ? WHERE id = ? AND chat_jid = ?",
		newContent, id, chatJID,
	)
	return err
}

// MarkMessageRevoked marks a stored message as deleted and clears media metadata so it won't be downloaded as active media.
func (store *MessageStore) MarkMessageRevoked(id, chatJID string) error {
	if store == nil || id == "" || chatJID == "" {
		return nil
	}
	_, _ = store.db.Exec("DELETE FROM sticker_audio WHERE message_id = ? AND chat_jid = ?", id, chatJID)
	_, err := store.db.Exec(
		"UPDATE messages SET content = '[deleted]', media_type = '', filename = '', url = '', media_key = NULL, file_sha256 = NULL, file_enc_sha256 = NULL, file_length = 0 WHERE id = ? AND chat_jid = ?",
		id, chatJID,
	)
	return err
}

// StoreStickerAudio persists the embedded audio metadata of a WhatsApp Audio Sticker.
func (store *MessageStore) StoreStickerAudio(messageID, chatJID, filename, url string, mediaKey, fileSHA256, fileEncSHA256 []byte, fileLength uint64, seconds uint32) error {
	if store == nil || messageID == "" || chatJID == "" || url == "" {
		return nil
	}
	_, err := store.db.Exec(
		`INSERT OR REPLACE INTO sticker_audio
		(message_id, chat_jid, filename, url, media_key, file_sha256, file_enc_sha256, file_length, seconds)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		messageID, chatJID, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, seconds,
	)
	return err
}

// GetStickerAudio retrieves the embedded audio download metadata for an Audio Sticker.
func (store *MessageStore) GetStickerAudio(messageID, chatJID string) (string, string, []byte, []byte, []byte, uint64, error) {
	var filename, url string
	var mediaKey, fileSHA256, fileEncSHA256 []byte
	var fileLength uint64
	err := store.db.QueryRow(
		"SELECT filename, url, media_key, file_sha256, file_enc_sha256, file_length FROM sticker_audio WHERE message_id = ? AND chat_jid = ?",
		messageID, chatJID,
	).Scan(&filename, &url, &mediaKey, &fileSHA256, &fileEncSHA256, &fileLength)
	return filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, err
}

// downloadStickerAudio downloads and caches the embedded audio track of an Audio Sticker.
func downloadStickerAudio(client *whatsmeow.Client, messageStore *MessageStore, messageID, chatJID string) (bool, string, string, error) {
	filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, err := messageStore.GetStickerAudio(messageID, chatJID)
	if err != nil {
		return false, "", "", fmt.Errorf("no embedded sticker audio found for message %s", messageID)
	}
	if url == "" || len(mediaKey) == 0 || len(fileSHA256) == 0 || len(fileEncSHA256) == 0 {
		return false, "", "", fmt.Errorf("incomplete sticker audio metadata for download")
	}
	chatDir := filepath.Join(messageStore.Dir(), strings.ReplaceAll(chatJID, ":", "_"))
	if err := os.MkdirAll(chatDir, 0755); err != nil {
		return false, "", "", fmt.Errorf("failed to create chat directory: %v", err)
	}
	safeFilename := sanitizeFilename(filename)
	localPath := filepath.Join(chatDir, cachedMediaFilename(messageID, safeFilename))
	absPath, err := filepath.Abs(localPath)
	if err != nil {
		return false, "", "", fmt.Errorf("failed to get absolute path: %v", err)
	}
	if _, err := os.Stat(localPath); err == nil {
		return true, safeFilename, absPath, nil
	}
	downloader := &MediaDownloader{
		URL:           url,
		DirectPath:    extractDirectPathFromURL(url),
		MediaKey:      mediaKey,
		FileLength:    fileLength,
		FileSHA256:    fileSHA256,
		FileEncSHA256: fileEncSHA256,
		MediaType:     whatsmeow.MediaAudio,
	}
	mediaData, err := client.Download(context.Background(), downloader)
	if err != nil {
		return false, "", "", fmt.Errorf("failed to download sticker audio: %v", err)
	}
	if err := os.WriteFile(localPath, mediaData, 0644); err != nil {
		return false, "", "", fmt.Errorf("failed to save sticker audio: %v", err)
	}
	return true, safeFilename, absPath, nil
}

// Get media info from the database
func (store *MessageStore) GetMediaInfo(id, chatJID string) (string, string, string, []byte, []byte, []byte, uint64, error) {
	var mediaType, filename, url string
	var mediaKey, fileSHA256, fileEncSHA256 []byte
	var fileLength uint64

	err := store.db.QueryRow(
		"SELECT media_type, filename, url, media_key, file_sha256, file_enc_sha256, file_length FROM messages WHERE id = ? AND chat_jid = ?",
		id, chatJID,
	).Scan(&mediaType, &filename, &url, &mediaKey, &fileSHA256, &fileEncSHA256, &fileLength)

	return mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, err
}

// MediaDownloader implements the whatsmeow.DownloadableMessage interface
type MediaDownloader struct {
	URL           string
	DirectPath    string
	MediaKey      []byte
	FileLength    uint64
	FileSHA256    []byte
	FileEncSHA256 []byte
	MediaType     whatsmeow.MediaType
}

// GetDirectPath implements the DownloadableMessage interface
func (d *MediaDownloader) GetDirectPath() string {
	return d.DirectPath
}

// GetURL implements the DownloadableMessage interface
func (d *MediaDownloader) GetURL() string {
	return d.URL
}

// GetMediaKey implements the DownloadableMessage interface
func (d *MediaDownloader) GetMediaKey() []byte {
	return d.MediaKey
}

// GetFileLength implements the DownloadableMessage interface
func (d *MediaDownloader) GetFileLength() uint64 {
	return d.FileLength
}

// GetFileSHA256 implements the DownloadableMessage interface
func (d *MediaDownloader) GetFileSHA256() []byte {
	return d.FileSHA256
}

// GetFileEncSHA256 implements the DownloadableMessage interface
func (d *MediaDownloader) GetFileEncSHA256() []byte {
	return d.FileEncSHA256
}

// GetMediaType implements the DownloadableMessage interface
func (d *MediaDownloader) GetMediaType() whatsmeow.MediaType {
	return d.MediaType
}

// mediaDownloadKeys reports whether a file can be downloaded and returns its encryption details.
// Channel (newsletter) files are not encrypted: they have no key, and whatsmeow expects nil for that.
func mediaDownloadKeys(url string, mediaKey, fileSHA256, fileEncSHA256 []byte) (key, encHash []byte, complete bool) {
	if url == "" || len(fileSHA256) == 0 || (len(mediaKey) == 0) != (len(fileEncSHA256) == 0) {
		return nil, nil, false
	}
	if len(mediaKey) == 0 {
		return nil, nil, true
	}
	return mediaKey, fileEncSHA256, true
}

// Function to download media from a message
func downloadMedia(client *whatsmeow.Client, messageStore *MessageStore, messageID, chatJID string) (bool, string, string, string, error) {
	// Query the database for the message
	var mediaType, filename, url string
	var mediaKey, fileSHA256, fileEncSHA256 []byte
	var fileLength uint64
	var err error

	// First, check if we already have this file
	chatDir := filepath.Join(messageStore.Dir(), strings.ReplaceAll(chatJID, ":", "_"))
	localPath := ""

	// Get media info from the database
	mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, err = messageStore.GetMediaInfo(messageID, chatJID)

	if err != nil {
		// Try to get basic info if extended info isn't available
		err = messageStore.db.QueryRow(
			"SELECT media_type, filename FROM messages WHERE id = ? AND chat_jid = ?",
			messageID, chatJID,
		).Scan(&mediaType, &filename)

		if err != nil {
			return false, "", "", "", fmt.Errorf("failed to find message: %v", err)
		}
	}

	// Check if this is a media message
	if mediaType == "" {
		return false, "", "", "", fmt.Errorf("not a media message")
	}

	// Create directory for the chat if it doesn't exist
	if err := os.MkdirAll(chatDir, 0755); err != nil {
		return false, "", "", "", fmt.Errorf("failed to create chat directory: %v", err)
	}

	safeFilename := sanitizeFilename(filename)
	// Scope cached filename by message ID suffix so album photos sent in the same second never collide.
	localPath = filepath.Join(chatDir, cachedMediaFilename(messageID, safeFilename))

	// Get absolute path
	absPath, err := filepath.Abs(localPath)
	if err != nil {
		return false, "", "", "", fmt.Errorf("failed to get absolute path: %v", err)
	}

	// Check if file already exists
	if _, err := os.Stat(localPath); err == nil {
		// File exists, return it
		return true, mediaType, safeFilename, absPath, nil
	}

	// If we don't have all the media info we need, we can't download
	mediaKey, fileEncSHA256, complete := mediaDownloadKeys(url, mediaKey, fileSHA256, fileEncSHA256)
	if !complete {
		return false, "", "", "", fmt.Errorf("incomplete media information for download")
	}

	fmt.Printf("Attempting to download media for message %s in chat %s...\n", messageID, chatJID)

	// Extract direct path from URL
	directPath := extractDirectPathFromURL(url)

	// Create a downloader that implements DownloadableMessage
	var waMediaType whatsmeow.MediaType
	switch mediaType {
	case "image", "sticker":
		waMediaType = whatsmeow.MediaImage
	case "video":
		waMediaType = whatsmeow.MediaVideo
	case "audio":
		waMediaType = whatsmeow.MediaAudio
	case "document":
		waMediaType = whatsmeow.MediaDocument
	default:
		return false, "", "", "", fmt.Errorf("unsupported media type: %s", mediaType)
	}

	downloader := &MediaDownloader{
		URL:           url,
		DirectPath:    directPath,
		MediaKey:      mediaKey,
		FileLength:    fileLength,
		FileSHA256:    fileSHA256,
		FileEncSHA256: fileEncSHA256,
		MediaType:     waMediaType,
	}

	// Download the media using whatsmeow client
	mediaData, err := client.Download(context.Background(), downloader)
	if err != nil {
		return false, "", "", "", fmt.Errorf("failed to download media: %v", err)
	}

	// Save the downloaded media to file
	if err := os.WriteFile(localPath, mediaData, 0644); err != nil {
		return false, "", "", "", fmt.Errorf("failed to save media file: %v", err)
	}

	fmt.Printf("Successfully downloaded %s media to %s (%d bytes)\n", mediaType, absPath, len(mediaData))
	return true, mediaType, safeFilename, absPath, nil
}

// Extract direct path (including signed query params) from a WhatsApp media URL or DirectPath.
// whatsmeow.Client.Download appends "&hash=...&mms-type=...&__wa-mms=" to DirectPath, so the
// query parameters (?ccb=...&oh=...&oe=...&_nc_sid=...&mms3=true) MUST be preserved or WhatsApp
// CDN responds with HTTP 403 Forbidden.
func extractDirectPathFromURL(rawURL string) string {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	// Already a direct path (e.g., "/v/t62.7118-24/...?ccb=11-4&oh=...")
	if strings.HasPrefix(rawURL, "/") {
		return rawURL
	}
	if parsed, err := neturl.Parse(rawURL); err == nil && parsed.Path != "" {
		return parsed.RequestURI()
	}
	// Fallback: keep everything after ".net/" including query parameters
	parts := strings.SplitN(rawURL, ".net/", 2)
	if len(parts) < 2 {
		return rawURL
	}
	return "/" + parts[1]
}

// Start a REST API server to expose the WhatsApp client functionality across all active sessions
func startRESTServer(sessions *SessionManager, storeDir string, port int, token string, lock *BridgeLock) (*http.Server, int, error) {
	if storeDir == "" {
		storeDir = "store"
	}
	mux := http.NewServeMux()

	// Lightweight lock-free health probe used by MCP clients so liveness checks never
	// stall behind SessionManager locks or WhatsApp reconnects.
	var boundPort int
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"success": true,
			"status":  "ok",
			"pid":     os.Getpid(),
			"port":    boundPort,
			"version": bridgeVersion,
		})
	})

	// Handler for sending messages
	mux.HandleFunc("/api/send", func(w http.ResponseWriter, r *http.Request) {
		// Only allow POST requests
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		// Parse the request body
		var req SendMessageRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid request format", http.StatusBadRequest)
			return
		}

		// Validate request
		if req.Recipient == "" {
			http.Error(w, "Recipient is required", http.StatusBadRequest)
			return
		}

		if req.Message == "" && req.MediaPath == "" {
			http.Error(w, "Message or media path is required", http.StatusBadRequest)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		sess, err := sessions.Resolve(req.Session)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(SendMessageResponse{Success: false, Message: err.Error()})
			return
		}

		fmt.Printf("[%s] Received request to send message\n", sess.Name)

		// Send the message
		success, message, msgID := sendWhatsAppMessageOpts(sess.Client, sess.Store, req.Recipient, req.Message, req.MediaPath, SendMediaOptions{
			VoiceNote:  req.VoiceNote,
			Gif:        req.Gif,
			Mentions:   req.Mentions,
			MentionAll: req.MentionAll,
		})
		fmt.Printf("[%s] Message sent %v %s\n", sess.Name, success, message)

		// Set appropriate status code
		if !success {
			w.WriteHeader(http.StatusInternalServerError)
		}

		// Send response
		json.NewEncoder(w).Encode(SendMessageResponse{
			Success: success,
			Message: message,
			ID:      msgID,
		})
	})

	// Handler for downloading media
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		// Only allow POST requests
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		// Parse the request body
		var req DownloadMediaRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid request format", http.StatusBadRequest)
			return
		}

		// Validate request
		if req.MessageID == "" || req.ChatJID == "" {
			http.Error(w, "Message ID and Chat JID are required", http.StatusBadRequest)
			return
		}

		part := strings.ToLower(strings.TrimSpace(req.Part))
		w.Header().Set("Content-Type", "application/json")

		sess, err := sessions.Resolve(req.Session)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(DownloadMediaResponse{Success: false, Message: err.Error()})
			return
		}

		if part == "audio" {
			okAud, audName, audPath, audErr := downloadStickerAudio(sess.Client, sess.Store, req.MessageID, req.ChatJID)
			if !okAud || audErr != nil {
				w.WriteHeader(http.StatusInternalServerError)
				json.NewEncoder(w).Encode(DownloadMediaResponse{
					Success: false,
					Message: fmt.Sprintf("Failed to download sticker audio: %v", audErr),
				})
				return
			}
			json.NewEncoder(w).Encode(DownloadMediaResponse{
				Success:  true,
				Message:  "Successfully downloaded sticker audio",
				Filename: audName,
				Path:     audPath,
			})
			return
		}

		// Download the primary media
		success, mediaType, filename, path, err := downloadMedia(sess.Client, sess.Store, req.MessageID, req.ChatJID)

		// Handle download result
		if !success || err != nil {
			errMsg := "Unknown error"
			if err != nil {
				errMsg = err.Error()
			}

			w.WriteHeader(http.StatusInternalServerError)
			json.NewEncoder(w).Encode(DownloadMediaResponse{
				Success: false,
				Message: fmt.Sprintf("Failed to download media: %s", errMsg),
			})
			return
		}

		resp := DownloadMediaResponse{
			Success:  true,
			Message:  fmt.Sprintf("Successfully downloaded %s media", mediaType),
			Filename: filename,
			Path:     path,
		}
		if part == "both" {
			if okAud, audName, audPath, audErr := downloadStickerAudio(sess.Client, sess.Store, req.MessageID, req.ChatJID); okAud && audErr == nil {
				resp.AudioFilename = audName
				resp.AudioPath = audPath
			}
		}

		// Send successful response
		json.NewEncoder(w).Encode(resp)
	})

	registerActionHandler(mux, sessions)
	registerCallAudio(mux, sessions)
	registerHookHandlers(mux, sessions.Hooks())

	// Bind local loopback listener (auto-selecting a free port when port == 0)
	ln, selectedPort, err := bindLocalListener(port)
	if err != nil {
		return nil, 0, fmt.Errorf("failed to listen on local API port: %w", err)
	}
	boundPort = selectedPort
	activeBridgePort = boundPort
	if lock != nil {
		if err := lock.UpdatePort(boundPort); err != nil {
			fmt.Printf("Warning: could not update bridge.lock port: %v\n", err)
		}
	}
	portFile := filepath.Join(storeDir, "api-port")
	if err := writePortFile(portFile, boundPort); err != nil {
		fmt.Printf("Warning: could not write %s: %v\n", portFile, err)
	}

	serverAddr := fmt.Sprintf("127.0.0.1:%d", boundPort)
	fmt.Printf("Starting REST API server on %s...\n", serverAddr)

	srv := &http.Server{Handler: localAPI(token, mux)}
	// Run server in a goroutine so it doesn't block
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Printf("REST API server error: %v\n", err)
		}
	}()
	return srv, boundPort, nil
}

func main() {
	// Configure the device name displayed in WhatsApp -> Linked Devices
	deviceName := configureDeviceProps()

	// Set up logger
	logger := waLog.Stdout("Client", "INFO", true)

	// Enforce a single whatsapp-bridge process per store directory BEFORE opening SQLite,
	// binding any port, writing api-port, or connecting WhatsApp sessions.
	storeDir := resolveStoreDir()
	bridgeLock, existing, err := acquireBridgeLock(storeDir)
	if err != nil {
		if errors.Is(err, ErrBridgeAlreadyRunning) {
			existingPort := existing.Port
			if existingPort == 0 {
				existingPort = readPortFile(filepath.Join(storeDir, "api-port"))
			}
			logger.Infof("Another whatsapp-bridge instance is already running for %q (pid=%d, port=%d); exiting without starting a duplicate.", storeDir, existing.PID, existingPort)
			os.Exit(exitCodeAlreadyRunning)
		}
		logger.Errorf("Failed to acquire bridge instance lock in %q: %v", storeDir, err)
		os.Exit(1)
	}
	defer bridgeLock.Release()

	logger.Infof("Starting WhatsApp multi-session bridge (%s)...", deviceName)

	// Create database logger for session stores
	dbLog := waLog.Stdout("Database", "INFO", true)

	sessionMgr, err := NewSessionManager(storeDir, logger, dbLog)
	if err != nil {
		logger.Errorf("Failed to initialize session manager: %v", err)
		return
	}
	defer sessionMgr.ShutdownAll()

	// Start local REST API immediately so MCP tools can inspect status and pair in-chat
	explicitPort := 0
	if v := os.Getenv("WHATSAPP_BRIDGE_PORT"); v != "" {
		fmt.Sscan(v, &explicitPort)
	}
	token, err := bridgeTokenAt(storeDir)
	if err != nil {
		logger.Errorf("Failed to initialize bridge token: %v", err)
		return
	}
	srv, boundPort, err := startRESTServer(sessionMgr, storeDir, explicitPort, token, bridgeLock)
	if err != nil {
		logger.Errorf("Failed to start REST API server: %v", err)
		return
	}
	defer func() {
		_ = srv.Close()
		removePortFileIfMatches(filepath.Join(storeDir, "api-port"), boundPort)
	}()

	// Connect all already-paired sessions concurrently inside this shared bridge process
	sessionMgr.ConnectAll()

	// Backwards-compatible CLI pairing for the default session when not linked yet
	if defaultSess, derr := sessionMgr.Resolve(""); derr == nil && defaultSess.Client.Store.ID == nil {
		if pairPhone := os.Getenv("PAIR_PHONE"); pairPhone != "" {
			if _, err := defaultSess.PairMgr.requestPairingCode(defaultSess.Client, pairPhone); err != nil {
				logger.Errorf("Failed to request pairing code: %v", err)
			}
		} else if os.Getenv("PAIR_QR") == "1" {
			if err := defaultSess.PairMgr.startQR(defaultSess.Client, true); err != nil {
				logger.Errorf("Failed to start QR pairing: %v", err)
			}
		} else {
			fmt.Println("\nDefault WhatsApp session is not linked yet.")
			fmt.Println("Call session_pair(phone=\"519XXXXXXXX\") from your AI agent to get an 8-digit pairing code,")
			fmt.Println("or start the bridge with PAIR_PHONE=519XXXXXXXX (set PAIR_QR=1 if you prefer QR).")
		}
	}

	// Create a channel to keep the main goroutine alive
	exitChan := make(chan os.Signal, 1)
	signal.Notify(exitChan, syscall.SIGINT, syscall.SIGTERM)

	fmt.Printf("REST server is running on 127.0.0.1:%d (version %s, sessions=%d). Press Ctrl+C to disconnect and exit.\n", boundPort, bridgeVersion, sessionMgr.Count())

	// Wait for termination signal or authenticated local shutdown request (used by auto-updater)
	select {
	case <-exitChan:
	case <-shutdownCh:
		time.Sleep(150 * time.Millisecond)
	}

	fmt.Println("Disconnecting all sessions...")
}

// GetChatName determines the appropriate name for a chat based on JID and other info
func GetChatName(client *whatsmeow.Client, messageStore *MessageStore, jid types.JID, chatJID string, conversation interface{}, sender string, logger waLog.Logger) string {
	// First, check if chat already exists in database with a name
	var existingName string
	err := messageStore.db.QueryRow("SELECT name FROM chats WHERE jid = ?", chatJID).Scan(&existingName)
	if err == nil && existingName != "" {
		// Chat exists with a name, use that
		logger.Infof("Using existing chat name for %s: %s", chatJID, existingName)
		return existingName
	}

	// Need to determine chat name
	var name string

	if jid.Server == "g.us" {
		// This is a group chat
		logger.Infof("Getting name for group: %s", chatJID)

		// Use conversation data if provided (from history sync)
		if conversation != nil {
			// Extract name from conversation if available
			// This uses type assertions to handle different possible types
			var displayName, convName *string
			// Try to extract the fields we care about regardless of the exact type
			v := reflect.ValueOf(conversation)
			if v.Kind() == reflect.Ptr && !v.IsNil() {
				v = v.Elem()

				// Try to find DisplayName field
				if displayNameField := v.FieldByName("DisplayName"); displayNameField.IsValid() && displayNameField.Kind() == reflect.Ptr && !displayNameField.IsNil() {
					dn := displayNameField.Elem().String()
					displayName = &dn
				}

				// Try to find Name field
				if nameField := v.FieldByName("Name"); nameField.IsValid() && nameField.Kind() == reflect.Ptr && !nameField.IsNil() {
					n := nameField.Elem().String()
					convName = &n
				}
			}

			// Use the name we found
			if displayName != nil && *displayName != "" {
				name = *displayName
			} else if convName != nil && *convName != "" {
				name = *convName
			}
		}

		// If we didn't get a name, try group info
		if name == "" {
			if client != nil {
				groupInfo, err := client.GetGroupInfo(context.Background(), jid)
				if err == nil && groupInfo.Name != "" {
					name = groupInfo.Name
				}
			}
			if name == "" {
				// Fallback name for groups
				name = fmt.Sprintf("Group %s", jid.User)
			}
		}

		logger.Infof("Using group name: %s", name)
	} else {
		// This is an individual contact
		logger.Infof("Getting name for contact: %s", chatJID)

		// Just use contact info (full name)
		if client != nil && client.Store != nil && client.Store.Contacts != nil {
			contact, err := client.Store.Contacts.GetContact(context.Background(), jid)
			if err == nil && contact.FullName != "" {
				name = contact.FullName
			}
		}
		if name == "" {
			if sender != "" {
				// Fallback to sender
				name = sender
			} else {
				// Last fallback to JID
				name = jid.User
			}
		}

		logger.Infof("Using contact name: %s", name)
	}

	return name
}

// Handle history sync events
func handleHistorySync(client *whatsmeow.Client, messageStore *MessageStore, historySync *events.HistorySync, logger waLog.Logger) {
	fmt.Printf("Received history sync event with %d conversations\n", len(historySync.Data.Conversations))

	syncedCount := 0
	for _, conversation := range historySync.Data.Conversations {
		// Parse JID from the conversation
		if conversation.ID == nil {
			continue
		}

		chatJID := *conversation.ID

		// Try to parse the JID
		jid, err := types.ParseJID(chatJID)
		if err != nil {
			logger.Warnf("Failed to parse JID %s: %v", chatJID, err)
			continue
		}

		// Get appropriate chat name by passing the history sync conversation directly
		name := GetChatName(client, messageStore, jid, chatJID, conversation, "", logger)

		// Process messages
		messages := conversation.Messages
		if len(messages) > 0 {
			// Update chat with latest message timestamp
			latestMsg := messages[0]
			if latestMsg == nil || latestMsg.Message == nil {
				continue
			}

			// Get timestamp from message info
			timestamp := time.Time{}
			if ts := latestMsg.Message.GetMessageTimestamp(); ts != 0 {
				timestamp = time.Unix(int64(ts), 0)
			} else {
				continue
			}

			messageStore.StoreChat(chatJID, name, timestamp)

			// Store messages
			for _, msg := range messages {
				if msg == nil || msg.Message == nil {
					continue
				}

				// Extract text content (including captions, locations, contacts, polls, audio stickers, wrapped messages)
				var content string
				if msg.Message.Message != nil {
					content = extractTextContent(msg.Message.Message)
				}

				// Extract media info
				var mediaType, filename, url string
				var mediaKey, fileSHA256, fileEncSHA256 []byte
				var fileLength uint64

				if msg.Message.Message != nil {
					mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength = extractMediaInfo(msg.Message.Message)
				}

				// Log the message content for debugging
				logger.Infof("Message content: %v, Media Type: %v", content, mediaType)

				// Capture historical reactions stored in history sync
				if rm := msg.Message.Message.GetReactionMessage(); rm != nil {
					ts := time.Unix(int64(msg.Message.GetMessageTimestamp()), 0)
					rSender := ""
					if parsed, parseErr := client.ParseWebMessage(jid, msg.Message); parseErr == nil {
						rSender = parsed.Info.Sender.ToNonAD().String()
					}
					if rSender == "" && msg.Message.GetKey().GetFromMe() && client.Store.ID != nil {
						rSender = client.Store.ID.ToNonAD().String()
					}
					_ = messageStore.StoreReaction(rm.GetKey().GetID(), chatJID, rSender, rm.GetText(), ts)
					continue
				}

				// Skip messages with no content and no media
				if content == "" && mediaType == "" {
					continue
				}

				isFromMe := msg.Message.GetKey().GetFromMe()
				sender := ""
				parsed, parseErr := client.ParseWebMessage(jid, msg.Message)
				if parseErr == nil {
					sender = parsed.Info.Sender.ToNonAD().String()
				}

				// Store message
				msgID := ""
				if msg.Message.Key != nil && msg.Message.Key.ID != nil {
					msgID = *msg.Message.Key.ID
				}

				// Get message timestamp
				timestamp := time.Time{}
				if ts := msg.Message.GetMessageTimestamp(); ts != 0 {
					timestamp = time.Unix(int64(ts), 0)
				} else {
					continue
				}

				err = messageStore.StoreMessage(
					msgID,
					chatJID,
					sender,
					content,
					timestamp,
					isFromMe,
					mediaType,
					filename,
					url,
					mediaKey,
					fileSHA256,
					fileEncSHA256,
					fileLength,
				)
				if err != nil {
					logger.Warnf("Failed to store history message: %v", err)
				} else {
					if afn, aurl, amk, asha, aenc, alen, asecs, ok := extractStickerAudioInfo(msg.Message.Message); ok {
						_ = messageStore.StoreStickerAudio(msgID, chatJID, afn, aurl, amk, asha, aenc, alen, asecs)
					}
					if qID, qSender, qText, ok := extractQuoteInfo(msg.Message.Message); ok {
						_ = messageStore.StoreQuote(msgID, chatJID, qID, qSender, qText)
					}
					syncedCount++
					// Log successful message storage
					if mediaType != "" {
						logger.Infof("Stored message: [%s] %s -> %s: [%s: %s] %s",
							timestamp.Format("2006-01-02 15:04:05"), sender, chatJID, mediaType, filename, content)
					} else {
						logger.Infof("Stored message: [%s] %s -> %s: %s",
							timestamp.Format("2006-01-02 15:04:05"), sender, chatJID, content)
					}
				}
			}
		}
	}

	fmt.Printf("History sync complete. Stored %d messages.\n", syncedCount)
}

// Request history sync from the server
func requestHistorySync(client *whatsmeow.Client) {
	if client == nil {
		fmt.Println("Client is not initialized. Cannot request history sync.")
		return
	}

	if !client.IsConnected() {
		fmt.Println("Client is not connected. Please ensure you are connected to WhatsApp first.")
		return
	}

	if client.Store.ID == nil {
		fmt.Println("Client is not logged in. Please scan the QR code first.")
		return
	}

	// Build and send a history sync request
	historyMsg := client.BuildHistorySyncRequest(nil, 100)
	if historyMsg == nil {
		fmt.Println("Failed to build history sync request.")
		return
	}

	_, err := client.SendMessage(context.Background(), types.JID{
		Server: "s.whatsapp.net",
		User:   "status",
	}, historyMsg)

	if err != nil {
		fmt.Printf("Failed to request history sync: %v\n", err)
	} else {
		fmt.Println("History sync requested. Waiting for server response...")
	}
}

// analyzeOggOpus tries to extract duration and generate a simple waveform from an Ogg Opus file
func analyzeOggOpus(data []byte) (duration uint32, waveform []byte, err error) {
	// Try to detect if this is a valid Ogg file by checking for the "OggS" signature
	// at the beginning of the file
	if len(data) < 4 || string(data[0:4]) != "OggS" {
		return 0, nil, fmt.Errorf("not a valid Ogg file (missing OggS signature)")
	}

	// Parse Ogg pages to find the last page with a valid granule position
	var lastGranule uint64
	var sampleRate uint32 = 48000 // Default Opus sample rate
	var preSkip uint16 = 0
	var foundOpusHead bool

	// Scan through the file looking for Ogg pages
	for i := 0; i < len(data); {
		// Check if we have enough data to read Ogg page header
		if i+27 >= len(data) {
			break
		}

		// Verify Ogg page signature
		if string(data[i:i+4]) != "OggS" {
			// Skip until next potential page
			i++
			continue
		}

		// Extract header fields
		granulePos := binary.LittleEndian.Uint64(data[i+6 : i+14])
		pageSeqNum := binary.LittleEndian.Uint32(data[i+18 : i+22])
		numSegments := int(data[i+26])

		// Extract segment table
		if i+27+numSegments >= len(data) {
			break
		}
		segmentTable := data[i+27 : i+27+numSegments]

		// Calculate page size
		pageSize := 27 + numSegments
		for _, segLen := range segmentTable {
			pageSize += int(segLen)
		}

		// Check if we're looking at an OpusHead packet (should be in first few pages)
		if !foundOpusHead && pageSeqNum <= 1 {
			// Look for "OpusHead" marker in this page
			pageData := data[i : i+pageSize]
			headPos := bytes.Index(pageData, []byte("OpusHead"))
			if headPos >= 0 && headPos+12 < len(pageData) {
				// Found OpusHead, extract sample rate and pre-skip
				// OpusHead format: Magic(8) + Version(1) + Channels(1) + PreSkip(2) + SampleRate(4) + ...
				headPos += 8 // Skip "OpusHead" marker
				// PreSkip is 2 bytes at offset 10
				if headPos+12 <= len(pageData) {
					preSkip = binary.LittleEndian.Uint16(pageData[headPos+10 : headPos+12])
					sampleRate = binary.LittleEndian.Uint32(pageData[headPos+12 : headPos+16])
					foundOpusHead = true
					fmt.Printf("Found OpusHead: sampleRate=%d, preSkip=%d\n", sampleRate, preSkip)
				}
			}
		}

		// Keep track of last valid granule position
		if granulePos != 0 {
			lastGranule = granulePos
		}

		// Move to next page
		i += pageSize
	}

	if !foundOpusHead {
		fmt.Println("Warning: OpusHead not found, using default values")
	}

	// Calculate duration based on granule position
	if lastGranule > 0 {
		// Formula for duration: (lastGranule - preSkip) / sampleRate
		durationSeconds := float64(lastGranule-uint64(preSkip)) / float64(sampleRate)
		duration = uint32(math.Ceil(durationSeconds))
		fmt.Printf("Calculated Opus duration from granule: %f seconds (lastGranule=%d)\n",
			durationSeconds, lastGranule)
	} else {
		// Fallback to rough estimation if granule position not found
		fmt.Println("Warning: No valid granule position found, using estimation")
		durationEstimate := float64(len(data)) / 2000.0 // Very rough approximation
		duration = uint32(durationEstimate)
	}

	// Make sure we have a reasonable duration (at least 1 second, at most 300 seconds)
	if duration < 1 {
		duration = 1
	} else if duration > 300 {
		duration = 300
	}

	// Generate waveform
	waveform = placeholderWaveform(duration)

	fmt.Printf("Ogg Opus analysis: size=%d bytes, calculated duration=%d sec, waveform=%d bytes\n",
		len(data), duration, len(waveform))

	return duration, waveform, nil
}

// min returns the smaller of x or y
func min(x, y int) int {
	if x < y {
		return x
	}
	return y
}

// placeholderWaveform generates a synthetic waveform for WhatsApp voice messages
// that appears natural with some variability based on the duration
func placeholderWaveform(duration uint32) []byte {
	// WhatsApp expects a 64-byte waveform for voice messages
	const waveformLength = 64
	waveform := make([]byte, waveformLength)

	// Seed the random number generator for consistent results with the same duration
	rand.Seed(int64(duration))

	// Create a more natural looking waveform with some patterns and variability
	// rather than completely random values

	// Base amplitude and frequency - longer messages get faster frequency
	baseAmplitude := 35.0
	frequencyFactor := float64(min(int(duration), 120)) / 30.0

	for i := range waveform {
		// Position in the waveform (normalized 0-1)
		pos := float64(i) / float64(waveformLength)

		// Create a wave pattern with some randomness
		// Use multiple sine waves of different frequencies for more natural look
		val := baseAmplitude * math.Sin(pos*math.Pi*frequencyFactor*8)
		val += (baseAmplitude / 2) * math.Sin(pos*math.Pi*frequencyFactor*16)

		// Add some randomness to make it look more natural
		val += (rand.Float64() - 0.5) * 15

		// Add some fade-in and fade-out effects
		fadeInOut := math.Sin(pos * math.Pi)
		val = val * (0.7 + 0.3*fadeInOut)

		// Center around 50 (typical voice baseline)
		val = val + 50

		// Ensure values stay within WhatsApp's expected range (0-100)
		if val < 0 {
			val = 0
		} else if val > 100 {
			val = 100
		}

		waveform[i] = byte(val)
	}

	return waveform
}
