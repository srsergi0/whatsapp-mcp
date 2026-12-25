package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/polymorfa/hypermeow"
	"github.com/polymorfa/hypermeow/types"
	waLog "github.com/polymorfa/hypermeow/util/log"
	"github.com/purpshell/meowcaller"
	"github.com/rs/zerolog"
)

const (
	// Call audio outside meowcaller is raw PCM: signed 16-bit little-endian, 16 kHz, mono.
	callFrameBytes = meowcaller.FrameSamples * 2
	maxCallQueue   = 10 * 60 * meowcaller.SampleRate * 2 // ten minutes
	maxCallMessage = 1 << 20
	callListenLag  = 50 // frames (3 s) a slow listener may fall behind before losing audio
)

// callAudio is one call's audio: what is waiting to be said, and who is listening.
// It is the call's meowcaller.AudioSource and AudioSink.
type callAudio struct {
	mu       sync.Mutex
	queue    []byte
	listener chan []byte
	done     chan struct{}
	endOnce  sync.Once
}

func newCallAudio() *callAudio { return &callAudio{done: make(chan struct{})} }

func (a *callAudio) end() { a.endOnce.Do(func() { close(a.done) }) }

// say queues PCM behind whatever is already playing.
func (a *callAudio) say(pcm []byte) error {
	if len(pcm)%2 != 0 {
		return errors.New("call audio must be 16-bit samples (even number of bytes)")
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.queue)+len(pcm) > maxCallQueue {
		return errors.New("call audio queue is full (10 minutes)")
	}
	a.queue = append(a.queue, pcm...)
	return nil
}

func (a *callAudio) clear() {
	a.mu.Lock()
	a.queue = nil
	a.mu.Unlock()
}

// drain waits until the queued audio has been sent, the call ends or the limit passes.
func (a *callAudio) drain(limit time.Duration) {
	deadline := time.After(limit)
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for quiet := 0; quiet < 5; { // half a second more for what is on its way
		select {
		case <-a.done:
			return
		case <-deadline:
			return
		case <-tick.C:
		}
		a.mu.Lock()
		if len(a.queue) < callFrameBytes {
			quiet++
		} else {
			quiet = 0
		}
		a.mu.Unlock()
	}
}

// ReadFrame never blocks: an empty frame makes the call send silence and ask again.
func (a *callAudio) ReadFrame() ([]float32, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := min(len(a.queue), callFrameBytes)
	frame := make([]float32, n/2)
	for i := range frame {
		frame[i] = float32(int16(binary.LittleEndian.Uint16(a.queue[2*i:]))) / 32768
	}
	a.queue = a.queue[n:]
	return frame, nil
}

func (a *callAudio) WriteFrame(frame []float32) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.listener == nil {
		return nil
	}
	pcm := make([]byte, len(frame)*2)
	for i, s := range frame {
		v := s * 32768
		if v > 32767 {
			v = 32767
		} else if v < -32768 {
			v = -32768
		}
		binary.LittleEndian.PutUint16(pcm[2*i:], uint16(int16(v)))
	}
	select {
	case a.listener <- pcm:
	default: // never stall the call for a slow listener
	}
	return nil
}

func (a *callAudio) Close() error { return nil }

func (a *callAudio) listen() (<-chan []byte, func(), error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.listener != nil {
		return nil, nil, errors.New("this call's audio is already connected")
	}
	a.listener = make(chan []byte, callListenLag)
	return a.listener, func() {
		a.mu.Lock()
		a.listener = nil
		a.mu.Unlock()
	}, nil
}

type liveCall struct {
	*meowcaller.Call
	audio     *callAudio
	direction string
	started   time.Time
	accepted  atomic.Bool // the other person picked up an outgoing call
	voice     atomic.Pointer[voiceSession]
}

func (c *liveCall) state() string {
	phase := c.State()
	// meowcaller reports connecting once its audio channel opens, while the phone still rings.
	if phase == meowcaller.CallPhaseConnecting && c.direction == "outgoing" && !c.accepted.Load() {
		phase = meowcaller.CallPhaseRinging
	}
	return callState(phase)
}

