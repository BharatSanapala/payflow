// notification-service: consumes payment events from a Redis stream and keeps
// the latest notifications for each user.
//
// It reads with a Redis consumer group, so you can run several replicas:
// each event is delivered to exactly one replica, and events left
// unacknowledged by a crashed replica are reclaimed by another one.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	maxPerUser = 50
)

// Prometheus metrics, exposed in the plain-text exposition format on /metrics.
// Kept dependency-free on purpose; see metrics.go.
var (
	eventsProcessed = newCounterVec("notification_events_processed_total", "Payment events processed", "type")
	eventsFailed    = newCounterVec("notification_events_failed_total", "Payment events that could not be processed")
	httpRequests    = newCounterVec("http_requests_total", "HTTP requests", "method", "route", "status")
)

type paymentEvent struct {
	Type       string  `json:"type"`
	PaymentID  string  `json:"payment_id"`
	FromUserID int     `json:"from_user_id"`
	ToUserID   int     `json:"to_user_id"`
	Amount     float64 `json:"amount"`
	Reason     *string `json:"reason"`
	At         string  `json:"at"`
}

type notification struct {
	PaymentID string `json:"payment_id"`
	Message   string `json:"message"`
	At        string `json:"at"`
}

func getenv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "notification-service")
	slog.SetDefault(logger)

	port := getenv("PORT", "4004")
	stream := getenv("PAYMENT_STREAM", "payments.events")
	group := getenv("CONSUMER_GROUP", "notification-service")
	consumer, _ := os.Hostname() // the pod name in Kubernetes
	consumer = getenv("CONSUMER_NAME", consumer)

	opts, err := redis.ParseURL(getenv("REDIS_URL", "redis://localhost:6379"))
	if err != nil {
		slog.Error("invalid REDIS_URL", "err", err)
		os.Exit(1)
	}
	rdb := redis.NewClient(opts)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go consume(ctx, rdb, stream, group, consumer)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /ready", func(w http.ResponseWriter, r *http.Request) {
		if err := rdb.Ping(r.Context()).Err(); err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "not ready", "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ready"})
	})
	mux.HandleFunc("GET /notifications", func(w http.ResponseWriter, r *http.Request) {
		uid, err := strconv.Atoi(r.Header.Get("x-user-id"))
		if err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing user"})
			return
		}
		items, err := rdb.LRange(r.Context(), key(uid), 0, maxPerUser-1).Result()
		if err != nil {
			slog.Error("redis read failed", "err", err)
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "notifications unavailable"})
			return
		}
		out := make([]json.RawMessage, 0, len(items))
		for _, it := range items {
			out = append(out, json.RawMessage(it))
		}
		writeJSON(w, http.StatusOK, out)
	})
	mux.HandleFunc("GET /metrics", metricsHandler)

	srv := &http.Server{Addr: ":" + port, Handler: withMetrics(mux), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		slog.Info("listening", "port", port)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("server failed", "err", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	slog.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
	_ = rdb.Close()
}

func key(userID int) string { return fmt.Sprintf("notifications:%d", userID) }

func consume(ctx context.Context, rdb *redis.Client, stream, group, consumer string) {
	// Create the consumer group once ("$" = only new events). BUSYGROUP means it already exists.
	for {
		err := rdb.XGroupCreateMkStream(ctx, stream, group, "$").Err()
		if err == nil || strings.HasPrefix(err.Error(), "BUSYGROUP") {
			break
		}
		if ctx.Err() != nil {
			return
		}
		slog.Warn("redis not reachable, retrying", "err", err)
		time.Sleep(2 * time.Second)
	}
	slog.Info("consuming", "stream", stream, "group", group, "consumer", consumer)

	for ctx.Err() == nil {
		// 1. Take over events that another consumer received but never acknowledged for 30s
		//    (for example a pod that crashed or was deleted mid-processing).
		claimed, _, err := rdb.XAutoClaim(ctx, &redis.XAutoClaimArgs{
			Stream: stream, Group: group, Consumer: consumer, MinIdle: 30 * time.Second, Start: "0-0", Count: 20,
		}).Result()
		if err == nil && len(claimed) > 0 {
			slog.Info("reclaimed pending events", "count", len(claimed))
			process(ctx, rdb, stream, group, claimed)
		}

		// 2. Read new events (blocks up to 5s when there are none).
		res, err := rdb.XReadGroup(ctx, &redis.XReadGroupArgs{
			Group: group, Consumer: consumer, Streams: []string{stream, ">"}, Count: 20, Block: 5 * time.Second,
		}).Result()
		if errors.Is(err, redis.Nil) {
			continue
		}
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			slog.Warn("read failed, retrying", "err", err)
			time.Sleep(2 * time.Second)
			continue
		}
		process(ctx, rdb, stream, group, res[0].Messages)
	}
}

func process(ctx context.Context, rdb *redis.Client, stream, group string, msgs []redis.XMessage) {
	for _, m := range msgs {
		if err := handle(ctx, rdb, m); err != nil {
			eventsFailed.Inc()
			slog.Error("event processing failed", "id", m.ID, "err", err)
			continue // left unacknowledged: reclaimed and retried after 30s
		}
		rdb.XAck(ctx, stream, group, m.ID)
	}
}

func handle(ctx context.Context, rdb *redis.Client, m redis.XMessage) error {
	raw, _ := m.Values["event"].(string)
	var ev paymentEvent
	if err := json.Unmarshal([]byte(raw), &ev); err != nil {
		return fmt.Errorf("bad event: %w", err)
	}

	shortID := ev.PaymentID
	if len(shortID) > 8 {
		shortID = shortID[:8]
	}
	var forSender, forReceiver string
	switch ev.Type {
	case "payment.completed":
		forSender = fmt.Sprintf("You sent ₹%.2f (payment %s)", ev.Amount, shortID)
		forReceiver = fmt.Sprintf("You received ₹%.2f (payment %s)", ev.Amount, shortID)
	case "payment.failed":
		reason := "unknown reason"
		if ev.Reason != nil {
			reason = *ev.Reason
		}
		forSender = fmt.Sprintf("Your payment of ₹%.2f failed: %s", ev.Amount, reason)
	default:
		return nil
	}

	pipe := rdb.TxPipeline()
	push := func(uid int, msg string) {
		b, _ := json.Marshal(notification{PaymentID: ev.PaymentID, Message: msg, At: ev.At})
		pipe.LPush(ctx, key(uid), b)
		pipe.LTrim(ctx, key(uid), 0, maxPerUser-1)
	}
	push(ev.FromUserID, forSender)
	if forReceiver != "" {
		push(ev.ToUserID, forReceiver)
	}
	if _, err := pipe.Exec(ctx); err != nil {
		return err
	}
	eventsProcessed.Inc(ev.Type)
	slog.Info("event processed", "type", ev.Type, "payment_id", ev.PaymentID)
	return nil
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

func withMetrics(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		route := r.Pattern // e.g. "GET /notifications"; empty for unmatched paths
		if route == "" {
			route = "unmatched"
		}
		httpRequests.Inc(r.Method, route, strconv.Itoa(rec.status))
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
