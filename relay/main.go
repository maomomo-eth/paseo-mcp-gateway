package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
)

func main() {
	port := flag.Int("port", 6769, "本机 OAuth 入口端口")
	check := flag.Bool("check", false, "只校验配置，不连接远端")
	piped := flag.Bool("stdin", false, "由插件通过私有管道传入配置")
	remote := flag.Int("shared-port", 0, "复用 local-files-mcp 连接链时的远端回环端口")
	flag.Parse()
	if *port < 1024 || *port > 65535 {
		os.Exit(2)
	}
	target := net.JoinHostPort("127.0.0.1", fmt.Sprint(*port))
	source := "gost.json"
	if *remote != 0 {
		resolved, err := filepath.EvalSymlinks("local-files-mcp.json")
		if err != nil || *remote < 1024 || *remote > 65535 {
			fmt.Fprintln(os.Stderr, "复用配置路径或本机端口无效")
			os.Exit(2)
		}
		source = resolved
	}
	var cfg *relayConfig
	var err error
	if *piped {
		line, readErr := bufio.NewReaderSize(os.Stdin, 64<<10).ReadSlice('\n')
		if readErr != nil {
			os.Exit(2)
		}
		cfg, err = parseGostConfig(line, target)
	} else {
		cfg, err = loadGostConfig(source, target, *remote)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	if *check {
		fmt.Println("GOST 配置校验通过")
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// 插件被强制终止时，管道 EOF 也会停止转发。
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	runRelay(ctx, cfg, target)
}