// CallManager holds the live calls of one session.
type CallManager struct {
	client   *meowcaller.Client
	wa       *whatsmeow.Client
	dir      string // where voice.json lives
	log      waLog.Logger
	logEvent func(eventType string, data map[string]interface{})
	mu       sync.Mutex
	calls    map[string]*liveCall
}

// newCallManager must run before the WhatsApp client connects.
func newCallManager(client *whatsmeow.Client, dir string, log waLog.Logger, logEvent func(string, map[string]interface{})) *CallManager {
	callLog := zerolog.New(zerolog.ConsoleWriter{Out: os.Stdout, NoColor: true, TimeFormat: time.TimeOnly}).
		Level(zerolog.InfoLevel).With().Timestamp().Str("module", "calls").Logger()
	m := &CallManager{client: meowcaller.NewClient(client, meowcaller.WithLogger(callLog)), wa: client, dir: dir, log: log, logEvent: logEvent, calls: map[string]*liveCall{}}
	if err := m.client.HookError(); err != nil {
		log.Errorf("Calls are unavailable: %v", err)
	}
	m.client.OnIncomingCall(func(call *meowcaller.Call) {
		live := m.track(call, "incoming", nil)
		go m.autoAnswer(live)
	})
	return m
}

// voiceFor connects to the session's voice AI.
func (m *CallManager) voiceFor(ctx context.Context, instructions string, consult bool) (*voiceSession, error) {
	cfg, err := readVoiceConfig(m.dir)
	if err != nil {
		return nil, err
	}
	return openVoice(ctx, cfg, instructions, consult)
}

// talk lets the AI hold the call, and hangs up when it finishes or is lost.
func (m *CallManager) talk(call *liveCall, voice *voiceSession) {
	call.voice.Store(voice)
	info := voiceCallInfo{CallID: call.ID(), Peer: call.Peer().String(), Direction: call.direction}
	err := voice.converse(call.audio, info)
	if err != nil {
		m.log.Errorf("Voice AI lost in call %s: %v", info.CallID, err)
	}
	select {
	case <-call.audio.done:
	default:
		if err := call.Hangup(); err != nil {
			m.log.Warnf("Failed to hang up call %s: %v", info.CallID, err)
		}
	}
	event := map[string]interface{}{"call_id": info.CallID, "chat_jid": info.Peer, "transcript": voice.transcript}
	if err != nil {
		event["error"] = err.Error()
	}
	m.logEvent("call_transcript", event)
}

func (m *CallManager) answerWithVoice(ctx context.Context, call *liveCall, instructions string, consult bool) error {
	voice, err := m.voiceFor(ctx, instructions, consult)
	if err != nil {
		return err
	}
	if err := call.Answer(); err != nil {
		voice.conn.CloseNow()
		return err
	}
	go m.talk(call, voice)
	return nil
}

