// Package parity protects a group of ordinary drives with one or two parity
// drives, the way SnapRAID does: the files stay where they are, readable by
// anything, and a sync computes parity over them, so that a failed drive,
// bit rot or a deleted file can be brought back (FORMAT.md 6.3).
//
// Every data drive has a row of positions, one per block of the set's block
// size, and every protected file a run of them. Position p of all data
// drives forms stripe p, whose parity sits on the parity drives: the XOR of
// the data blocks on parity drive 0, a RAID 6 Q sum on parity drive 1. The
// content file, a copy of which is on every drive, says which file has which
// positions; the parity segments also keep a hash of every data block, so a
// repair can tell a good block from a damaged one.
//
// Parity is a snapshot. Files changed since the last Sync are not protected
// until the next one; Status counts them.
//
// A Set is opened from the drives at hand, in any order and wherever they
// are mounted: each one's manifest names the set and its place in it.
// Missing drives can be rebuilt onto new ones (Rebuild), missing or damaged
// files repaired in place (Fix), and a share of the set checked at a time
// (Scrub). Only Sync and Create make parity; the restore command uses the
// rest.
package parity
