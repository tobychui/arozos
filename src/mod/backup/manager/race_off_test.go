//go:build !race

package manager

// raceOn tells tests that the race detector, and with it checkptr, is on.
const raceOn = false
