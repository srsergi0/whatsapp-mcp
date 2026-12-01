// mcp-proxy connects a local stdio client to the shared Bun MCP server.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

const messageLimit = 1 << 20

type relay struct {
	client   *http.Client
	url      string
	token    string
	session  string
	protocol string
}

func (r *relay) request(ctx context.Context, method string, body []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, r.url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+r.token)
	req.Header.Set("Accept", "application/json, text/event-stream")
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	if r.session != "" {
		req.Header.Set("Mcp-Session-Id", r.session)
	}
	if r.protocol != "" {
		req.Header.Set("Mcp-Protocol-Version", r.protocol)
	}
	return r.client.Do(req)
}

func (r *relay) forward(ctx context.Context, msg []byte, out io.Writer) error {
	res, err := r.request(ctx, http.MethodPost, msg)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound && r.session != "" {
		return errors.New("MCP session expired; reconnect the desktop client")
	}
	if res.StatusCode == http.StatusAccepted || res.StatusCode == http.StatusNoContent {
		return nil
	}

	payload, err := io.ReadAll(io.LimitReader(res.Body, messageLimit+1))
	if err != nil {
		return err
	}
	if len(payload) > messageLimit {
		return errors.New("MCP response exceeds the stdio relay size limit")
	}

	var reply struct {
		JSONRPC string `json:"jsonrpc"`
		Result  struct {
			ProtocolVersion string `json:"protocolVersion"`
		} `json:"result"`
	}
	if err := json.Unmarshal(payload, &reply); err != nil || reply.JSONRPC != "2.0" {
		return fmt.Errorf("shared MCP returned HTTP %d without a JSON-RPC response", res.StatusCode)
	}
	if session := res.Header.Get("Mcp-Session-Id"); session != "" && res.StatusCode == http.StatusOK {
		r.session = session
	}
	if reply.Result.ProtocolVersion != "" {
		r.protocol = reply.Result.ProtocolVersion
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, payload); err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, compact.String())
	return err
}

func run(ctx context.Context, in io.Reader, out io.Writer, tokenPath string, port int) error {
	if port < 1 || port > 65535 || tokenPath == "" {
		return errors.New("provide --token-file and a valid --port")
	}
	token, err := os.ReadFile(tokenPath)
	if err != nil {
		return fmt.Errorf("read shared MCP token: %w", err)
	}
	r := relay{
		url:   fmt.Sprintf("http://127.0.0.1:%d/mcp", port),
		token: strings.TrimSpace(string(token)),
		client: &http.Client{
			Timeout: 45 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	defer func() {
		if r.session == "" {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if res, err := r.request(cleanup, http.MethodDelete, nil); err == nil {
			res.Body.Close()
		}
	}()

	lines := bufio.NewScanner(in)
	lines.Buffer(make([]byte, 4096), messageLimit)
	for lines.Scan() {
		msg := bytes.TrimSpace(lines.Bytes())
		if len(msg) == 0 {
			continue
		}
		if err := r.forward(ctx, msg, out); err != nil {
			return err
		}
	}
	return lines.Err()
}

func main() {
	tokenPath := flag.String("token-file", "", "path to the shared MCP token")
	port := flag.Int("port", 3939, "shared MCP loopback port")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		os.Stdin.Close()
	}()

	if err := run(ctx, os.Stdin, os.Stdout, *tokenPath, *port); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
