package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"

	"net"
	"net/http"
	"net/http/httptest"

	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-gost/relay"
	"github.com/xtaci/smux"
)

func mockRelay(t *testing.T, listener net.Listener, password string) <-chan *smux.Session {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	sessions := make(chan *smux.Session, 8)
	var workers sync.WaitGroup
	workers.Go(func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			workers.Go(func() {
				defer conn.Close()
				conn.SetDeadline(time.Now().Add(3 * time.Second))
				var request relay.Request
				if _, err := request.ReadFrom(conn); err != nil {
					return
				}
				authorized := false
				for _, f := range request.Features {
					if auth, ok := f.(*relay.UserAuthFeature); ok && auth.Username == "test-user" && auth.Password == password {
						authorized = true
					}
				}
				response := relay.Response{Version: relay.Version1, Status: relay.StatusOK}
				if !authorized {
					response.Status = relay.StatusUnauthorized
				} else if request.Cmd != relay.CmdBind {
					response.Status = relay.StatusBadRequest
				}
				if _, err := response.WriteTo(conn); err != nil || response.Status != relay.StatusOK {
					return
				}
				conn.SetDeadline(time.Time{})
				config := smux.DefaultConfig()
				config.Version = 1
				session, err := smux.Client(conn, config)
				if err != nil {
					return
				}
				defer session.Close()
				select {
				case sessions <- session:
				case <-ctx.Done():
					return
				}
				select {
				case <-ctx.Done():
				case <-session.CloseChan():
				}
			})
		}
	})
	t.Cleanup(func() { cancel(); listener.Close(); workers.Wait() })
	return sessions
}

func relayTestSession(t *testing.T, sessions <-chan *smux.Session) *smux.Session {
	t.Helper()
	select {
	case session := <-sessions:
		return session
	case <-time.After(5 * time.Second):
		t.Fatal("未在期限内建立 relay 会话")
		return nil
	}
}

func TestRelayReconnectAndConcurrentHTTP(t *testing.T) {

	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) }))
	defer local.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	password := rand.Text()
	sessions := mockRelay(t, listener, password)
	cfg := &relayConfig{server: listener.Addr().String(), bind: "127.0.0.1:18765", auth: &gostAuth{"test-user", password}, muxVersion: 1}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); runRelay(ctx, cfg, strings.TrimPrefix(local.URL, "http://")) }()
	t.Cleanup(func() { cancel(); <-done })
	for cycle := 0; cycle < 2; cycle++ {
		session := relayTestSession(t, sessions)
		transport := &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) {
			stream, err := session.OpenStream()
			if err != nil {
				return nil, err
			}
			response := relay.Response{Version: relay.Version1, Status: relay.StatusOK}
			_, err = response.WriteTo(stream)
			return stream, err
		}}
		client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
		var requests sync.WaitGroup
		for i := 0; i < 12; i++ {
			requests.Go(func() {
				response, err := client.Get("http://localhost/healthz")
				if err != nil {
					t.Error("relay 并行 HTTP 转发失败")
					return
				}
				defer response.Body.Close()
				if response.StatusCode != 200 {
					t.Error("relay 转发应保留健康检查响应")
				}
			})
		}
		requests.Wait()
		transport.CloseIdleConnections()
		session.Close()
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("退出应停止 relay 会话和重连等待")
	}
}

func TestRelayAuthAndTLS(t *testing.T) {
	certificate := httptest.NewTLSServer(http.NotFoundHandler())
	serverTLS := certificate.TLS.Clone()
	trusted := x509.NewCertPool()
	trusted.AddCert(certificate.Certificate())
	certificate.Close()
	plain, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	password := rand.Text()
	sessions := mockRelay(t, tls.NewListener(plain, serverTLS), password)
	cfg := &relayConfig{server: plain.Addr().String(), bind: "127.0.0.1:18765", auth: &gostAuth{"test-user", password}, muxVersion: 1,
		tls: &tls.Config{MinVersion: tls.VersionTLS12, ServerName: "example.com"}}
	if session, err := openRelaySession(context.Background(), cfg); err == nil {
		session.Close()
		t.Fatal("不受信任的 TLS 证书应被拒绝")
	}
	cfg.tls.RootCAs = trusted
	cfg.auth = &gostAuth{"test-user", rand.Text()}
	if session, err := openRelaySession(context.Background(), cfg); err == nil {
		session.Close()
		t.Fatal("错误 relay 口令应被拒绝")
	} else if strings.Contains(err.Error(), password) || strings.Contains(err.Error(), cfg.server) {
		t.Fatal("连接错误不能包含凭据或部署地址")
	}
	cfg.auth = &gostAuth{"test-user", password}
	session, err := openRelaySession(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	session.Close()
	relayTestSession(t, sessions).Close()
}

func TestRelayCancelHandshake(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			accepted <- conn
		}
	}()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := openRelaySession(ctx, &relayConfig{server: listener.Addr().String(), bind: "127.0.0.1:18765", muxVersion: 1})
		done <- err
	}()
	select {
	case conn := <-accepted:
		defer conn.Close()
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("未连接模拟 relay")
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("取消握手应失败")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("取消必须中断阻塞的握手")
	}
}
