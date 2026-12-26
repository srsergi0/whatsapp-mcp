package main

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/polymorfa/hypermeow/types"
	waLog "github.com/polymorfa/hypermeow/util/log"
	"github.com/purpshell/meowcaller"
)

// meowcaller reaches into the WhatsApp client by reflection: an update of either library can break calls silently.
func TestCallsAvailableWithThisClient(t *testing.T) {
	mgr, err := NewSessionManager(t.TempDir(), waLog.Noop, waLog.Noop)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.ShutdownAll()
	sess, err := mgr.Resolve("")
	if err != nil {
		t.Fatal(err)
	}
	if err := sess.Calls.client.HookError(); err != nil {
		t.Fatal(err)
	}
	if _, err := sess.Calls.place(context.Background(), "status@broadcast", false, ""); err == nil || !strings.Contains(err.Error(), "a person or a group") {
		t.Fatalf("only people and groups can be called: %v", err)
	}
	if _, err := sess.Calls.get("missing"); err == nil {
		t.Fatal("an unknown call must be refused")
	}
}

func TestCallAudioSocket(t *testing.T) {
	audio := newCallAudio()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { serveCallAudio(w, r, audio) }))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	if _, resp, err := websocket.Dial(ctx, srv.URL, nil); err == nil || resp.StatusCode != http.StatusConflict {
		t.Fatalf("second listener: err=%v", err)
	}

	// The peer's voice reaches the socket, clipped instead of wrapped.
	_ = audio.WriteFrame([]float32{0, 0.5, 2, -2})
	if _, got, err := conn.Read(ctx); err != nil || !bytes.Equal(got, []byte{0, 0, 0, 0x40, 0xff, 0x7f, 0, 0x80}) {
		t.Fatalf("heard %x, %v", got, err)
	}

	queued := func() int { audio.mu.Lock(); defer audio.mu.Unlock(); return len(audio.queue) }
	waitQueue := func(want int) {
		t.Helper()
		for queued() != want {
			if ctx.Err() != nil {
				t.Fatalf("queue has %d bytes, want %d", queued(), want)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	// What the socket sends reaches the call, in frames; then silence without blocking.
	pcm := make([]byte, callFrameBytes+2)
	pcm[1] = 0x40
	_ = conn.Write(ctx, websocket.MessageBinary, pcm)
	waitQueue(len(pcm))
	if frame, err := audio.ReadFrame(); err != nil || len(frame) != meowcaller.FrameSamples || frame[0] != 0.5 {
		t.Fatalf("frame len=%d err=%v", len(frame), err)
	}
	if frame, _ := audio.ReadFrame(); len(frame) != 1 {
		t.Fatalf("tail len=%d", len(frame))
	}
	if frame, err := audio.ReadFrame(); err != nil || len(frame) != 0 {
		t.Fatalf("silence: len=%d err=%v", len(frame), err)
	}
	_ = conn.Write(ctx, websocket.MessageBinary, pcm)
	waitQueue(len(pcm))
	_ = conn.Write(ctx, websocket.MessageText, []byte("clear"))
	waitQueue(0)

	if audio.say([]byte{1}) == nil || audio.say(make([]byte, maxCallQueue+2)) == nil {
		t.Fatal("odd or oversized audio must be refused")
	}

	audio.end()
	if _, _, err := conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("the socket must close with the call: %v", err)
	}
}

func TestCallPCMConvertsFiles(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not installed")
	}
	file := filepath.Join(t.TempDir(), "tone.mp3")
	if out, err := exec.Command(ffmpeg, "-f", "lavfi", "-i", "sine=duration=1", "-ar", "44100", "-ac", "2", file).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	pcm, err := callPCM(file)
	if err != nil || len(pcm)%callFrameBytes != 0 || len(pcm) < 31000 || len(pcm) > 36000 {
		t.Fatalf("len=%d err=%v", len(pcm), err)
	}
}

