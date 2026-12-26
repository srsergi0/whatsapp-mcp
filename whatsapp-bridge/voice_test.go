package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func voiceServer(t *testing.T, handle func(ctx context.Context, r *http.Request, conn *websocket.Conn)) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		handle(ctx, r, conn)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// playCall plays the part of the phone: it consumes the queue and reports how much voice was sent.
func playCall(audio *callAudio) func() int {
	stop, spoken := make(chan struct{}), make(chan int, 1)
	go func() {
		n := 0
		for {
			select {
			case <-stop:
				spoken <- n
				return
			case <-time.After(time.Millisecond):
				frame, _ := audio.ReadFrame()
				n += len(frame)
			}
		}
	}()
	return func() int { close(stop); return <-spoken }
}

func TestGeminiVoiceCall(t *testing.T) {
	seen := make(chan string, 1)
	url := voiceServer(t, func(ctx context.Context, r *http.Request, conn *websocket.Conn) {
		if r.URL.Query().Get("key") != "k&1" {
			t.Errorf("key = %q", r.URL.Query().Get("key"))
		}
		_, setup, _ := conn.Read(ctx)
		for _, want := range []string{`"models/gemini-live-1"`, `"voiceName":"Kore"`, "Confirm Friday.", `"end_call"`, time.Now().Format("Monday, 2 January 2006")} {
			if !bytes.Contains(setup, []byte(want)) {
				t.Errorf("setup lacks %s: %s", want, setup)
			}
		}
		if bytes.Contains(setup, []byte("Clinic.")) {
			t.Errorf("the call's instructions must replace the default ones: %s", setup)
		}
		_ = conn.Write(ctx, websocket.MessageText, []byte(`{"setupComplete":{}}`))
		_, begin, _ := conn.Read(ctx)
		if !bytes.Contains(begin, []byte(`{"realtimeInput":{"text":`)) {
			t.Errorf("begin = %s", begin)
		}
		// Nobody has spoken: the AI still hears silence.
		var input struct {
			RealtimeInput struct {
				Audio struct {
					MimeType string
					Data     []byte
				}
			}
		}
		_, first, _ := conn.Read(ctx)
		if err := json.Unmarshal(first, &input); err != nil || input.RealtimeInput.Audio.MimeType != "audio/pcm;rate=16000" ||
			!bytes.Equal(input.RealtimeInput.Audio.Data, make([]byte, callFrameBytes)) {
			t.Errorf("first audio = %.120s", first)
		}
		voice := base64.StdEncoding.EncodeToString(make([]byte, 24000*2)) // one second
		for _, m := range []string{
			`{"serverContent":{"outputTranscription":{"text":"Hola, "}}}`,
			`{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"` + voice + `"}}]},"outputTranscription":{"text":"buenas."}}}`,
			`{"serverContent":{"inputTranscription":{"text":"Confirmo."}}}`,
			`{"toolCall":{"functionCalls":[{"id":"q1","name":"ask_colleague","args":{"question":"Is there parking?"}}]}}`,
		} {
			_ = conn.Write(ctx, websocket.MessageText, []byte(m))
		}
		for { // the conversation goes on until the answer comes
			_, data, err := conn.Read(ctx)
			if err != nil {
				t.Errorf("no answer: %v", err)
				return
			}
			if bytes.Contains(data, []byte("toolResponse")) {
				for _, want := range []string{`"id":"q1"`, `"Yes, at the back."`, `"WHEN_IDLE"`} {
					if !bytes.Contains(data, []byte(want)) {
						t.Errorf("answer lacks %s: %s", want, data)
					}
				}
				break
			}
		}
		for { // and the agent can also speak up on its own
			_, data, err := conn.Read(ctx)
			if err != nil {
				t.Errorf("no message from the agent: %v", err)
				return
			}
			if bytes.Contains(data, []byte(`{"text":"`+voiceColleague+` It is free."}`)) {
				break
			}
		}
		for _, m := range []string{
			`{"toolCall":{"functionCalls":[{"id":"q2","name":"ask_colleague","args":{"question":"Send the price list."}}]}}`,
			`{"toolCall":{"functionCalls":[{"id":"1","name":"end_call"}]}}`,
			// The goodbye keeps arriving after end_call.
			`{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"` + voice + `"}}]}}}`,
			`{"serverContent":{"turnComplete":true}}`,
		} {
			_ = conn.Write(ctx, websocket.MessageText, []byte(m))
		}
		for { // until the call hangs up
			if _, _, err := conn.Read(ctx); err != nil {
				seen <- "closed"
				return
			}
		}
	})

	cfg := &voiceConfig{Provider: "gemini", APIKey: "k&1", Model: geminiModel, Voice: "Kore", URL: url, Instructions: "Clinic."}
	v, err := openVoice(context.Background(), cfg, "Confirm Friday.", true)
	if err != nil {
		t.Fatal(err)
	}
	audio := newCallAudio()
	spoken := playCall(audio)
	go func() { // the agent
		for {
			if q, ok := v.pending(); ok {
				if q.Text != "Is there parking?" || v.answer("other", "x") == nil || v.answer(q.ID, "Yes, at the back.") != nil || v.answer(q.ID, "again") == nil || v.tell("It is free.") != nil {
					t.Errorf("question %+v was not handled once", q)
				}
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	if err := v.converse(audio, voiceCallInfo{Direction: "outgoing"}); err != nil {
		t.Fatal(err)
	}
	if left := v.unanswered(); len(left) != 1 || left[0] != "Send the price list." {
		t.Fatalf("unanswered = %q", left)
	}
	if n := spoken(); n != 2*16000 {
		t.Fatalf("the call played %d samples, want two seconds", n)
	}
	<-seen
	got, _ := json.Marshal(v.transcript)
	if string(got) != `[{"who":"ai","text":"Hola, buenas."},{"who":"person","text":"Confirmo."}]` {
		t.Fatalf("transcript = %s", got)
	}
}

func TestCustomVoiceCall(t *testing.T) {
	url := voiceServer(t, func(ctx context.Context, r *http.Request, conn *websocket.Conn) {
		if r.Header.Get("Authorization") != "Bearer x" {
			t.Errorf("headers = %v", r.Header)
		}
		_, start, _ := conn.Read(ctx)
		if string(start) != `{"type":"start","call_id":"C1","peer":"1@lid","direction":"incoming","instructions":"Be kind.","can_ask":true}` {
			t.Errorf("start = %s", start)
		}
		_ = conn.Write(ctx, websocket.MessageBinary, make([]byte, 60*callFrameBytes))
		_ = conn.Write(ctx, websocket.MessageText, []byte("clear"))
		for { // echo the person's voice, then finish
			_, pcm, err := conn.Read(ctx)
			if err != nil {
				return
			}
			if pcm[1] == 0x40 {
				_ = conn.Write(ctx, websocket.MessageBinary, pcm)
				_ = conn.Write(ctx, websocket.MessageText, []byte("hangup"))
				_, _, _ = conn.Read(ctx)
				time.Sleep(50 * time.Millisecond)
			}
		}
	})
	v, err := openVoice(context.Background(), &voiceConfig{Provider: "custom", URL: url, Headers: map[string]string{"Authorization": "Bearer x"}, Instructions: "Be kind."}, "", true)
	if err != nil {
		t.Fatal(err)
	}
	audio := newCallAudio()
	result := make(chan error, 1)
	go func() { result <- v.converse(audio, voiceCallInfo{CallID: "C1", Peer: "1@lid", Direction: "incoming"}) }()
	time.Sleep(voicePickup + 300*time.Millisecond) // the long audio arrived and was cleared
	frame := make([]float32, callFrameBytes/2)
	frame[0] = 0.5
	_ = audio.WriteFrame(frame)
	time.Sleep(200 * time.Millisecond)
	if n := playCall(audio); true {
		if err := <-result; err != nil {
			t.Fatal(err)
		}
		if got := n(); got != len(frame) {
			t.Fatalf("the call played %d samples, want only the echo", got)
		}
	}
}

func TestVoiceLostAndCallEnded(t *testing.T) {
	cfg := &voiceConfig{Provider: "custom", URL: voiceServer(t, func(ctx context.Context, _ *http.Request, conn *websocket.Conn) {
		_, _, _ = conn.Read(ctx)
		conn.Close(websocket.StatusInternalError, "quota")
	})}
	v, err := openVoice(context.Background(), cfg, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if err := v.converse(newCallAudio(), voiceCallInfo{}); err == nil || !strings.Contains(err.Error(), "quota") {
		t.Fatalf("lost AI: %v", err)
	}

	cfg.URL = voiceServer(t, func(ctx context.Context, _ *http.Request, conn *websocket.Conn) {
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				return
			}
		}
	})
	if v, err = openVoice(context.Background(), cfg, "", false); err != nil {
		t.Fatal(err)
	}
	audio := newCallAudio()
	time.AfterFunc(voicePickup+100*time.Millisecond, audio.end)
	if err := v.converse(audio, voiceCallInfo{}); err != nil {
		t.Fatalf("hung up call: %v", err)
	}

	_, err = openVoice(context.Background(), &voiceConfig{Provider: "gemini", APIKey: "s3cret", URL: "ws://127.0.0.1:1/x"}, "", false)
	if err == nil || strings.Contains(err.Error(), "s3cret") {
		t.Fatalf("connection error must not show the key: %v", err)
	}
}

func TestVoiceConfig(t *testing.T) {
	t.Setenv("GEMINI_API_KEY", "")
	dir := t.TempDir()
	read := func(content string) (*voiceConfig, error) {
		if err := os.WriteFile(filepath.Join(dir, voiceConfigFile), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return readVoiceConfig(dir)
	}
	if _, err := readVoiceConfig(dir); err == nil {
		t.Fatal("a missing file must be an error")
	}
	for _, bad := range []string{`{`, `{}`, `{"provider":"other"}`, `{"provider":"gemini"}`, `{"provider":"custom"}`} {
		if _, err := read(bad); err == nil {
			t.Errorf("%s must be refused", bad)
		}
	}
	cfg, err := read(`{"provider":"gemini","api_key":"k","answer":["+51 900 000 004",""]}`)
	if err != nil || cfg.Model != geminiModel || cfg.URL != geminiLiveURL {
		t.Fatalf("cfg=%+v err=%v", cfg, err)
	}
	if !cfg.answers("51900000004") || cfg.answers("51900000005") || cfg.answers("") {
		t.Fatal("only listed numbers are answered")
	}

	if err := setAutoAnswer(dir, []string{"+51 999 999 999"}, 10, "Take a message.", true); err != nil {
		t.Fatal(err)
	}
	cfg, err = readVoiceConfig(dir)
	if err != nil || cfg.APIKey != "k" || !cfg.answers("51999999999") || cfg.answers("51900000004") || cfg.AnswerAfter != 10 || !cfg.AnswerWithChat || cfg.AnswerInstructions != "Take a message." {
		t.Fatalf("cfg=%+v err=%v", cfg, err)
	}
	if setAutoAnswer(dir, []string{"Ana"}, 0, "", false) == nil || setAutoAnswer(dir, []string{"*"}, 90, "", false) == nil {
		t.Fatal("a name or a long wait must be refused")
	}
	if err := setAutoAnswer(dir, []string{"*"}, 0, "", false); err != nil {
		t.Fatal(err)
	}
	if cfg, _ = readVoiceConfig(dir); !cfg.answers("51900000004") || !cfg.answers("") {
		t.Fatal("* answers everyone")
	}
	if err := setAutoAnswer(dir, nil, 0, "", false); err != nil {
		t.Fatal(err)
	}
	if cfg, _ = readVoiceConfig(dir); cfg.answers("51900000004") {
		t.Fatal("an empty list turns it off")
	}
}

func TestResampler24to16(t *testing.T) {
	// level of a tone after resampling it in uneven pieces, relative to its original level
	level := func(hz float64) float64 {
		in := []byte{}
		for i := 0; i < 24000; i++ {
			in = binary.LittleEndian.AppendUint16(in, uint16(int16(10000*math.Sin(2*math.Pi*hz*float64(i)/24000))))
		}
		var r resampler24to16
		out := []byte{}
		for _, size := range []int{2, 962, 4, 9600, len(in)} {
			size = min(size, len(in))
			out = append(out, r.convert(in[:size])...)
			in = in[size:]
		}
		if len(out) != 32000 {
			t.Fatalf("one second became %d samples", len(out)/2)
		}
		sum := 0.0
		for i := 200; i < len(out); i += 2 {
			s := float64(int16(binary.LittleEndian.Uint16(out[i:])))
			sum += s * s
		}
		return math.Sqrt(sum/float64((len(out)-200)/2)) / (10000 / math.Sqrt2)
	}
	if l := level(1000); l < 0.97 || l > 1.03 {
		t.Errorf("1 kHz level %.3f, want 1", l)
	}
	if l := level(10000); l > 0.05 {
		t.Errorf("10 kHz would come back as noise: level %.3f", l)
	}
}

// People repeat "hello?" until someone speaks; that must not interrupt the AI's opening.
func TestGeminiHearsThePersonOnlyAfterItsOpening(t *testing.T) {
	silent := func(ctx context.Context, conn *websocket.Conn) bool {
		var input struct {
			RealtimeInput struct{ Audio struct{ Data []byte } }
		}
		_, data, err := conn.Read(ctx)
		if err != nil || json.Unmarshal(data, &input) != nil {
			t.Errorf("no audio: %v", err)
		}
		return bytes.Equal(input.RealtimeInput.Audio.Data, make([]byte, callFrameBytes))
	}
	audio := newCallAudio()
	url := voiceServer(t, func(ctx context.Context, r *http.Request, conn *websocket.Conn) {
		defer audio.end()
		_, _, _ = conn.Read(ctx)
		_ = conn.Write(ctx, websocket.MessageText, []byte(`{"setupComplete":{}}`))
		_, _, _ = conn.Read(ctx)
		for i := 0; i < 10; i++ {
			if !silent(ctx, conn) {
				t.Error("the person was heard before the opening")
				return
			}
		}
		_ = conn.Write(ctx, websocket.MessageText, []byte(`{"serverContent":{"turnComplete":true}}`))
		for silent(ctx, conn) {
			if ctx.Err() != nil {
				t.Error("the person was never heard after the opening")
				return
			}
		}
	})
	v, err := openVoice(context.Background(), &voiceConfig{Provider: "gemini", APIKey: "k", Model: geminiModel, URL: url}, "Hi.", true)
	if err != nil {
		t.Fatal(err)
	}
	defer playCall(audio)()
	go func() {
		loud := make([]float32, callFrameBytes/2)
		for i := range loud {
			loud[i] = 0.5
		}
		for {
			select {
			case <-audio.done:
				return
			case <-time.After(20 * time.Millisecond):
				_ = audio.WriteFrame(loud)
			}
		}
	}()
	if err := v.converse(audio, voiceCallInfo{Direction: "outgoing"}); err != nil {
		t.Fatal(err)
	}
}

// A question must not keep the person waiting when no agent follows the call.
func TestVoiceQuestionWithoutAgent(t *testing.T) {
	old := voiceFollowLimit
	voiceFollowLimit = 50 * time.Millisecond
	defer func() { voiceFollowLimit = old }()
	replies := make(chan string, 2)
	url := voiceServer(t, func(ctx context.Context, r *http.Request, conn *websocket.Conn) {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			replies <- string(data)
		}
	})
	for _, followed := range []bool{false, true} {
		v, err := openVoice(context.Background(), &voiceConfig{Provider: "custom", URL: url}, "Hi.", true)
		if err != nil {
			t.Fatal(err)
		}
		v.followed.Store(followed)
		v.ask(voiceQuestion{ID: "q1", Text: "Where?"})
		select {
		case got := <-replies:
			if followed || !strings.Contains(got, "Nobody has answered") {
				t.Fatalf("followed=%v, reply = %s", followed, got)
			}
		case <-time.After(500 * time.Millisecond):
			if !followed {
				t.Fatal("the AI was left waiting")
			}
		}
		if left := v.unanswered(); len(left) != 1 {
			t.Fatalf("unanswered = %q", left)
		}
		v.conn.CloseNow()
	}
}
