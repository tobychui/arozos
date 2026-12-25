package main

import (
	"runtime"
	"testing"
)

func TestDockerEngineArchitecture(t *testing.T) {
	answer, questions := "", 0
	architecture := dockerEngineArchitecture(func() string {
		questions++
		return answer
	})

	//An engine that is still starting does not answer
	if got := architecture(); got != runtime.GOARCH {
		t.Errorf("without an answer: %q, want the host's %q", got, runtime.GOARCH)
	}
	answer = "riscv64"
	for i := 0; i < 3; i++ {
		if got := architecture(); got != "riscv64" {
			t.Errorf("got %q", got)
		}
	}
	if questions != 2 {
		t.Errorf("asked %d times, want 2", questions)
	}
}
