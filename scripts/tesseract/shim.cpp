// shim.cpp: the C entry points of tesseract.wasm, called by mod/ocr through
// wazero. One module instance holds one TessBaseAPI and is used by one
// goroutine at a time, so the state below is per instance, not shared.
//
// Memory contract: Go reserves buffers with ocr_alloc, writes into them, and
// gives them back with ocr_free. Strings are NUL terminated UTF-8. The result
// of ocr_recognize stays valid until the next ocr_recognize or ocr_clear.

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>

#include <tesseract/baseapi.h>
#include <tesseract/ocrclass.h>
#include <tesseract/version.h>

#define OCR_EXPORT(name) extern "C" __attribute__((export_name(#name)))

namespace {
tesseract::TessBaseAPI *api = nullptr;
char *result = nullptr; // TSV of the last recognition (new[] by Tesseract)
}

OCR_EXPORT(ocr_alloc) void *ocr_alloc(uint32_t size) {
  return std::malloc(size == 0 ? 1 : size);
}

OCR_EXPORT(ocr_free) void ocr_free(void *ptr) { std::free(ptr); }

OCR_EXPORT(ocr_version) const char *ocr_version() { return TESSERACT_VERSION_STR; }

// ocr_init loads the models of langs ("eng", "eng+chi_tra") from datapath,
// a folder holding <lang>.traineddata. Returns 0 on success.
OCR_EXPORT(ocr_init) int32_t ocr_init(const char *datapath, const char *langs) {
  if (api != nullptr) {
    api->End();
    delete api;
  }
  api = new tesseract::TessBaseAPI();
  if (api->Init(datapath, langs, tesseract::OEM_LSTM_ONLY) != 0) {
    delete api;
    api = nullptr;
    return -1;
  }
  // Keep the spacing of the page: Chinese and Japanese lines do not get a
  // space between every character
  api->SetVariable("preserve_interword_spaces", "1");
  return 0;
}

// ocr_set_variable sets a Tesseract parameter. Returns 1 when it was set.
OCR_EXPORT(ocr_set_variable) int32_t ocr_set_variable(const char *name, const char *value) {
  if (api == nullptr) {
    return 0;
  }
  return api->SetVariable(name, value) ? 1 : 0;
}

// ocr_clear drops the image and the result of the last recognition
OCR_EXPORT(ocr_clear) void ocr_clear() {
  delete[] result;
  result = nullptr;
  if (api != nullptr) {
    api->Clear();
  }
}

// ocr_recognize reads the text of an image of width x height pixels with
// bytes_per_pixel (1 gray, 3 RGB, 4 RGBA) and bytes_per_line. psm is the
// Tesseract page segmentation mode and timeout_ms a time limit (0: none).
// Returns 0 when done, 1 when the time limit cut it short (the result holds
// what was read), and a negative number on failure.
OCR_EXPORT(ocr_recognize) int32_t ocr_recognize(const uint8_t *pixels, int32_t width, int32_t height,
                                                int32_t bytes_per_pixel, int32_t bytes_per_line,
                                                int32_t psm, int32_t timeout_ms) {
  if (api == nullptr) {
    return -1;
  }
  ocr_clear();
  api->SetPageSegMode(static_cast<tesseract::PageSegMode>(psm));
  api->SetImage(pixels, width, height, bytes_per_pixel, bytes_per_line);

  tesseract::ETEXT_DESC monitor;
  if (timeout_ms > 0) {
    monitor.set_deadline_msecs(timeout_ms);
  }
  if (api->Recognize(&monitor) != 0) {
    return -2;
  }
  result = api->GetTSVText(0);
  if (result == nullptr) {
    return -3;
  }
  return monitor.deadline_exceeded() ? 1 : 0;
}

// ocr_result returns the TSV of the last recognition (level, page, block,
// paragraph, line, word, left, top, width, height, confidence, text)
OCR_EXPORT(ocr_result) const char *ocr_result() { return result == nullptr ? "" : result; }

OCR_EXPORT(ocr_result_len) uint32_t ocr_result_len() {
  return result == nullptr ? 0 : static_cast<uint32_t>(std::strlen(result));
}

// ocr_end frees the engine and its models
OCR_EXPORT(ocr_end) void ocr_end() {
  ocr_clear();
  if (api != nullptr) {
    api->End();
    delete api;
    api = nullptr;
  }
}
