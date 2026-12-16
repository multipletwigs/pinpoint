package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"
)

// ServiceConfig is a long-lived struct shared across requests (triggers [long-lived] on 2nd trace).
type ServiceConfig struct {
	Env         string
	Region      string
	UpstreamURL string
	MaxLimit    int
}

// GuardedStats holds a mutex-protected map mutated concurrently across requests.
type GuardedStats struct {
	mu     sync.Mutex
	counts map[string]int
}

func (g *GuardedStats) Inc(org string) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.counts[org]++
	return g.counts[org]
}

type workJob struct {
	ctx  context.Context
	org  string
	done chan string
}

type TransferApp struct {
	cfg    *ServiceConfig
	stats  *GuardedStats
	client *http.Client
	jobs   chan workJob
}

type TransferResult struct {
	ID       string `json:"id"`
	Org      string `json:"org"`
	Price    int    `json:"price"`
	Legs     int    `json:"legs"`
	Checksum uint64 `json:"checksum"`
}

func NewTransferApp(upstreamURL string) *TransferApp {
	app := &TransferApp{
		cfg: &ServiceConfig{
			Env:         "dev",
			Region:      "us-west-2",
			UpstreamURL: upstreamURL,
			MaxLimit:    1000,
		},
		stats:  &GuardedStats{counts: map[string]int{}},
		client: &http.Client{Timeout: 5 * time.Second},
		jobs:   make(chan workJob, 16),
	}
	// Pre-existing background worker goroutine spawned at startup (tests context.Context linking).
	go app.workerLoop()
	return app
}

func (a *TransferApp) workerLoop() {
	for job := range a.jobs {
		res := a.processQueuedAudit(job.ctx, job.org)
		job.done <- res
	}
}

func (a *TransferApp) processQueuedAudit(ctx context.Context, org string) string {
	time.Sleep(6 * time.Millisecond)
	return "audited:" + org
}

func (a *TransferApp) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/transfer", a.handleTransfer)
	mux.HandleFunc("/worker", a.handleWorker)
	mux.HandleFunc("/panic", a.handlePanic)
	return a.recoverMiddleware(mux)
}

func (a *TransferApp) recoverMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = fmt.Fprintf(w, `{"error":"recovered: %v"}`, rec)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func (a *TransferApp) handleTransfer(w http.ResponseWriter, r *http.Request) {
	org := r.URL.Query().Get("org")
	if org == "" {
		org = "acme"
	}
	legs, _ := strconv.Atoi(r.URL.Query().Get("legs"))
	if legs <= 0 {
		legs = 100
	}
	amount, _ := strconv.Atoi(r.URL.Query().Get("amount"))
	if amount <= 0 {
		amount = 500
	}

	res, err := a.createTransfer(r.Context(), a.cfg, org, amount, legs)
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(res)
}

func (a *TransferApp) createTransfer(ctx context.Context, cfg *ServiceConfig, org string, amount, legs int) (*TransferResult, error) {
	a.stats.Inc(org)

	// Fan out quote fetch and compliance check concurrently across goroutines!
	var (
		wg         sync.WaitGroup
		price      int
		quoteErr   error
		limitOK    bool
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		price, quoteErr = a.fetchQuote(ctx, org)
	}()
	go func() {
		defer wg.Done()
		limitOK = a.checkLimits(cfg, org, amount)
	}()
	wg.Wait()

	if quoteErr != nil {
		return nil, quoteErr
	}
	if !limitOK {
		return nil, fmt.Errorf("org %s amount %d over limit %d", org, amount, cfg.MaxLimit)
	}

	// Quick hot loop to verify spine filtering & ×N folding.
	var sum uint64
	for i := 0; i < legs; i++ {
		sum += hashLeg(org, i)
	}

	txID, err := a.commitLedger(ctx, org, price, sum)
	if err != nil {
		return nil, err
	}
	return &TransferResult{
		ID:       txID,
		Org:      org,
		Price:    price,
		Legs:     legs,
		Checksum: sum,
	}, nil
}

func (a *TransferApp) fetchQuote(ctx context.Context, org string) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.cfg.UpstreamURL+"/price?org="+org, nil)
	if err != nil {
		return 0, err
	}
	resp, err := a.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return 0, err
	}
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("upstream status %d", resp.StatusCode)
	}
	var payload struct {
		Price int `json:"price"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return 0, err
	}
	return payload.Price, nil
}

func (a *TransferApp) checkLimits(cfg *ServiceConfig, org string, amount int) bool {
	time.Sleep(6 * time.Millisecond)
	return amount <= cfg.MaxLimit
}

func hashLeg(org string, idx int) uint64 {
	var h uint64 = 14695981039346656037
	for i := 0; i < len(org); i++ {
		h ^= uint64(org[i])
		h *= 1099511628211
	}
	return h ^ uint64(idx)
}

func (a *TransferApp) commitLedger(ctx context.Context, org string, price int, checksum uint64) (string, error) {
	reqBody, _ := json.Marshal(map[string]any{
		"org":      org,
		"price":    price,
		"checksum": checksum,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.cfg.UpstreamURL+"/ledger", bytes.NewReader(reqBody))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}
	var out struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return "", err
	}
	if out.ID == "" {
		return "", errors.New("empty ledger id")
	}
	return out.ID, nil
}

func (a *TransferApp) handleWorker(w http.ResponseWriter, r *http.Request) {
	org := r.URL.Query().Get("org")
	if org == "" {
		org = "acme"
	}
	done := make(chan string, 1)
	a.jobs <- workJob{ctx: r.Context(), org: org, done: done}
	res := <-done
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"audit": res})
}

func (a *TransferApp) handlePanic(w http.ResponseWriter, r *http.Request) {
	triggerBug("bad-input")
}

func triggerBug(input string) {
	panic("unexpected nil ledger for " + input)
}

func startUpstream() *http.Server {
	mux := http.NewServeMux()
	mux.HandleFunc("/price", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(8 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"price":42,"currency":"USD"}`))
	})
	mux.HandleFunc("/ledger", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		time.Sleep(6 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"tx_go_9001","status":"committed"}`))
	})
	return &http.Server{Handler: mux}
}

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8787"
	}
	upPort := os.Getenv("UPSTREAM_PORT")
	if upPort == "" {
		upPort = "8788"
	}

	up := startUpstream()
	up.Addr = "127.0.0.1:" + upPort
	go func() {
		_ = up.ListenAndServe()
	}()

	app := NewTransferApp("http://127.0.0.1:" + upPort)
	addr := "127.0.0.1:" + port
	fmt.Printf("go-server listening on http://%s (upstream %s)\n", addr, up.Addr)
	if err := http.ListenAndServe(addr, app.Routes()); err != nil {
		fmt.Fprintf(os.Stderr, "server error: %v\n", err)
		os.Exit(1)
	}
}
