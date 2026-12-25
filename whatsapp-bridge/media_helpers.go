package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/polymorfa/hypermeow"
	waProto "github.com/polymorfa/hypermeow/binary/proto"
	"github.com/polymorfa/hypermeow/types"
)

// isWebP checks whether data has a valid RIFF/WEBP container header.
func isWebP(data []byte) bool {
	return len(data) >= 12 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP"
}

// isAnimatedWebP inspects RIFF chunks for VP8X animation flag or an ANIM chunk.
func isAnimatedWebP(data []byte) bool {
	if !isWebP(data) {
		return false
	}
	offset := 12
	for offset+8 <= len(data) {
		fourCC := string(data[offset : offset+4])
		chunkSize := int(binary.LittleEndian.Uint32(data[offset+4 : offset+8]))
		payloadStart := offset + 8
		if fourCC == "ANIM" {
			return true
		}
		if fourCC == "VP8X" && payloadStart < len(data) {
			// Bit 1 (0x02) of VP8X flags indicates animation.
			if (data[payloadStart] & 0x02) != 0 {
				return true
			}
		}
		if chunkSize < 0 {
			break
		}
		next := payloadStart + chunkSize
		if chunkSize%2 == 1 {
			next++ // RIFF chunks are padded to even byte boundaries
		}
		if next <= offset || next > len(data) {
			break
		}
		offset = next
	}
	return false
}

// replaceFileExt swaps the extension on a filename cleanly (e.g. "photo.jpg" + ".webp" -> "photo.webp").
func replaceFileExt(name, newExt string) string {
	clean := sanitizeFilename(name)
	if !strings.HasPrefix(newExt, ".") {
		newExt = "." + newExt
	}
	ext := filepath.Ext(clean)
	if strings.EqualFold(ext, newExt) {
		return clean
	}
	base := strings.TrimSuffix(clean, ext)
	if base == "" {
		base = "file"
	}
	return base + newExt
}

// audioMimeForExt maps common audio file extensions to MIME type and whether they should be sent as voice notes (PTT).
func audioMimeForExt(ext string) (mimeType string, isVoiceNote bool, ok bool) {
	switch strings.TrimPrefix(strings.ToLower(strings.TrimSpace(ext)), ".") {
	case "ogg", "opus":
		return "audio/ogg; codecs=opus", true, true
	case "mp3":
		return "audio/mpeg", false, true
	case "m4a", "aac":
		return "audio/mp4", false, true
	case "wav":
		return "audio/wav", false, true
	case "flac":
		return "audio/flac", false, true
	default:
		return "", false, false
	}
}

// detectImageOrVideoMime determines whether a media file is a video or image and returns its MIME type.
func detectImageOrVideoMime(mediaPath string) (isVideo bool, mimeType string) {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(mediaPath)), ".")
	switch ext {
	case "mp4":
		return true, "video/mp4"
	case "mov":
		return true, "video/quicktime"
	case "avi":
		return true, "video/avi"
	case "mkv":
		return true, "video/x-matroska"
	case "webm":
		return true, "video/webm"
	case "3gp":
		return true, "video/3gpp"
	case "png":
		return false, "image/png"
	case "webp":
		return false, "image/webp"
	case "gif":
		return false, "image/gif"
	default:
		return false, "image/jpeg"
	}
}

// prepareStickerBytes returns valid WebP bytes and whether the sticker is animated.
// Non-WebP inputs (.png, .jpg, .gif, etc.) are automatically converted to 512x512 WebP when ffmpeg is available.
func prepareStickerBytes(mediaPath string) ([]byte, bool, error) {
	data, err := os.ReadFile(mediaPath)
	if err != nil {
		return nil, false, err
	}
	if isWebP(data) {
		return data, isAnimatedWebP(data), nil
	}

	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		return nil, false, fmt.Errorf("sticker must be a .webp file (or install ffmpeg in PATH for automatic conversion from %s)", filepath.Ext(mediaPath))
	}

	tmpDir, err := os.MkdirTemp("", "wa-sticker-*")
	if err != nil {
		return nil, false, fmt.Errorf("failed to create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	outPath := filepath.Join(tmpDir, "sticker.webp")
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(mediaPath)), ".")
	isAnimInput := ext == "gif" || ext == "mp4" || ext == "webm" || ext == "mov"

	args := []string{"-y", "-i", mediaPath}
	if isAnimInput {
		args = append(args,
			"-t", "10",
			"-vf", "fps=15,scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
			"-c:v", "libwebp",
			"-loop", "0",
			"-an",
			"-q:v", "75",
			outPath,
		)
	} else {
		args = append(args,
			"-vf", "scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
			"-vframes", "1",
			"-c:v", "libwebp",
			"-q:v", "80",
			outPath,
		)
	}

	if output, runErr := exec.Command(ffmpegPath, args...).CombinedOutput(); runErr != nil {
		return nil, false, fmt.Errorf("failed to convert sticker to WebP via ffmpeg: %v (%s)", runErr, strings.TrimSpace(string(output)))
	}
	webpBytes, err := os.ReadFile(outPath)
	if err != nil {
		return nil, false, fmt.Errorf("failed to read converted WebP sticker: %w", err)
	}
	return webpBytes, isAnimatedWebP(webpBytes), nil
}

