package main

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/polymorfa/hypermeow"
	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"google.golang.org/protobuf/proto"
)

// privateMessages holds the IDs of login-code messages. They are never written to messages.db nor
// handed to hooks or webhooks: any client allowed to read the chat could use the code otherwise.
var privateMessages = struct {
	sync.Mutex
	ids map[string]time.Time
}{ids: map[string]time.Time{}}

func markPrivateMessage(id string) {
	privateMessages.Lock()
	defer privateMessages.Unlock()
	for old, at := range privateMessages.ids {
		if time.Since(at) > 24*time.Hour {
			delete(privateMessages.ids, old)
		}
	}
	privateMessages.ids[id] = time.Now()
}

func isPrivateMessage(id string) bool {
	privateMessages.Lock()
	defer privateMessages.Unlock()
	_, ok := privateMessages.ids[id]
	return ok
}

// sendLoginCode sends text from a session to its own number, the only possible recipient, and returns
// that number. The text is not stored or logged.
func sendLoginCode(ctx context.Context, sess *WhatsAppSession, text string) (string, error) {
	if strings.TrimSpace(text) == "" || len(text) > 2000 {
		return "", fmt.Errorf("invalid login message")
	}
	client := sess.Client
	if client == nil || client.Store == nil || client.Store.ID == nil || !client.IsLoggedIn() {
		return "", fmt.Errorf("session %q is not connected to WhatsApp", sess.Name)
	}
	own := client.Store.ID.ToNonAD()
	id := client.GenerateMessageID()
	markPrivateMessage(string(id)) // before sending, so an early echo is already excluded
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	if _, err := client.SendMessage(ctx, own, &waProto.Message{Conversation: proto.String(text)}, whatsmeow.SendRequestExtra{ID: id}); err != nil {
		return "", fmt.Errorf("could not send the login code: %w", err)
	}
	return own.User, nil
}
