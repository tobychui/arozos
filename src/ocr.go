package main

import (
	"context"
	"encoding/json"
	"errors"
	"image"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/disintegration/imaging"

	"imuslab.com/arozos/mod/ocr"
	prout "imuslab.com/arozos/mod/prouter"
	"imuslab.com/arozos/mod/utils"
)

/*
	Text Recognition (OCR)

	The engine behind the AGI "ocr" library (mod/agi/agi.ocr.go) and the
	"Find text in photos" search of the Photo app. It is Tesseract compiled
	to WebAssembly (mod/ocr), so it runs inside ArozOS on every platform.

	English, Traditional Chinese, Japanese and German ship with the binary.
	Administrators add other languages in System Settings > AI Integration >
	Text Recognition, by downloading them from the tessdata_fast collection
	or uploading a .traineddata file; they are kept in ./system/ocr/tessdata.

	  GET  /system/ocr/languages  installed languages and the download catalog
	  POST /system/ocr/download   code: download a language
	  POST /system/ocr/upload     code, file: add a .traineddata file
	  POST /system/ocr/remove     code: remove an added language
	  POST /system/ocr/test       file, languages, mode: read a test picture

	All endpoints require administrator privileges.
*/

const (
	ocrUploadMaxBytes    = 100 << 20 //A model upload (ValidateModel allows 96 MB)
	ocrTestMaxBytes      = 25 << 20  //A test picture
	ocrTestMaxPixels     = 60_000_000
	ocrDownloadTimeLimit = 10 * time.Minute
)

var (
	ocrEngine *ocr.Engine //nil when text recognition could not start

	//One language download or upload at a time
	ocrInstallMu sync.Mutex
)

// OCREngineInit creates the text recognition engine. It runs before AGIInit,
// which hands the engine to the AGI ocr library. The WebAssembly code is only
// compiled when the first picture is read.
func OCREngineInit() {
	ocrEngine = ocr.NewEngine(ocr.Options{
		DataDir:  filepath.Join("./system", "ocr", "tessdata"),
		CacheDir: filepath.Join("./system", "cache", "ocr"),
	})
}

// OCRSettingInit registers the settings tab and the admin endpoints
func OCRSettingInit() {
	if ocrEngine == nil {
		return
	}
	registerSetting(settingModule{
		Name:         "Text Recognition",
		Desc:         "Languages of the built-in text recognition (OCR) engine",
		IconPath:     "SystemAO/system_setting/img/ocr.svg",
		Group:        "AInteg",
		StartDir:     "SystemAO/advance/ocr.html",
		RequireAdmin: true,
	})

	adminRouter := prout.NewModuleRouter(prout.RouterOption{
		ModuleName:  "System Settings",
		AdminOnly:   true,
		UserHandler: userHandler,
		DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
			utils.SendErrorResponse(w, "Permission Denied")
		},
	})
	adminRouter.HandleFunc("/system/ocr/languages", handleOCRLanguages)
	adminRouter.HandleFunc("/system/ocr/download", handleOCRDownload)
	adminRouter.HandleFunc("/system/ocr/upload", handleOCRUpload)
	adminRouter.HandleFunc("/system/ocr/remove", handleOCRRemove)
	adminRouter.HandleFunc("/system/ocr/test", handleOCRTest)
}

// OCRClose frees the engine on shutdown
func OCRClose() {
	if ocrEngine != nil {
		ocrEngine.Close()
	}
}

func sendOCRJSON(w http.ResponseWriter, v interface{}) {
	js, err := json.Marshal(v)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	utils.SendJSONResponse(w, string(js))
}

// requirePOST answers 405 and returns false for other methods
func requirePOST(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return false
	}
	return true
}

// ocrLanguageCode reads and checks the code form value
func ocrLanguageCode(r *http.Request) (string, error) {
	code := strings.TrimSpace(r.FormValue("code"))
	if !ocr.ValidLanguageCode(code) {
		return "", errors.New("invalid language code")
	}
	return code, nil
}

func handleOCRLanguages(w http.ResponseWriter, r *http.Request) {
	sendOCRJSON(w, map[string]interface{}{
		"version":   ocr.Version(),
		"installed": ocrEngine.Languages(),
		"catalog":   ocrEngine.Catalog(),
	})
}

