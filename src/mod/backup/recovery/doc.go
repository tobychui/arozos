// Package recovery keeps Reed-Solomon recovery records of the objects in a
// backup, so damage to the backup itself can be repaired (FORMAT.md 7).
//
// A record covers the content of some objects, cut into blocks. The blocks
// are laid out on a grid of data lanes by stripes, and every stripe gets a
// few parity blocks. A checksum for every block finds the damaged ones, and
// each stripe can lose as many blocks as it has parity blocks. Damage
// spread over many objects is therefore repaired as well as one object that
// is gone altogether.
//
// The package knows nothing about packs or mirrored files: the repository
// and the mirror engine decide which objects share a record. Records hold
// no secret. The record of an encrypted backup covers its sealed packs, so
// repairing needs no key.
//
// Everything read back is untrusted. A rebuilt block is checked against
// its checksum, and a rebuilt object against its SHA-256 before it replaces
// the damaged one.
package recovery
