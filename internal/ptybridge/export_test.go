package ptybridge

import (
	"testing"
	"time"
)

// SetStallTimeout changes how long the sessions opened by one test wait for
// their reader.
func SetStallTimeout(t *testing.T, d time.Duration) {
	prev := stallTimeout
	stallTimeout = d
	t.Cleanup(func() { stallTimeout = prev })
}
