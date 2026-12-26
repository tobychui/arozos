package agi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/netguard"
	"imuslab.com/arozos/mod/webpage"
)

/*
	AJGI HTTP Request Library

	This is a library for allowing AGI script to make HTTP Request from the VM
	Returning either the head or the body of the request

	In addition to the classic helpers (get / post / head / download / getb64 /
	getCode / redirect), the library exposes a curl-like http.request(options)
	function that lets a script pick the method, set arbitrary request headers,
	send a raw / JSON / url-encoded form / binary (base64) body, use HTTP basic
	auth, set a timeout and control redirect following, then read back the
	status code, response headers and body of the reply. http.readPage(url)
	reads a page as text, with HTML turned into Markdown (mod/webpage).

	Scripts of users who are not administrators cannot reach the local
	network: their requests go through guardedTransport, which refuses
	internal addresses every time it connects (mod/netguard), so redirects
	and DNS answers cannot lead there either. A refused request throws
	PermissionDenied.

	Author: tobychui
*/

// guardedTransport carries the requests of users who are not
// administrators. It uses no proxy, which would reach internal addresses on
// its behalf.
var guardedTransport = &http.Transport{
	DialContext:           netguard.Dialer(&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}, false),
	ForceAttemptHTTP2:     true,
	MaxIdleConns:          100,
	IdleConnTimeout:       90 * time.Second,
	TLSHandshakeTimeout:   10 * time.Second,
	ExpectContinueTimeout: time.Second,
}

// httpTransport returns the transport of a script's requests: the default
// one for administrators, guardedTransport for everyone else.
func httpTransport(allowPrivate bool) http.RoundTripper {
	if allowPrivate {
		return http.DefaultTransport
	}
	return guardedTransport
}

// httpRequestOptions mirrors the JS options object passed to http.request. It
// covers the most common parameters curl supports (method, headers, request
// body in several shapes, basic auth, timeout and redirect handling).
type httpRequestOptions struct {
	URL            string            `json:"url"`            //Target URL (required)
	Method         string            `json:"method"`         //HTTP method, default GET
	Headers        map[string]string `json:"headers"`        //Request headers to set
	Body           string            `json:"body"`           //Raw text request body
	BodyBase64     string            `json:"bodyBase64"`     //Binary request body, base64 encoded
	Form           map[string]string `json:"form"`           //application/x-www-form-urlencoded body
	JSON           json.RawMessage   `json:"json"`           //JSON request body (sets Content-Type)
	ContentType    string            `json:"contentType"`    //Override the Content-Type header
	Username       string            `json:"username"`       //HTTP basic auth username
	Password       string            `json:"password"`       //HTTP basic auth password
	Timeout        float64           `json:"timeout"`        //Timeout in seconds (0 = no timeout)
	FollowRedirect *bool             `json:"followRedirect"` //Follow 3xx redirects (default true)
	ResponseType   string            `json:"responseType"`   //"text" (default) or "base64" for binary
}

// httpResponse is the object returned by http.request describing the reply.
type httpResponse struct {
	Ok         bool                `json:"ok"`         //True when the status code is in the 2xx range
	Status     int                 `json:"status"`     //HTTP status code
	StatusText string              `json:"statusText"` //HTTP status line text
	Headers    map[string][]string `json:"headers"`    //Response headers
	Body       string              `json:"body"`       //Response body (text, or base64 when responseType is "base64")
	Error      string              `json:"error"`      //Kept for old scripts; a failed request throws, so always ""
}

// readPageOptions are the options of http.readPage
type readPageOptions struct {
	Timeout  float64 `json:"timeout"`  //Seconds for the whole reply, default 20, at most 120
	MaxBytes int64   `json:"maxBytes"` //How much of the page to read, default 3 MB, at most 16 MB
	Local    bool    `json:"local"`    //Let an administrator's script reach the local network
}

// readPage backs http.readPage. The local network is refused unless the
// script asks for it, also for administrators: the address often comes from
// somewhere else, such as a page read before.
func readPage(address string, opt readPageOptions, allowPrivate bool) (*webpage.Page, error) {
	if !(opt.Timeout > 0) {
		opt.Timeout = 20
	}
	if opt.Timeout > 120 {
		opt.Timeout = 120
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(opt.Timeout*float64(time.Second)))
	defer cancel()
	client := &http.Client{Transport: httpTransport(allowPrivate && opt.Local)}
	return webpage.Read(ctx, client, address, webpage.Options{MaxBytes: opt.MaxBytes})
}

