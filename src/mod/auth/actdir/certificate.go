package actdir

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

/*
	certificate.go

	The directory server makes its own certificate authority once and keeps
	it. That is what joined servers recognise it by and what other apps have
	to be told to trust. The certificate it serves with is signed by it and
	replaced when it gets old or the server gets another address, which
	nobody has to know about.
*/

const (
	authorityFile = "authority.pem"
	serverFile    = "server.pem"

	//Apple refuses server certificates that last longer than 398 days
	serverCertLife  = 397 * 24 * time.Hour
	serverCertRenew = 30 * 24 * time.Hour
	certCheckEvery  = 10 * time.Minute
)

// A device without a clock battery may think it is long ago when it makes
// the authority, so that is valid from a fixed day on
var authorityStart = time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)

type certificates struct {
	folder    string
	address   string
	authority *x509.Certificate
	signer    *ecdsa.PrivateKey

	mu      sync.Mutex
	server  *tls.Certificate
	checked time.Time
}

func loadCertificates(folder, domain, address string) (*certificates, error) {
	c := &certificates{folder: folder, address: address}
	pair, err := readPair(filepath.Join(folder, authorityFile))
	if err == nil && !pair.Leaf.IsCA {
		err = errors.New("not a certificate authority")
	}
	if errors.Is(err, os.ErrNotExist) {
		pair, err = makeAuthority(filepath.Join(folder, authorityFile), domain)
	}
	if err != nil {
		//Never replaced on its own: every joined server would stop trusting
		//this one
		return nil, err
	}
	c.authority = pair.Leaf
	c.signer = pair.PrivateKey.(*ecdsa.PrivateKey)
	if saved, err := readPair(filepath.Join(folder, serverFile)); err == nil {
		c.server = saved
	}
	if _, err := c.current(); err != nil {
		return nil, err
	}
	return c, nil
}

func readPair(file string) (*tls.Certificate, error) {
	content, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair(content, content)
	if err != nil {
		return nil, err
	}
	if _, ok := pair.PrivateKey.(*ecdsa.PrivateKey); !ok {
		return nil, errors.New("unexpected kind of key")
	}
	if pair.Leaf == nil {
		if pair.Leaf, err = x509.ParseCertificate(pair.Certificate[0]); err != nil {
			return nil, err
		}
	}
	return &pair, nil
}

// writePair writes key and certificate into one file, all or nothing
func writePair(file string, der []byte, key *ecdsa.PrivateKey) (*tls.Certificate, error) {
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	var content bytes.Buffer
	pem.Encode(&content, &pem.Block{Type: "CERTIFICATE", Bytes: der})
	pem.Encode(&content, &pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	if err := os.WriteFile(file+".tmp", content.Bytes(), 0600); err != nil {
		return nil, err
	}
	if err := os.Rename(file+".tmp", file); err != nil {
		return nil, err
	}
	return readPair(file)
}

func newSerial() (*big.Int, error) {
	return rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 126))
}

func makeAuthority(file, domain string) (*tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := newSerial()
	if err != nil {
		return nil, err
	}
	end := now()
	if end.Before(authorityStart) {
		end = authorityStart
	}
	template := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: ProductName + " " + domain, Organization: []string{"ArozOS"}},
		NotBefore:             authorityStart,
		NotAfter:              end.AddDate(20, 0, 0),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	return writePair(file, der, key)
}

// serverNames are the names and addresses this server is reached by
func serverNames(address string) (names []string, ips []net.IP) {
	add := func(value string) {
		if ip := net.ParseIP(value); ip != nil {
			ips = append(ips, ip)
		} else if validDomain(strings.ToLower(value)) {
			names = append(names, strings.ToLower(value))
		}
	}
	if address != "" {
		add(address)
	}
	if host, err := os.Hostname(); err == nil {
		add(host)
	}
	add("localhost")
	add("127.0.0.1")
	for _, ip := range localAddresses() {
		add(ip)
	}
	return names, ips
}

// localAddresses are the IPv4 addresses of this server on its networks
func localAddresses() []string {
	list := []string{}
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return list
	}
	for _, a := range addresses {
		if network, ok := a.(*net.IPNet); ok {
			if ip := network.IP.To4(); ip != nil && ip.IsGlobalUnicast() {
				list = append(list, ip.String())
			}
		}
	}
	return list
}

func (c *certificates) stillGood(leaf *x509.Certificate) bool {
	t := now()
	if t.Before(leaf.NotBefore) || leaf.NotAfter.Sub(t) < serverCertRenew {
		return false
	}
	if leaf.CheckSignatureFrom(c.authority) != nil {
		return false
	}
	names, ips := serverNames(c.address)
	for _, name := range names {
		if leaf.VerifyHostname(name) != nil {
			return false
		}
	}
	for _, ip := range ips {
		if leaf.VerifyHostname(ip.String()) != nil {
			return false
		}
	}
	return true
}

// current returns the certificate to serve with, renewed when it is time
func (c *certificates) current() (*tls.Certificate, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	age := now().Sub(c.checked)
	if c.server != nil && age >= 0 && age < certCheckEvery {
		return c.server, nil
	}
	if c.server != nil && c.stillGood(c.server.Leaf) {
		c.checked = now()
		return c.withAuthority(), nil
	}
	fresh, err := c.makeServer()
	if err != nil {
		if c.server != nil {
			logger.PrintAndLog(logTitle, "Could not renew the certificate", err)
			c.checked = now()
			return c.withAuthority(), nil
		}
		return nil, err
	}
	c.server = fresh
	c.checked = now()
	return c.withAuthority(), nil
}

// withAuthority adds the authority to what is served, so that a joined server
// can recognise it. It needs c.mu.
func (c *certificates) withAuthority() *tls.Certificate {
	if len(c.server.Certificate) == 1 {
		c.server.Certificate = append(c.server.Certificate, c.authority.Raw)
	}
	return c.server
}

func (c *certificates) makeServer() (*tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := newSerial()
	if err != nil {
		return nil, err
	}
	names, ips := serverNames(c.address)
	common := c.address
	if common == "" {
		common = names[0]
	}
	if len(common) > 64 {
		common = ProductName
	}
	start := now().Add(-48 * time.Hour)
	template := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: common},
		NotBefore:             start,
		NotAfter:              start.Add(serverCertLife),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              names,
		IPAddresses:           ips,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, c.authority, &key.PublicKey, c.signer)
	if err != nil {
		return nil, err
	}
	return writePair(filepath.Join(c.folder, serverFile), der, key)
}

func (c *certificates) config() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			return c.current()
		},
	}
}

func (c *certificates) authorityPEM() []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.authority.Raw})
}

func fingerprint(certificate *x509.Certificate) string {
	sum := sha256.Sum256(certificate.Raw)
	return hex.EncodeToString(sum[:])
}

// pinned accepts only a server whose certificate was signed by the authority
// with the given fingerprint. The name is not compared: that authority signs
// for one server only, which may be reached by any address.
func pinned(print string) *tls.Config {
	return &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, //Replaced by the check below
		VerifyConnection: func(state tls.ConnectionState) error {
			for _, candidate := range state.PeerCertificates {
				if fingerprint(candidate) != print {
					continue
				}
				roots := x509.NewCertPool()
				roots.AddCert(candidate)
				_, err := state.PeerCertificates[0].Verify(x509.VerifyOptions{
					Roots:       roots,
					CurrentTime: now(),
					KeyUsages:   []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
				})
				return err
			}
			return errWrongServer
		},
	}
}

var errWrongServer = errors.New("another server answered at this address")
