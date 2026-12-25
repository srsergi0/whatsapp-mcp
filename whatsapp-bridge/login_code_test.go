package main

import (
	"context"
	"testing"
	"time"

	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/types"
	"github.com/polymorfa/hypermeow/types/events"
	waLog "github.com/polymorfa/hypermeow/util/log"
	"google.golang.org/protobuf/proto"
)

func TestLoginCodeMessagesAreNeverStored(t *testing.T) {
	mgr, err := NewSessionManager(t.TempDir(), waLog.Noop, waLog.Noop)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.ShutdownAll()
	sess, _ := mgr.Resolve("")

	own := types.NewJID("51900000001", types.DefaultUserServer)
	echo := func(id string) *events.Message {
		return &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: own, Sender: own, IsFromMe: true},
				ID:            id, Timestamp: time.Now(),
			},
			Message: &waProto.Message{Conversation: proto.String("codigo 12345678")},
		}
	}
	markPrivateMessage("SECRET1")
	handleMessageWithHooks(sess.Client, sess.Store, sess.Name, nil, echo("SECRET1"), waLog.Noop)
	handleMessageWithHooks(sess.Client, sess.Store, sess.Name, nil, echo("NORMAL1"), waLog.Noop)

	var secret, normal int
	_ = sess.Store.db.QueryRow(`SELECT count(*) FROM messages WHERE id = 'SECRET1'`).Scan(&secret)
	_ = sess.Store.db.QueryRow(`SELECT count(*) FROM messages WHERE id = 'NORMAL1'`).Scan(&normal)
	if secret != 0 || normal != 1 {
		t.Fatalf("stored login code rows=%d, normal rows=%d; want 0 and 1", secret, normal)
	}
}

func TestSendLoginCodeNeedsALinkedSession(t *testing.T) {
	mgr, err := NewSessionManager(t.TempDir(), waLog.Noop, waLog.Noop)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.ShutdownAll()
	sess, _ := mgr.Resolve("")
	if _, err := sendLoginCode(context.Background(), sess, "codigo"); err == nil {
		t.Fatal("expected an error for a session that is not linked")
	}
	if _, err := sendLoginCode(context.Background(), sess, " "); err == nil {
		t.Fatal("expected an error for an empty message")
	}
}
