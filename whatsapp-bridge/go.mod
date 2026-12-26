module whatsapp-client

go 1.26.0

require (
	github.com/coder/websocket v1.8.15
	github.com/mattn/go-sqlite3 v1.14.53
	github.com/mdp/qrterminal v1.0.1
	github.com/polymorfa/hypermeow v0.0.0-20261221141218-16af0ec7cff6
	github.com/purpshell/meowcaller v0.0.0-20261208073839-59cb69003f2b
	google.golang.org/protobuf v1.36.12
)

require (
	github.com/cloudflare/circl v1.6.5 // indirect
	github.com/hajimehoshi/go-mp3 v0.3.4 // indirect
	github.com/pion/datachannel v1.6.0 // indirect
	github.com/pion/dtls/v3 v3.1.2 // indirect
	github.com/pion/logging v0.2.4 // indirect
	github.com/pion/opus v0.1.0 // indirect
	github.com/pion/randutil v0.1.0 // indirect
	github.com/pion/sctp v1.9.4 // indirect
	github.com/pion/transport/v4 v4.0.1 // indirect
	github.com/polymorfa/libsignal-protocol-go v0.2.3-0.20261204115741-f1acc0eb51ba // indirect
)

require (
	filippo.io/edwards25519 v1.2.0 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/mattn/go-colorable v0.1.14 // indirect
	github.com/mattn/go-isatty v0.0.20 // indirect
	github.com/petermattis/goid v0.0.0-20261109124353-7cfa343ad0ab // indirect
	github.com/rs/zerolog v1.35.1
	go.mau.fi/util v0.11.1 // indirect
	golang.org/x/crypto v0.59.0 // indirect
	golang.org/x/exp v0.0.0-20261113113407-e3970619a1a4 // indirect
	golang.org/x/net v0.62.0 // indirect
	golang.org/x/sync v0.25.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
	golang.org/x/text v0.44.0 // indirect
	rsc.io/qr v0.2.0 // indirect
)

// Group calls are silent without https://github.com/purpshell/meowcaller/pull/77, and incoming calls can be without
// https://github.com/purpshell/meowcaller/pull/74: drop this once both are merged.
replace github.com/purpshell/meowcaller => github.com/srsergi0/meowcaller v0.0.0-20261226134601-e0cf130e63b4
