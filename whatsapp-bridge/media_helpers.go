package main

import (
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

// prepareStickerAudioBytes loads and prepares audio for a WhatsApp Audio Sticker (preferring Ogg Opus).
func prepareStickerAudioBytes(audioPath string) ([]byte, string, uint32, []byte, error) {
	data, err := os.ReadFile(audioPath)
	if err != nil {
		return nil, "", 0, nil, err
	}

	// Already Ogg container
	if len(data) >= 4 && string(data[0:4]) == "OggS" {
		secs, wf, aerr := analyzeOggOpus(data)
		if aerr != nil {
			secs = 3
			wf = placeholderWaveform(secs)
		}
		return data, "audio/ogg; codecs=opus", secs, wf, nil
	}

	// Prefer transcoding non-Ogg audio (.mp3/.wav/.m4a) to Ogg Opus when ffmpeg is installed
	if ffmpegPath, lookErr := exec.LookPath("ffmpeg"); lookErr == nil {
		tmpDir, tmpErr := os.MkdirTemp("", "wa-sticker-audio-*")
		if tmpErr == nil {
			defer os.RemoveAll(tmpDir)
			outPath := filepath.Join(tmpDir, "audio.ogg")
			args := []string{"-y", "-i", audioPath, "-vn", "-c:a", "libopus", "-ar", "48000", "-ac", "1", "-b:a", "64k", "-f", "ogg", outPath}
			if _, runErr := exec.Command(ffmpegPath, args...).CombinedOutput(); runErr == nil {
				if oggBytes, readErr := os.ReadFile(outPath); readErr == nil && len(oggBytes) >= 4 {
					secs, wf, aerr := analyzeOggOpus(oggBytes)
					if aerr != nil {
						secs = 3
						wf = placeholderWaveform(secs)
					}
					return oggBytes, "audio/ogg; codecs=opus", secs, wf, nil
				}
			}
		}
	}

	mimeType, _, ok := audioMimeForExt(filepath.Ext(audioPath))
	if !ok {
		mimeType = "audio/ogg; codecs=opus"
	}
	secs := uint32(len(data) / 8000)
	if secs < 1 {
		secs = 1
	} else if secs > 60 {
		secs = 60
	}
	return data, mimeType, secs, placeholderWaveform(secs), nil
}
