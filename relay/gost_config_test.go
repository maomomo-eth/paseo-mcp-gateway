package main

import (
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"

	"strings"
	"testing"
)

func gostTestConfig(t *testing.T, server, bind, target, proxyAddr, password string) []byte {
	t.Helper()
	node := func(kind, addr string) map[string]any {
		return map[string]any{
			"name": "test-node", "addr": addr,
			"connector": map[string]any{"type": kind, "auth": map[string]string{"username": "test-user", "password": password}},
			"dialer":    map[string]string{"type": "tcp"},
		}
	}
	hops := []any{}
	if proxyAddr != "" {
		hops = append(hops, map[string]any{"name": "proxy", "nodes": []any{node("socks5", proxyAddr)}})
	}
	hops = append(hops, map[string]any{"name": "relay", "nodes": []any{node("relay", server)}})
	source := map[string]any{
		"services": []any{map[string]any{
			"name": "mcp", "addr": bind,
			"handler":   map[string]string{"type": "rtcp"},
			"listener":  map[string]string{"type": "rtcp", "chain": "test-chain"},
			"forwarder": map[string]any{"nodes": []any{map[string]string{"name": "mcp", "addr": target}}},
		}},
		"chains": []any{map[string]any{"name": "test-chain", "hops": hops}},
	}
	data, err := json.Marshal(source)
	if err != nil {
		t.Fatal("无法生成合成 gost 配置")
	}
	return data
}

func TestReuseGostMapping(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "source.json")
	password := rand.Text()
	data := gostTestConfig(t, "relay.example.com:8420", "127.0.0.1:18765", "127.0.0.1:8765", "127.0.0.1:1080", password)
	if err := os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := loadGostConfig(file, "127.0.0.1:6769", 16769)
	if err != nil || cfg.bind != "127.0.0.1:16769" || cfg.proxy == nil || cfg.auth.Password != password {
		t.Fatal("未正确复用原连接链")
	}
	if _, err := loadGostConfig(file, "127.0.0.1:6768", 16769); err == nil {
		t.Fatal("不能映射管理端口")
	}
	if _, err := loadGostConfig(file, "127.0.0.1:6769", 18765); err == nil {
		t.Fatal("不能占用原远端映射")
	}
	if _, err := loadGostConfig(file, "127.0.0.1:6769", 0); err == nil {
		t.Fatal("普通模式仍需校验原转发目标")
	}
	if got, err := os.ReadFile(file); err != nil || string(got) != string(data) {
		t.Fatal("复用不能改写原配置")
	}
}

func TestGostConfig(t *testing.T) {
	for _, proxyAddr := range []string{"", "127.0.0.1:1080"} {
		password := rand.Text()
		cfg, err := parseGostConfig(gostTestConfig(t, "relay.example.com:8420", "127.0.0.1:18765", "127.0.0.1:8765", proxyAddr, password), "127.0.0.1:8765")
		if err != nil {
			t.Fatal(err)
		}
		if cfg.server != "relay.example.com:8420" || cfg.bind != "127.0.0.1:18765" || cfg.auth.Password != password || cfg.muxVersion != 1 || (cfg.proxy != nil) != (proxyAddr != "") {
			t.Fatal("解析结果与合成配置不一致")
		}
	}
}

func TestGostConfigRejectsUnsupportedAndRedactsErrors(t *testing.T) {
	password := rand.Text()
	base := gostTestConfig(t, "relay.example.com:8420", "127.0.0.1:18765", "127.0.0.1:8765", "", password)
	for _, data := range [][]byte{
		[]byte("{" + password),
		append(append([]byte{}, base...), base...),
		[]byte(strings.Replace(string(base), `"rtcp"`, `"tcp"`, 1)),
		[]byte(strings.Replace(string(base), `"relay"`, `"socks5"`, -1)),
		[]byte(strings.Replace(string(base), `"test-chain"`, `"missing-chain"`, 1)),
		[]byte(strings.Replace(string(base), `"127.0.0.1:8765"`, `"127.0.0.1:9000"`, 1)),
		[]byte(strings.Replace(string(base), `"addr":"relay.example.com:8420"`, `"addr":"`+password+`"`, 1)),
		[]byte(strings.Replace(string(base), `"services":`, `"`+password+`":`, 1)),
		[]byte(strings.Replace(string(base), `"relay.example.com:8420"`, `"relay.example.com:99999"`, 1)),
		[]byte(strings.Replace(string(base), `"dialer":{"type":"tcp"}`, `"dialer":{"type":"wss"}`, 1)),
	} {
		_, err := parseGostConfig(data, "127.0.0.1:8765")
		if err == nil {
			t.Fatal("不支持的配置应被拒绝")
		}
		if strings.Contains(err.Error(), password) || strings.Contains(err.Error(), "relay.example.com") {
			t.Fatal("配置错误不能包含原始配置值")
		}
	}
}