// wait follows a call for the agent: it returns when the AI asks something, the call ends or the time is up.
func (m *CallManager) wait(id string, limit time.Duration) (map[string]interface{}, error) {
	deadline := time.Now().Add(limit)
	for {
		call, err := m.get(id)
		if err != nil {
			return m.result(id)
		}
		if voice := call.voice.Load(); voice != nil {
			if q, ok := voice.pending(); ok {
				return map[string]interface{}{"status": "question", "question_id": q.ID, "question": q.Text,
					"next_step": "The person is on the line: find the answer quickly, send it with answer_question, then call wait_call again."}, nil
			}
		}
		if time.Now().After(deadline) {
			return map[string]interface{}{"status": call.state(), "next_step": "Nothing to answer yet: call wait_call again."}, nil
		}
		select {
		case <-call.audio.done:
			time.Sleep(time.Second) // the transcript is saved right after
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// result reads how a finished call went.
func (m *CallManager) result(id string) (map[string]interface{}, error) {
	out := map[string]interface{}{}
	err := visitJSONL(filepath.Join(m.dir, "events.jsonl"), func(row map[string]any) {
		if row["call_id"] != id {
			return
		}
		switch row["type"] {
		case "call_end":
			out["status"] = "ended"
		case "call_transcript":
			out["transcript"] = row["transcript"]
			if row["error"] != nil {
				out["error"] = row["error"]
			}
		}
	})
	if err != nil {
		return nil, err
	}
	if out["status"] == nil {
		return nil, fmt.Errorf("unknown call_id %q", id)
	}
	if out["transcript"] == nil {
		out["note"] = "No conversation with the voice AI: not answered, or answered without it."
	}
	return out, nil
}

// autoAnswer lets the AI pick up, only for the callers chosen in voice.json.
func (m *CallManager) autoAnswer(call *liveCall) {
	cfg, err := readVoiceConfig(m.dir)
	if err != nil || len(cfg.Answer) == 0 {
		return
	}
	if _, group := call.GroupState(); group {
		return
	}
	peer := call.Peer()
	if peer.Server == types.HiddenUserServer {
		if peer, err = m.wa.Store.LIDs.GetPNForLID(context.Background(), peer.ToNonAD()); err != nil {
			m.log.Warnf("Cannot tell who is calling in %s: %v", call.ID(), err)
		}
	}
	if peer.Server != types.DefaultUserServer {
		peer.User = "" // unknown number: only "*" covers it
	}
	if !cfg.answers(peer.User) {
		return
	}
	select {
	case <-call.audio.done: // answered on the phone, or the caller gave up
		return
	case <-time.After(time.Duration(cfg.AnswerAfter) * time.Second):
	}
	if call.State() != meowcaller.CallPhaseRinging { // answered with answer_call
		return
	}
	if err := m.answerWithVoice(context.Background(), call, cfg.AnswerInstructions, false); err != nil {
		m.log.Errorf("The voice AI could not answer call %s: %v", call.ID(), err)
	}
}

// track follows a call until it ends. voice, if any, starts talking when the other person picks up.
func (m *CallManager) track(call *meowcaller.Call, direction string, voice *voiceSession) *liveCall {
	live := &liveCall{Call: call, audio: newCallAudio(), direction: direction, started: time.Now()}
	id := call.ID()
	m.mu.Lock()
	m.calls[id] = live
	m.mu.Unlock()

	var once sync.Once
	ended := func(reason string) {
		once.Do(func() {
			m.mu.Lock()
			delete(m.calls, id)
			m.mu.Unlock()
			live.audio.end()
			if voice != nil && !live.accepted.Load() {
				voice.conn.CloseNow()
			}
			m.logEvent("call_end", map[string]interface{}{"call_id": id, "chat_jid": call.Peer().String(), "reason": reason})
		})
	}
	call.OnEnd(ended)
	call.OnPeerAccept(func() {
		live.accepted.Store(true)
		if voice != nil {
			go m.talk(live, voice)
		}
	})
	call.Receive(live.audio)
	call.Play(live.audio)
	// It may have ended before OnEnd was set.
	if call.State() == meowcaller.CallPhaseEnded {
		ended("ended")
	}
	return live
}

func (m *CallManager) get(id string) (*liveCall, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if call := m.calls[id]; call != nil {
		return call, nil
	}
	return nil, fmt.Errorf("no live call with call_id %q (use list_calls)", id)
}

func (m *CallManager) place(ctx context.Context, recipient string, withVoice bool, instructions string) (string, error) {
	if err := m.client.HookError(); err != nil {
		return "", err
	}
	jid, err := parseJID(strings.TrimPrefix(strings.TrimSpace(recipient), "+"))
	if err != nil {
		return "", err
	}
	if jid.User == "" || (jid.Server != types.DefaultUserServer && jid.Server != types.HiddenUserServer) {
		return "", errors.New("only one-to-one calls to a person are supported")
	}
	var voice *voiceSession
	if withVoice {
		if voice, err = m.voiceFor(ctx, instructions, true); err != nil {
			return "", err
		}
	}
	call, err := m.client.Call(ctx, jid.String())
	if err != nil {
		if voice != nil {
			voice.conn.CloseNow()
		}
		return "", err
	}
	m.track(call, "outgoing", voice)
	return call.ID(), nil
}

func (m *CallManager) list() []map[string]interface{} {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []map[string]interface{}{}
	for id, call := range m.calls {
		out = append(out, map[string]interface{}{
			"call_id": id, "peer": call.Peer().String(), "direction": call.direction,
			"state": call.state(), "started": call.started.Format(time.RFC3339),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["call_id"].(string) < out[j]["call_id"].(string) })
	return out
}

func (m *CallManager) hangupAll() {
	m.mu.Lock()
	calls := make([]*liveCall, 0, len(m.calls))
	for _, call := range m.calls {
		calls = append(calls, call)
	}
	m.mu.Unlock()
	for _, call := range calls {
		// A call still ringing here may be answered on the phone; leave it alone.
		if call.direction == "incoming" && call.State() == meowcaller.CallPhaseRinging {
			continue
		}
		if err := call.Hangup(); err != nil {
			m.log.Warnf("Failed to hang up call %s: %v", call.ID(), err)
		}
	}
}

func callState(phase meowcaller.CallPhase) string {
	switch phase {
	case meowcaller.CallPhaseCalling:
		return "calling"
	case meowcaller.CallPhaseRinging:
		return "ringing"
	case meowcaller.CallPhaseConnecting:
		return "connecting"
	case meowcaller.CallPhaseActive:
		return "active"
	case meowcaller.CallPhaseEnded:
		return "ended"
	}
	return "other"
}

// callPCM converts any audio file to call audio.
func callPCM(path string) ([]byte, error) {
	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		return nil, errors.New("playing a file into a call requires ffmpeg in PATH")
	}
	dir, err := os.MkdirTemp("", "wa-call-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	out := filepath.Join(dir, "audio.pcm")
	// One second over the limit, so say() refuses a longer file instead of cutting it.
	output, err := exec.Command(ffmpegPath, "-y", "-i", path, "-vn", "-t", "601",
		"-ar", fmt.Sprint(meowcaller.SampleRate), "-ac", "1", "-c:a", "pcm_s16le", "-f", "s16le", out).CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("failed to convert call audio via ffmpeg: %v (%s)", err, strings.TrimSpace(string(output)))
	}
	pcm, err := os.ReadFile(out)
	if err != nil {
		return nil, err
	}
	if len(pcm) == 0 {
		return nil, errors.New("the file has no audio")
	}
	// Whole frames: a shorter tail would wait for the next audio.
	if rest := len(pcm) % callFrameBytes; rest != 0 {
		pcm = append(pcm, make([]byte, callFrameBytes-rest)...)
	}
	return pcm, nil
}

// registerCallAudio serves a call's live audio at /api/call-audio?session=…&call_id=…
// Binary messages are PCM both ways; the text message "clear" drops the audio not yet played.
func registerCallAudio(mux *http.ServeMux, sessions *SessionManager) {
	mux.HandleFunc("/api/call-audio", func(w http.ResponseWriter, r *http.Request) {
		sess, err := sessions.Resolve(r.URL.Query().Get("session"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		call, err := sess.Calls.get(r.URL.Query().Get("call_id"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		serveCallAudio(w, r, call.audio)
	})
}

func serveCallAudio(w http.ResponseWriter, r *http.Request, audio *callAudio) {
	heard, stop, err := audio.listen()
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	defer stop()
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return // Accept already answered
	}
	defer conn.CloseNow()
	conn.SetReadLimit(maxCallMessage)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go func() {
		defer cancel()
		for {
			kind, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			if kind == websocket.MessageText {
				if string(data) != "clear" {
					conn.Close(websocket.StatusUnsupportedData, `the only text message is "clear"`)
					return
				}
				audio.clear()
			} else if err := audio.say(data); err != nil {
				conn.Close(websocket.StatusPolicyViolation, err.Error())
				return
			}
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case <-audio.done:
			conn.Close(websocket.StatusNormalClosure, "call ended")
			return
		case pcm := <-heard:
			writeCtx, done := context.WithTimeout(ctx, 5*time.Second)
			err := conn.Write(writeCtx, websocket.MessageBinary, pcm)
			done()
			if err != nil {
				return
			}
		}
	}
}
