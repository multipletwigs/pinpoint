package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestTransferEndToEndConcurrent(t *testing.T) {
	up := httptest.NewServer(startUpstream().Handler)
	defer up.Close()

	app := NewTransferApp(up.URL)
	srv := httptest.NewServer(app.Routes())
	defer srv.Close()

	// 1. Happy path with goroutine fan-out + outgoing HTTP GET & POST + 100 quick hashLeg calls.
	resp, err := http.Get(srv.URL + "/transfer?org=acme&amount=250&legs=120")
	if err != nil {
		t.Fatalf("GET /transfer: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), "tx_go_9001") {
		t.Fatalf("unexpected 200 body (%d): %s", resp.StatusCode, body)
	}

	// 2. Error path (over limit).
	resp, err = http.Get(srv.URL + "/transfer?org=acme&amount=5000&legs=10")
	if err != nil {
		t.Fatalf("GET /transfer error case: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 400 || !strings.Contains(string(body), "over limit") {
		t.Fatalf("expected 400 over limit, got %d: %s", resp.StatusCode, body)
	}

	// 3. Pre-existing worker-pool goroutine linked via context.Context.
	resp, err = http.Get(srv.URL + "/worker?org=beta")
	if err != nil {
		t.Fatalf("GET /worker: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), "audited:beta") {
		t.Fatalf("unexpected worker body (%d): %s", resp.StatusCode, body)
	}

	// 4. Recovered panic path.
	resp, err = http.Get(srv.URL + "/panic")
	if err != nil {
		t.Fatalf("GET /panic: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 500 || !strings.Contains(string(body), "recovered:") {
		t.Fatalf("expected 500 recovered panic, got %d: %s", resp.StatusCode, body)
	}

	// 5. Concurrent request burst (exercises race safety on ring buffer, GuardedStats, weak.Pointer).
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := http.Get(srv.URL + "/transfer?org=burst&amount=100&legs=50")
			if err != nil {
				t.Errorf("burst GET: %v", err)
				return
			}
			_, _ = io.ReadAll(r.Body)
			_ = r.Body.Close()
		}()
	}
	wg.Wait()
}
