package main

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
)

// counterVec is a minimal Prometheus counter with labels.
type counterVec struct {
	name, help string
	labels     []string
	mu         sync.Mutex
	values     map[string]float64
}

var registry []*counterVec

func newCounterVec(name, help string, labels ...string) *counterVec {
	c := &counterVec{name: name, help: help, labels: labels, values: map[string]float64{}}
	registry = append(registry, c)
	return c
}

// Inc adds 1 for the given label values (in the same order as the label names).
func (c *counterVec) Inc(labelValues ...string) {
	parts := make([]string, len(c.labels))
	for i, l := range c.labels {
		v := ""
		if i < len(labelValues) {
			v = labelValues[i]
		}
		parts[i] = fmt.Sprintf(`%s=%q`, l, v)
	}
	key := strings.Join(parts, ",")
	c.mu.Lock()
	c.values[key]++
	c.mu.Unlock()
}

func metricsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	for _, c := range registry {
		fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s counter\n", c.name, c.help, c.name)
		c.mu.Lock()
		keys := make([]string, 0, len(c.values))
		for k := range c.values {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if len(keys) == 0 && len(c.labels) == 0 {
			fmt.Fprintf(w, "%s 0\n", c.name)
		}
		for _, k := range keys {
			if k == "" {
				fmt.Fprintf(w, "%s %g\n", c.name, c.values[k])
			} else {
				fmt.Fprintf(w, "%s{%s} %g\n", c.name, k, c.values[k])
			}
		}
		c.mu.Unlock()
	}
}