func handleOCRDownload(w http.ResponseWriter, r *http.Request) {
	if !requirePOST(w, r) {
		return
	}
	code, err := ocrLanguageCode(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if !ocrInstallMu.TryLock() {
		utils.SendErrorResponse(w, "another language is being installed, try again when it finishes")
		return
	}
	defer ocrInstallMu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), ocrDownloadTimeLimit)
	defer cancel()
	if err := ocrEngine.DownloadLanguage(ctx, code); err != nil {
		systemWideLogger.PrintAndLog("OCR", "Download of language "+code+" failed", err)
		utils.SendErrorResponse(w, err.Error())
		return
	}
	systemWideLogger.PrintAndLog("OCR", "Language "+code+" downloaded", nil)
	utils.SendOK(w)
}

func handleOCRUpload(w http.ResponseWriter, r *http.Request) {
	if !requirePOST(w, r) {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, ocrUploadMaxBytes)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		utils.SendErrorResponse(w, "upload too large or unreadable")
		return
	}
	defer r.MultipartForm.RemoveAll()

	file, header, err := r.FormFile("file")
	if err != nil {
		utils.SendErrorResponse(w, "no file uploaded")
		return
	}
	defer file.Close()

	//The code comes from the form, or else from the file name (fra.traineddata)
	if strings.TrimSpace(r.FormValue("code")) == "" {
		r.Form.Set("code", strings.TrimSuffix(filepath.Base(header.Filename), ".traineddata"))
	}
	code, err := ocrLanguageCode(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if !ocrInstallMu.TryLock() {
		utils.SendErrorResponse(w, "another language is being installed, try again when it finishes")
		return
	}
	defer ocrInstallMu.Unlock()

	if err := ocrEngine.AddLanguage(code, file); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	systemWideLogger.PrintAndLog("OCR", "Language "+code+" uploaded", nil)
	utils.SendOK(w)
}

func handleOCRRemove(w http.ResponseWriter, r *http.Request) {
	if !requirePOST(w, r) {
		return
	}
	code, err := ocrLanguageCode(r)
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	if err := ocrEngine.RemoveLanguage(code); err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	systemWideLogger.PrintAndLog("OCR", "Language "+code+" removed", nil)
	utils.SendOK(w)
}

// handleOCRTest reads an uploaded picture, so an admin can check a language
func handleOCRTest(w http.ResponseWriter, r *http.Request) {
	if !requirePOST(w, r) {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, ocrTestMaxBytes)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		utils.SendErrorResponse(w, "picture too large or unreadable")
		return
	}
	defer r.MultipartForm.RemoveAll()

	file, _, err := r.FormFile("file")
	if err != nil {
		utils.SendErrorResponse(w, "no picture uploaded")
		return
	}
	defer file.Close()

	cfg, _, err := image.DecodeConfig(file)
	if err == nil {
		_, err = file.Seek(0, io.SeekStart)
	}
	if err != nil {
		utils.SendErrorResponse(w, "not a picture ArozOS can read (use JPEG, PNG, GIF, BMP or TIFF)")
		return
	}
	if int64(cfg.Width)*int64(cfg.Height) > ocrTestMaxPixels {
		utils.SendErrorResponse(w, "picture too large")
		return
	}
	img, err := imaging.Decode(file, imaging.AutoOrientation(true))
	if err != nil {
		utils.SendErrorResponse(w, "not a picture ArozOS can read (use JPEG, PNG, GIF, BMP or TIFF)")
		return
	}

	langs := []string{}
	if l := strings.TrimSpace(r.FormValue("languages")); l != "" {
		langs = append(langs, l)
	}
	res, err := ocrEngine.Recognize(r.Context(), img, ocr.RecognizeOptions{
		Languages: langs,
		Mode:      strings.TrimSpace(r.FormValue("mode")),
		Timeout:   time.Minute,
	})
	if err != nil {
		utils.SendErrorResponse(w, err.Error())
		return
	}
	sendOCRJSON(w, map[string]interface{}{
		"text":       res.Text,
		"confidence": res.Confidence,
		"lines":      len(res.Lines),
		"languages":  res.Languages,
		"partial":    res.Partial,
		"width":      res.Width,
		"height":     res.Height,
		"duration":   res.Duration.Milliseconds(),
	})
}
