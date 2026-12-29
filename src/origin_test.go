package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRequireOwnOrigin(t *testing.T) {
	tests := []struct {
		name   string
		origin string
		want   int
	}{
		{"a page of ArozOS", "http://nas:8080", http.StatusOK},
		{"a program", "", http.StatusOK},
		{"a container app on another port", "http://nas:9000", http.StatusForbidden},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/system/ajgi/interface", http.NoBody)
			r.Host = "nas:8080"
			if test.origin != "" {
				r.Header.Set("Origin", test.origin)
			}
			w := httptest.NewRecorder()
			allowed := requireOwnOrigin(w, r)
			if allowed != (test.want == http.StatusOK) || w.Code != test.want {
				t.Errorf("allowed = %v with status %d, want status %d", allowed, w.Code, test.want)
			}
		})
	}
}