// prepareVoiceNoteBytes converts any audio file (.mp3, .wav, .m4a, .flac, .ogg, .opus) into Ogg Opus suitable for WhatsApp PTT voice notes.
func prepareVoiceNoteBytes(audioPath string) ([]byte, uint32, []byte, error) {
	data, err := os.ReadFile(audioPath)
	if err != nil {
		return nil, 0, nil, err
	}
	if len(data) >= 4 && string(data[0:4]) == "OggS" {
		secs, wf, aerr := analyzeOggOpus(data)
		if aerr != nil {
			secs = estimateAudioSeconds(len(data), 2000)
			wf = placeholderWaveform(secs)
		}
		return data, secs, wf, nil
	}

	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		return nil, 0, nil, fmt.Errorf("voice_note requires an .ogg/.opus file or ffmpeg in PATH to convert %s", filepath.Ext(audioPath))
	}

	tmpDir, err := os.MkdirTemp("", "wa-ptt-*")
	if err != nil {
		return nil, 0, nil, fmt.Errorf("failed to create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	outPath := filepath.Join(tmpDir, "voice.ogg")
	args := []string{"-y", "-i", audioPath, "-vn", "-c:a", "libopus", "-ar", "48000", "-ac", "1", "-b:a", "64k", "-f", "ogg", outPath}
	if output, runErr := exec.Command(ffmpegPath, args...).CombinedOutput(); runErr != nil {
		return nil, 0, nil, fmt.Errorf("failed to convert audio to Ogg Opus via ffmpeg: %v (%s)", runErr, strings.TrimSpace(string(output)))
	}
	oggBytes, err := os.ReadFile(outPath)
	if err != nil {
		return nil, 0, nil, fmt.Errorf("failed to read converted Ogg Opus file: %w", err)
	}
	secs, wf, aerr := analyzeOggOpus(oggBytes)
	if aerr != nil {
		secs = estimateAudioSeconds(len(oggBytes), 2000)
		wf = placeholderWaveform(secs)
	}
	return oggBytes, secs, wf, nil
}

// prepareStickerAudioBytes loads and prepares audio for a WhatsApp Audio Sticker (preferring Ogg Opus).
func prepareStickerAudioBytes(audioPath string) ([]byte, string, uint32, []byte, error) {
	if oggBytes, secs, wf, err := prepareVoiceNoteBytes(audioPath); err == nil {
		return oggBytes, "audio/ogg; codecs=opus", secs, wf, nil
	}
	data, err := os.ReadFile(audioPath)
	if err != nil {
		return nil, "", 0, nil, err
	}
	mimeType, _, ok := audioMimeForExt(filepath.Ext(audioPath))
	if !ok {
		mimeType = "audio/ogg; codecs=opus"
	}
	secs := estimateAudioSeconds(len(data), 8000)
	return data, mimeType, secs, placeholderWaveform(secs), nil
}

// prepareGifVideoBytes converts .gif to a WhatsApp-playable H.264 MP4 (or passes through .mp4) for GifPlayback=true.
// Returns (mp4Bytes, true, nil) on success, or (nil, false, nil) if .gif cannot be converted because ffmpeg is missing.
func prepareGifVideoBytes(mediaPath string) ([]byte, bool, error) {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(mediaPath)), ".")
	if ext == "mp4" {
		data, err := os.ReadFile(mediaPath)
		if err != nil {
			return nil, false, err
		}
		return data, true, nil
	}
	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		return nil, false, nil
	}
	tmpDir, err := os.MkdirTemp("", "wa-gif-*")
	if err != nil {
		return nil, false, fmt.Errorf("failed to create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	outPath := filepath.Join(tmpDir, "anim.mp4")
	args := []string{
		"-y", "-i", mediaPath,
		"-movflags", "faststart",
		"-pix_fmt", "yuv420p",
		"-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
		"-an",
		"-c:v", "libx264",
		"-crf", "26",
		"-preset", "veryfast",
		outPath,
	}
	if output, runErr := exec.Command(ffmpegPath, args...).CombinedOutput(); runErr != nil {
		return nil, false, fmt.Errorf("failed to convert GIF to MP4 via ffmpeg: %v (%s)", runErr, strings.TrimSpace(string(output)))
	}
	mp4Bytes, err := os.ReadFile(outPath)
	if err != nil {
		return nil, false, fmt.Errorf("failed to read converted GIF MP4: %w", err)
	}
	return mp4Bytes, true, nil
}

func estimateAudioSeconds(byteLen, bytesPerSec int) uint32 {
	if bytesPerSec <= 0 {
		bytesPerSec = 4000
	}
	secs := uint32(byteLen / bytesPerSec)
	if secs < 1 {
		return 1
	}
	if secs > 300 {
		return 300
	}
	return secs
}

// extractStickerAudioInfo extracts embedded audio download metadata from a StickerMessage / AudioStickerMessage.
func extractStickerAudioInfo(msg *waProto.Message) (filename, url string, mediaKey, fileSHA256, fileEncSHA256 []byte, fileLength uint64, seconds uint32, ok bool) {
	msg = unwrapMessage(msg)
	if msg == nil {
		return "", "", nil, nil, nil, 0, 0, false
	}
	stk := msg.GetStickerMessage()
	if stk == nil {
		return "", "", nil, nil, nil, 0, 0, false
	}
	aud := stk.GetAudioMessage()
	if aud == nil {
		return "", "", nil, nil, nil, 0, 0, false
	}
	loc := preferredMediaLocation(aud.GetURL(), aud.GetDirectPath())
	if loc == "" || len(aud.GetMediaKey()) == 0 {
		return "", "", nil, nil, nil, 0, 0, false
	}
	return "sticker_audio_" + time.Now().Format("20060102_150405") + ".ogg",
		loc, aud.GetMediaKey(), aud.GetFileSHA256(), aud.GetFileEncSHA256(), aud.GetFileLength(), aud.GetSeconds(), true
}

// resolveMentionJIDs builds a deduplicated MentionedJID list for WhatsApp ContextInfo.
// For groups, mentionAll includes all participants except the sender's own JID/LID, and explicit mentions
// are matched against group participants (supporting both PN and LID group addressing).
func resolveMentionJIDs(ctx context.Context, client *whatsmeow.Client, chat types.JID, explicitMentions []string, mentionAll bool) ([]string, error) {
	if !mentionAll && len(explicitMentions) == 0 {
		return nil, nil
	}

	var participants []types.GroupParticipant
	if chat.Server == types.GroupServer && client != nil {
		if info, err := client.GetGroupInfo(ctx, chat); err == nil && info != nil {
			participants = info.Participants
		} else if mentionAll {
			return nil, fmt.Errorf("failed to fetch group participants for mention_all: %w", err)
		}
	}

	ownPN := ""
	ownLID := ""
	if client != nil && client.Store != nil {
		if client.Store.ID != nil {
			ownPN = client.Store.ID.ToNonAD().String()
		}
		if !client.Store.LID.IsEmpty() {
			ownLID = client.Store.LID.ToNonAD().String()
		}
	}

	seen := map[string]struct{}{}
	out := []string{}
	add := func(jidStr string) {
		jidStr = strings.TrimSpace(jidStr)
		if jidStr == "" {
			return
		}
		if _, exists := seen[jidStr]; exists {
			return
		}
		seen[jidStr] = struct{}{}
		out = append(out, jidStr)
	}

	if mentionAll && len(participants) > 0 {
		for _, p := range participants {
			pJID := p.JID.ToNonAD().String()
			pPN := ""
			if !p.PhoneNumber.IsEmpty() {
				pPN = p.PhoneNumber.ToNonAD().String()
			}
			if (ownPN != "" && (pJID == ownPN || pPN == ownPN)) || (ownLID != "" && pJID == ownLID) {
				continue
			}
			add(pJID)
		}
	}

	for _, raw := range explicitMentions {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		parsed, err := parseJID(raw)
		if err != nil {
			continue
		}
		canonical := parsed.ToNonAD().String()
		matched := canonical
		for _, p := range participants {
			pJID := p.JID.ToNonAD().String()
			pPN := ""
			if !p.PhoneNumber.IsEmpty() {
				pPN = p.PhoneNumber.ToNonAD().String()
			}
			if pJID == canonical || (pPN != "" && pPN == canonical) {
				matched = pJID
				break
			}
		}
		add(matched)
	}

	return out, nil
}