func TestCallMessages(t *testing.T) {
	store, err := NewMessageStoreAt(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ana := []string{"900@lid", "51900000004@s.whatsapp.net"}
	set := func(chat, message string, life time.Duration) {
		t.Helper()
		if err := store.setCallMessage(chat, message, life); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(want string) {
		t.Helper()
		got, err := store.callMessage(ana)
		if err != nil || (want == "") != (got == "") || !strings.Contains(got, want) {
			t.Fatalf("got %q, err %v; want %q", got, err, want)
		}
	}
	expect("")
	set("901@lid", "for someone else", time.Hour)
	expect("")
	set("51900000004@s.whatsapp.net", "The meeting is at 6.", time.Hour)
	set("51900000004@s.whatsapp.net", "The meeting is at 7.", time.Hour)
	expect("The meeting is at 7.")
	if got, _ := store.callMessage(ana); strings.Contains(got, "at 6") {
		t.Fatal("a new message replaces the old one")
	}
	set("51900000004@s.whatsapp.net", "Too late.", -time.Hour)
	expect("")
	set("900@lid", "Bring the papers.", time.Hour)
	expect("Bring the papers.")
	set("900@lid", "", time.Hour)
	expect("")
}

func TestCallContextAndNotes(t *testing.T) {
	store, err := NewMessageStoreAt(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	const phone, lid, other = "51900000004@s.whatsapp.net", "900@lid", "901@lid"
	start := time.Now().Add(-time.Hour)
	add := func(chat, name, id, text string, minute int, mine bool, media string) {
		t.Helper()
		at := start.Add(time.Duration(minute) * time.Minute)
		if err := store.StoreChat(chat, name, at); err != nil {
			t.Fatal(err)
		}
		if err := store.StoreMessage(id, chat, chat, text, at, mine, media, "", "", nil, nil, nil, 0); err != nil {
			t.Fatal(err)
		}
	}
	add(phone, "Ana", "1", "How much is it?", 1, false, "")
	add(lid, "", "2", "2000 soles", 2, true, "")
	add(lid, "", "3", "", 3, false, "image")
	add(other, "Luis", "4", "SECRET of another client", 4, false, "")

	context, chat, err := store.callContext("Ana", []string{lid, phone})
	if err != nil || chat != lid {
		t.Fatalf("chat=%q err=%v", chat, err)
	}
	asked, answered, image := strings.Index(context, "Caller: How much is it?"), strings.Index(context, "Owner: 2000 soles"), strings.Index(context, "Caller: [image]")
	if asked < 0 || answered < asked || image < answered || !strings.Contains(context, "Name on WhatsApp: Ana.") || strings.Contains(context, "SECRET") {
		t.Fatalf("context = %s", context)
	}

	for text, want := range map[string]string{
		"Mi clave 3656":                             "[hidden: may contain a password or code]",
		"El código es 482913":                       "[hidden: may contain a password or code]",
		"usa gsk_FAKEfakeFAKEfake1234567890 porfa":  "usa [hidden] porfa",
		"orca://pair?code=eyJ2IjoyLCJlbmRwb2ludCI6": "[hidden: may contain a password or code]",
		"La pintura, y un decodificador":            "La pintura, y un decodificador",
		"El martes a las 4, son 1500 soles":         "El martes a las 4, son 1500 soles",
	} {
		if got := hideSecrets(text); got != want {
			t.Errorf("hideSecrets(%q) = %q", text, got)
		}
	}

	// Notes reach the agent like any incoming message, and the next call knows about this one.
	m := &CallManager{store: store, log: waLog.Noop}
	m.note(lid, "start-C1", startedNote("C1"))
	m.note(lid, "end-C1", endedNote("C1", []transcriptLine{{"ai", "Hola."}, {"person", " Llego a las 10."}}, []string{"Mandar la lista."}))
	context, _, _ = store.callContext("Ana", []string{lid, phone})
	if !strings.Contains(context, "call_id=C1)") || !strings.Contains(context, "sin resolver: Mandar la lista.") || !strings.Contains(context, "IA: Hola.\nPersona: Llego a las 10.") || !strings.Contains(context, "Name on WhatsApp: Ana.") {
		t.Fatalf("context = %s", context)
	}

	// A long chat keeps the newest messages.
	for i := 0; i < 60; i++ {
		add(lid, "", fmt.Sprintf("long%d", i), fmt.Sprintf("n%d %s", i, strings.Repeat("ñ", 3000)), 100+i, false, "")
	}
	context, _, _ = store.callContext("Ana", []string{lid, phone})
	if len(context) > callContextChars+1000 || !strings.Contains(context, "n59 ") || strings.Contains(context, "n0 ") || !utf8.ValidString(context) {
		t.Fatalf("a long chat gave %d bytes", len(context))
	}

	if context, chat, err = store.callContext("", []string{"902@lid"}); err != nil || chat != "902@lid" || !strings.Contains(context, "no earlier messages") {
		t.Fatalf("unknown caller: chat=%q err=%v context=%s", chat, err, context)
	}
}

func TestOthersConnected(t *testing.T) {
	person := func(user, state string) meowcaller.GroupCallParticipant {
		return meowcaller.GroupCallParticipant{JID: types.NewJID(user, types.HiddenUserServer), State: state}
	}
	me := person("100", "connected")
	for name, tc := range map[string]struct {
		people []meowcaller.GroupCallParticipant
		want   bool
	}{
		"somebody is in":    {[]meowcaller.GroupCallParticipant{me, person("200", "connected"), person("300", "ringing")}, true},
		"everybody left":    {[]meowcaller.GroupCallParticipant{me, person("200", "terminated")}, false},
		"only this account": {[]meowcaller.GroupCallParticipant{me}, false},
		"no roster":         {nil, false},
	} {
		if got := othersConnected(meowcaller.GroupCallState{Participants: tc.people}, "100", "51900000001"); got != tc.want {
			t.Errorf("%s: got %v", name, got)
		}
	}
}