func (g *Gateway) HTTPLibRegister() {
	err := g.RegisterLib("http", g.injectHTTPFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

// buildHTTPRequestBody resolves the request body and default Content-Type from
// the given options. Body precedence is: bodyBase64 > form > json > body.
func buildHTTPRequestBody(opt httpRequestOptions) (io.Reader, string, error) {
	switch {
	case opt.BodyBase64 != "":
		raw, err := base64.StdEncoding.DecodeString(opt.BodyBase64)
		if err != nil {
			return nil, "", errors.New("invalid bodyBase64: " + err.Error())
		}
		return bytes.NewReader(raw), "application/octet-stream", nil
	case len(opt.Form) > 0:
		values := url.Values{}
		for k, v := range opt.Form {
			values.Set(k, v)
		}
		return strings.NewReader(values.Encode()), "application/x-www-form-urlencoded", nil
	case len(opt.JSON) > 0:
		return bytes.NewReader(opt.JSON), "application/json", nil
	case opt.Body != "":
		return strings.NewReader(opt.Body), "", nil
	default:
		return nil, "", nil
	}
}

// doHTTPRequest builds and executes an HTTP request from the given options
// and returns the reply. A request that gets no reply returns an error, which
// _http_request throws to the script. allowPrivate lets it reach the local
// network (administrators only). Cancelling ctx ends the request.
func doHTTPRequest(ctx context.Context, opt httpRequestOptions, allowPrivate bool) (httpResponse, error) {
	if strings.TrimSpace(opt.URL) == "" {
		return httpResponse{}, errors.New("missing request url")
	}

	method := strings.ToUpper(strings.TrimSpace(opt.Method))
	if method == "" {
		method = "GET"
	}

	body, defaultContentType, err := buildHTTPRequestBody(opt)
	if err != nil {
		return httpResponse{}, err
	}

	req, err := http.NewRequestWithContext(ctx, method, opt.URL, body)
	if err != nil {
		return httpResponse{}, err
	}

	//Apply a default Content-Type for the chosen body, then let explicit
	//headers / the contentType option override it.
	if defaultContentType != "" {
		req.Header.Set("Content-Type", defaultContentType)
	}
	req.Header.Set("User-Agent", "arozos-http-client/1.1")
	for k, v := range opt.Headers {
		req.Header.Set(k, v)
	}
	if strings.TrimSpace(opt.ContentType) != "" {
		req.Header.Set("Content-Type", opt.ContentType)
	}
	if opt.Username != "" || opt.Password != "" {
		req.SetBasicAuth(opt.Username, opt.Password)
	}

	client := &http.Client{Transport: httpTransport(allowPrivate)}
	if opt.Timeout > 0 {
		client.Timeout = time.Duration(opt.Timeout * float64(time.Second))
	}
	if opt.FollowRedirect != nil && !*opt.FollowRedirect {
		client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}

	resp, err := client.Do(req)
	if err != nil {
		return httpResponse{}, err
	}
	defer resp.Body.Close()

	bodyContent, err := io.ReadAll(resp.Body)
	if err != nil {
		return httpResponse{}, err
	}

	bodyString := string(bodyContent)
	if strings.ToLower(strings.TrimSpace(opt.ResponseType)) == "base64" {
		bodyString = base64.StdEncoding.EncodeToString(bodyContent)
	}

	return httpResponse{
		Ok:         resp.StatusCode >= 200 && resp.StatusCode < 300,
		Status:     resp.StatusCode,
		StatusText: resp.Status,
		Headers:    resp.Header,
		Body:       bodyString,
	}, nil
}

func (g *Gateway) injectHTTPFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	//scriptFsh := payload.ScriptFsh
	//scriptPath := payload.ScriptPath
	w := payload.Writer
	//r := payload.Request

	//Only administrators may reach the local network. A script with no
	//user is refused too, rather than trusted
	allowPrivate := u != nil && u.IsAdmin()
	client := &http.Client{Transport: stoppableTransport{
		base:   httpTransport(allowPrivate),
		script: func() context.Context { return g.scriptContext(vm) },
	}}

	//raise throws err; a refused internal address is a PermissionDenied
	raise := func(err error) otto.Value {
		var blocked *netguard.BlockedAddressError
		if errors.As(err, &blocked) {
			return g.RaiseError(vm, errNamePermission, blocked)
		}
		return g.RaiseError(vm, errNameHTTP, err)
	}

	//_http_request(optionsJSON) => response object as JSON string. This is the
	//curl-like entry point backing http.request and all method helpers. A
	//request that gets no reply (bad options, DNS, refused, timeout) throws; a
	//reply with any status code is returned
	vm.Set("_http_request", func(call otto.FunctionCall) otto.Value {
		opt := httpRequestOptions{}
		optJSON := getOttoStringArg(call, 0)
		if s := strings.TrimSpace(optJSON); s != "" && s != "undefined" && s != "null" {
			if err := json.Unmarshal([]byte(optJSON), &opt); err != nil {
				return raise(errors.New("invalid request options: " + err.Error()))
			}
		}

		resp, err := doHTTPRequest(g.scriptContext(vm), opt, allowPrivate)
		if err != nil {
			return raise(err)
		}
		out, _ := json.Marshal(resp)
		rv, _ := vm.ToValue(string(out))
		return rv
	})

	//_http_readpage(url, optionsJSON) => the page as JSON string
	vm.Set("_http_readpage", func(call otto.FunctionCall) otto.Value {
		opt := readPageOptions{}
		if s := getOttoStringArg(call, 1); s != "" && s != "undefined" {
			if err := json.Unmarshal([]byte(s), &opt); err != nil {
				return raise(errors.New("invalid options: " + err.Error()))
			}
		}
		page, err := readPage(getOttoStringArg(call, 0), opt, allowPrivate)
		if err != nil {
			return raise(err)
		}
		out, _ := json.Marshal(page)
		rv, _ := vm.ToValue(string(out))
		return rv
	})

	//getBody GETs a URL and returns the response body
	getBody := func(call otto.FunctionCall) []byte {
		url, err := call.Argument(0).ToString()
		if err != nil {
			raise(err)
		}

		res, err := client.Get(url)
		if err != nil {
			raise(err)
		}
		defer res.Body.Close()

		bodyContent, err := io.ReadAll(res.Body)
		if err != nil {
			raise(err)
		}
		return bodyContent
	}

	vm.Set("_http_get", func(call otto.FunctionCall) otto.Value {
		returnValue, _ := vm.ToValue(string(getBody(call)))
		return returnValue
	})

	vm.Set("_http_post", func(call otto.FunctionCall) otto.Value {
		//Get URL from function paramter
		url, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}

		//Get JSON content from 2nd paramter, sent empty when left out
		jsonContent := getOttoStringArg(call, 1)

		//Create the request
		req, err := http.NewRequest("POST", url, bytes.NewBuffer([]byte(jsonContent)))
		if err != nil {
			return raise(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "arozos-http-client/1.1")

		//Send the request
		resp, err := client.Do(req)
		if err != nil {
			return raise(err)
		}
		defer resp.Body.Close()

		bodyContent, err := io.ReadAll(resp.Body)
		if err != nil {
			return raise(err)
		}

		returnValue, _ := vm.ToValue(string(bodyContent))
		return returnValue
	})

	vm.Set("_http_head", func(call otto.FunctionCall) otto.Value {
		//Get URL from function paramter
		url, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}

		//Request the url
		resp, err := client.Get(url)
		if err != nil {
			return raise(err)
		}
		resp.Body.Close()

		headerKey := getOttoStringArg(call, 1)
		if headerKey == "" || headerKey == "undefined" {
			//No headkey set. Return the whole header as JSON
			js, _ := json.Marshal(resp.Header)
			returnValue, _ := vm.ToValue(string(js))
			return returnValue
		}

		//headerkey is set. Return if exists
		possibleValue := resp.Header.Get(headerKey)
		js, _ := json.Marshal(possibleValue)
		returnValue, _ := vm.ToValue(string(js))
		return returnValue
	})

	//Get target status code for response
	vm.Set("_http_code", func(call otto.FunctionCall) otto.Value {
		//Get URL from function paramter
		url, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}

		req, err := http.NewRequest("GET", url, nil)
		if err != nil {
			return raise(err)
		}

		payload := ""
		client := &http.Client{Transport: httpTransport(allowPrivate)}
		client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
			//Redirection. Return the target location as well
			if dest, err := req.Response.Location(); err == nil {
				payload = dest.String()
			}
			return http.ErrUseLastResponse
		}
		defer client.CloseIdleConnections()

		response, err := client.Do(req)
		if err != nil {
			return raise(err)
		}
		response.Body.Close()
		vm.Set("_location", payload)
		value, _ := otto.ToValue(response.StatusCode)
		return value
	})

	vm.Set("_http_download", func(call otto.FunctionCall) otto.Value {
		//Get URL from function paramter
		downloadURL, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}
		decodedURL, _ := url.QueryUnescape(downloadURL)

		//Get download desintation from paramter
		vpath, err := call.Argument(1).ToString()
		if err != nil {
			return raise(err)
		}

		//Optional: filename paramter
		filename := getOttoStringArg(call, 2)
		if filename == "" || filename == "undefined" {
			//Extract the filename from the url instead
			filename = filepath.Base(decodedURL)
		}

		//Check user acess permission
		if !u.CanWrite(vpath) {
			return g.raisePermissionDenied(vm, vpath)
		}

		//Convert the vpath to realpath. Check if it exists
		fsh, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			return raise(err)
		}

		if !fsh.FileSystemAbstraction.FileExists(rpath) || !fsh.FileSystemAbstraction.IsDir(rpath) {
			return raise(errors.New(vpath + " is not a folder"))
		}

		downloadDest := filepath.Join(rpath, filepath.Base(filename))

		//Ok. Download the file
		resp, err := client.Get(decodedURL)
		if err != nil {
			return raise(err)
		}
		defer resp.Body.Close()

		// Create the file
		err = fsh.FileSystemAbstraction.WriteStream(downloadDest, resp.Body, 0775)
		if err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	vm.Set("_http_getb64", func(call otto.FunctionCall) otto.Value {
		//Get URL from function variable and return bytes as base64
		r, _ := vm.ToValue(base64.StdEncoding.EncodeToString(getBody(call)))
		return r
	})

	vm.Set("_http_redirect", func(call otto.FunctionCall) otto.Value {
		//Redirect the current request to another url
		targetUrl, err := call.Argument(0).ToString()
		if err != nil {
			return raise(err)
		}
		if w == nil {
			return raise(errors.New("redirect needs an HTTP request, this script has none"))
		}

		statusCode, err := call.Argument(1).ToInteger()
		if err != nil {
			//Default: Temporary redirect
			statusCode = 307
		}

		w.Header().Set("Location", targetUrl)
		w.WriteHeader(int(statusCode))
		return otto.TrueValue()
	})

	//Wrap all the native code function into an http class
	vm.Run(`
		var http = {};

		//http.request(options) => response object {ok, status, statusText, headers, body, error}
		//options: {url, method, headers, body, bodyBase64, form, json, contentType,
		//          username, password, timeout, followRedirect, responseType}
		http.request = function(options){
			return JSON.parse(_http_request(JSON.stringify(options || {})));
		};

		//http.readPage(url, {timeout, maxBytes, local}) => {url, ok, status, contentType,
		//          title, description, format, text, size, truncated}
		http.readPage = function(url, options){
			return JSON.parse(_http_readpage(String(url), JSON.stringify(options || {})));
		};

		//Classic helpers. http.get / http.post now accept optional headers.
		http.get = function(url, headers){
			if (typeof headers == "undefined"){
				//Backward-compatible fast path: returns body string
				return _http_get(url);
			}
			return http.request({url: url, method: "GET", headers: headers}).body;
		};
		http.post = function(url, body, headers, contentType){
			if (typeof headers == "undefined" && typeof contentType == "undefined"){
				//Backward-compatible fast path: JSON body, returns body string
				return _http_post(url, body);
			}
			return http.request({
				url: url, method: "POST", body: body,
				headers: headers, contentType: contentType
			}).body;
		};

		//Method + body-shape convenience helpers built on http.request.
		http.put = function(url, body, headers, contentType){
			return http.request({url: url, method: "PUT", body: body, headers: headers, contentType: contentType});
		};
		http.patch = function(url, body, headers, contentType){
			return http.request({url: url, method: "PATCH", body: body, headers: headers, contentType: contentType});
		};
		http.delete = function(url, headers){
			return http.request({url: url, method: "DELETE", headers: headers});
		};
		http.postForm = function(url, form, headers){
			return http.request({url: url, method: "POST", form: form, headers: headers});
		};
		http.postJSON = function(url, obj, headers){
			return http.request({url: url, method: "POST", json: obj, headers: headers});
		};

		http.head = _http_head;
		http.download = _http_download;
		http.getb64 = _http_getb64;
		http.getCode = _http_code;
		http.redirect = function(t, c){
			if (typeof(c) == "undefined"){
				c = 307;
			}
			_http_redirect(t,c);
		};
	`)

}
