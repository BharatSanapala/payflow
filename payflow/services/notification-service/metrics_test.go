package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCounterExposition(t *testing.T) {
	c := newCounterVec("test_events_total", "test counter", "type")
	c.Inc("a")
	c.Inc("a")
	c.Inc("b")

	rec := httptest.NewRecorder()
	metricsHandler(rec, httptest.NewRequest("GET", "/metrics", nil))
	body := rec.Body.String()

	for _, want := range []string{
		"# TYPE test_events_total counter",
		`test_events_total{type="a"} 2`,
		`test_events_total{type="b"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("metrics output missing %q\n%s", want, body)
		}
	}
}

func TestNotificationKey(t *testing.T) {
	if got := key(42); got != "notifications:42" {
		t.Fatalf("key(42) = %q", got)
	}
}
