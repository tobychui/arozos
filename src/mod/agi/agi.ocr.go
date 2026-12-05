package agi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"time"

	"github.com/robertkrimen/otto"

	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/ocr"
)

/*
	AJGI OCR Library

	Reads the text in pictures with the embedded Tesseract engine
	(mod/ocr, Tesseract compiled to WebAssembly and run inside the
	server, so nothing needs to be installed on the host).

	ocr.recognize(file, options)  read a picture, returns {text, confidence, lines, ...}
	ocr.languages()               the installed languages
	ocr.hasLanguage(code)         true when a language can be used now

	Languages are Tesseract model codes (eng, chi_tra, jpn, deu, ...); an
	administrator adds more in System Settings > AI Integration > Text
	Recognition.
*/

// Longest time limit a script may ask for, in seconds
const ocrMaxTimeoutSeconds = 600

func (g *Gateway) OCRLibRegister() {
	err := g.RegisterLib("ocr", g.injectOCRFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

// ocrCallOptions is the options object of ocr.recognize as the script sends it
type ocrCallOptions struct {
	Languages     json.RawMessage `json:"languages"`     //"eng+chi_tra" or ["eng", "chi_tra"]
	Mode          string          `json:"mode"`          //auto, sparse, column, block, line, word
	MinConfidence float64         `json:"minConfidence"` //0-100
	MaxSide       int             `json:"maxSide"`       //pixels
	Timeout       float64         `json:"timeout"`       //seconds
	Lines         *bool           `json:"lines"`         //false leaves out the lines and words
}

// parseOCROptions turns the JSON options of ocr.recognize into engine options.
// It also reports whether the lines should be returned.
func parseOCROptions(raw string) (ocr.RecognizeOptions, bool, error) {
	opt := ocr.RecognizeOptions{}
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "null" || raw == "undefined" {
		return opt, true, nil
	}
	var in ocrCallOptions
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return opt, true, errors.New("invalid options: " + err.Error())
	}

	if len(in.Languages) > 0 && string(in.Languages) != "null" {
		var one string
		var many []string
		if err := json.Unmarshal(in.Languages, &one); err == nil {
			if strings.TrimSpace(one) != "" {
				opt.Languages = []string{strings.TrimSpace(one)}
			}
		} else if err := json.Unmarshal(in.Languages, &many); err == nil {
			for _, code := range many {
				if code = strings.TrimSpace(code); code != "" {
					opt.Languages = append(opt.Languages, code)
				}
			}
		} else {
			return opt, true, errors.New("languages must be a string like \"eng+chi_tra\" or an array of codes")
		}
	}

	opt.Mode = strings.ToLower(strings.TrimSpace(in.Mode))
	if in.MinConfidence < 0 || in.MinConfidence > 100 || math.IsNaN(in.MinConfidence) {
		return opt, true, errors.New("minConfidence must be between 0 and 100")
	}
	opt.MinConfidence = in.MinConfidence
	if in.MaxSide < 0 {
		return opt, true, errors.New("maxSide must not be negative")
	}
	opt.MaxSide = in.MaxSide
	if in.Timeout < 0 || math.IsNaN(in.Timeout) {
		return opt, true, errors.New("timeout must not be negative")
	}
	if in.Timeout > ocrMaxTimeoutSeconds {
		in.Timeout = ocrMaxTimeoutSeconds
	}
	opt.Timeout = time.Duration(in.Timeout * float64(time.Second))

	withLines := in.Lines == nil || *in.Lines
	return opt, withLines, nil
}

// ocrResultJSON is what ocr.recognize hands back to the script
type ocrResultJSON struct {
	Text       string     `json:"text"`
	Confidence float64    `json:"confidence"`
	Lines      []ocr.Line `json:"lines"`
	Width      int        `json:"width"`
	Height     int        `json:"height"`
	Languages  []string   `json:"languages"`
	Partial    bool       `json:"partial"`
	Duration   int64      `json:"duration"` //milliseconds
}

func newOCRResultJSON(res *ocr.Result, withLines bool) ocrResultJSON {
	out := ocrResultJSON{
		Text:       res.Text,
		Confidence: res.Confidence,
		Lines:      res.Lines,
		Width:      res.Width,
		Height:     res.Height,
		Languages:  res.Languages,
		Partial:    res.Partial,
		Duration:   res.Duration.Milliseconds(),
	}
	if !withLines || out.Lines == nil {
		out.Lines = []ocr.Line{}
	}
	if out.Languages == nil {
		out.Languages = []string{}
	}
	return out
}

func (g *Gateway) injectOCRFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	scriptFsh := payload.ScriptFsh
	engine := g.Option.OCREngine

	//A reading stops when the page that asked for it goes away
	ctx := context.Background()
	if payload.Request != nil {
		ctx = payload.Request.Context()
	}

	//ocr.recognize(file, options) => {text, confidence, lines, width, height, languages, partial, duration}
	vm.Set("_ocr_recognize", func(call otto.FunctionCall) otto.Value {
		if engine == nil {
			return g.RaiseError(vm, errNameOCR, errors.New("text recognition is not available on this server"))
		}
		vpath := getOttoStringArg(call, 0)
		if vpath == "" {
			return g.RaiseError(vm, errNameOCR, errors.New("no picture given"))
		}
		opt, withLines, err := parseOCROptions(getOttoStringArg(call, 1))
		if err != nil {
			return g.RaiseError(vm, errNameOCR, err)
		}

		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)
		if !u.CanRead(vpath) {
			return g.raisePermissionDenied(vm, vpath)
		}
		fsh, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			return g.RaiseError(vm, errNameOCR, err)
		}
		img, err := loadUprightImage(fsh, rpath)
		if err != nil {
			return g.RaiseError(vm, errNameOCR, errors.New("cannot open picture "+vpath+": "+err.Error()))
		}
		res, err := engine.Recognize(ctx, img, opt)
		if err != nil {
			return g.RaiseError(vm, errNameOCR, err)
		}
		js, _ := json.Marshal(newOCRResultJSON(res, withLines))
		value, _ := vm.ToValue(string(js))
		return value
	})

	//ocr.languages() => [{code, name, builtin, added, installed, size}]
	vm.Set("_ocr_languages", func(call otto.FunctionCall) otto.Value {
		langs := []ocr.Language{}
		if engine != nil {
			langs = engine.Languages()
		}
		js, _ := json.Marshal(langs)
		value, _ := vm.ToValue(string(js))
		return value
	})

	//ocr.hasLanguage(code) => bool
	vm.Set("_ocr_hasLanguage", func(call otto.FunctionCall) otto.Value {
		code := strings.TrimSpace(getOttoStringArg(call, 0))
		ok := engine != nil && engine.HasLanguage(code)
		value, _ := vm.ToValue(ok)
		return value
	})

	vm.Run(`
		var ocr = {};
		ocr.version = "` + ocr.Version() + `";
		ocr.recognize = function(file, options){
			return JSON.parse(_ocr_recognize(file, JSON.stringify(options || {})));
		};
		ocr.languages = function(){
			return JSON.parse(_ocr_languages());
		};
		ocr.hasLanguage = function(code){
			return _ocr_hasLanguage(code);
		};
	`)
}
