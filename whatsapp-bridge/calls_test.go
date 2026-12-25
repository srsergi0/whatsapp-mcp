package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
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
	if _, err := sess.Calls.place(context.Background(), "120363000011112222@g.us", false, ""); err == nil {
		t.Fatal("a group must be refused")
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
