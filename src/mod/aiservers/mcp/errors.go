package mcp

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strconv"

	"imuslab.com/arozos/mod/netguard"
)

// RPCError is an error the server answered with.
type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	if e.Message == "" {
		return "The server answered with error " + strconv.Itoa(e.Code)
	}
	return e.Message
}

// supported lists the versions an "unsupported version" error names.
func (e *RPCError) supported() []string {
	var data struct {
		Supported []string `json:"supported"`
	}
	json.Unmarshal(e.Data, &data)
	return data.Supported
}

// StatusError is an answer with an HTTP status other than 2xx.
type StatusError struct {
	Status int
	RPC    *RPCError //the error in the body, if there was one
}

func (e *StatusError) Error() string {
	if e.RPC != nil {
		return e.RPC.Error()
	}
	text := http.StatusText(e.Status)
	if text != "" {
		text = " " + text
	}
	return "The server answered " + strconv.Itoa(e.Status) + text
}

func (e *StatusError) Unwrap() error {
	if e.RPC == nil {
		return nil
	}
	return e.RPC
}

// FormatError is an answer that is not what the protocol asks for.
type FormatError struct{ Reason string }

func (e *FormatError) Error() string {
	return "The server did not answer as an MCP server: " + e.Reason
}

// UnsupportedError is a server that needs something ArozOS does not offer.
type UnsupportedError struct{ Reason string }

func (e *UnsupportedError) Error() string { return e.Reason }

// TooLargeError is an answer over the size limit.
type TooLargeError struct{}

func (e *TooLargeError) Error() string { return "The answer of the server is too large" }

// MovedError is a redirect to another server.
type MovedError struct{ Location string }

func (e *MovedError) Error() string { return "The server moved to another address" }

// NetworkError is a request that got no answer.
type NetworkError struct{ Err error }

func (e *NetworkError) Error() string { return "The server cannot be reached: " + e.Err.Error() }
func (e *NetworkError) Unwrap() error { return e.Err }

// Error is what callers of the Manager get. Its text never holds the address
// of the server, which users of a global server must not see.
type Error struct {
	Code    string //one of the Code constants
	Message string
	Err     error
}

// Codes of an Error, for front ends that translate the messages.
const (
	CodeNotFound    = "notfound"    //no such server or tool
	CodeInput       = "input"       //a setting is not valid
	CodeDenied      = "denied"      //the user may not do this
	CodeAuth        = "auth"        //the server refuses the key
	CodeLAN         = "lan"         //the address is on the local network
	CodeTimeout     = "timeout"     //no answer in time
	CodeStopped     = "stopped"     //the caller ended it
	CodeUnreachable = "unreachable" //no connection
	CodeCertificate = "certificate" //TLS certificate not trusted
	CodeMoved       = "moved"       //redirect to another server
	CodeNotMCP      = "notmcp"      //something else answers at the address
	CodeServer      = "server"      //the server reports an error
	CodeInternal    = "internal"
)

func (e *Error) Error() string { return e.Message }
func (e *Error) Unwrap() error { return e.Err }

func inputError(message string) error { return &Error{Code: CodeInput, Message: message} }

// describe turns an error of the client into an Error.
func describe(err error) *Error {
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	out := &Error{Err: err}

	var (
		status  *StatusError
		rpc     *RPCError
		format  *FormatError
		moved   *MovedError
		network *NetworkError
		blocked *netguard.BlockedAddressError
		dns     *net.DNSError
	)
	switch {
	case errors.As(err, &blocked):
		out.Code, out.Message = CodeLAN, "Only administrators may use a server on the local network"
	case errors.Is(err, context.DeadlineExceeded):
		out.Code, out.Message = CodeTimeout, "The server did not answer in time"
	case errors.Is(err, context.Canceled):
		out.Code, out.Message = CodeStopped, "Stopped"
	case errors.As(err, &status) && (status.Status == http.StatusUnauthorized || status.Status == http.StatusForbidden):
		out.Code, out.Message = CodeAuth, "The server refuses access. Check the key"
	case errors.As(err, &rpc):
		out.Code, out.Message = CodeServer, rpc.Error()
	case errors.As(err, &status) && (status.Status == http.StatusNotFound || status.Status == http.StatusMethodNotAllowed):
		out.Code, out.Message = CodeNotMCP, "There is no MCP server at this address"
	case errors.As(err, &status):
		out.Code, out.Message = CodeServer, status.Error()
	case errors.As(err, &format):
		out.Code, out.Message = CodeNotMCP, format.Error()
	case errors.As(err, &moved):
		out.Code, out.Message = CodeMoved, moved.Error()
	case isCertificateError(err):
		out.Code, out.Message = CodeCertificate, "The certificate of the server is not trusted"
	case errors.As(err, &dns):
		out.Code, out.Message = CodeUnreachable, "The name of the server cannot be found"
	case errors.As(err, &network):
		out.Code, out.Message = CodeUnreachable, "The server cannot be reached"
	default:
		out.Code, out.Message = CodeServer, err.Error()
	}
	return out
}

func isCertificateError(err error) bool {
	var (
		verify    *tls.CertificateVerificationError
		authority x509.UnknownAuthorityError
		host      x509.HostnameError
		invalid   x509.CertificateInvalidError
	)
	return errors.As(err, &verify) || errors.As(err, &authority) || errors.As(err, &host) || errors.As(err, &invalid)
}
