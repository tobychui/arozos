# Compiles Leptonica + Tesseract (LSTM engine only) and shim.cpp to one
# WebAssembly module for WASI preview 1. Run through build.sh, which fetches
# the pinned sources into $(WORK) and passes WASI_SDK, WORK and OUT.

SYSROOT  := $(WASI_SDK)/share/wasi-sysroot
CC       := $(WASI_SDK)/bin/clang
CXX      := $(WASI_SDK)/bin/clang++
HERE     := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))

LEPT     := $(WORK)/src/leptonica
TESS     := $(WORK)/src/tesseract
GEN      := $(WORK)/gen
OBJ      := $(WORK)/obj

TARGET   := --target=wasm32-wasip1 --sysroot=$(SYSROOT)
# -ffile-prefix-map: source paths in assert messages are relative, so the
# module does not hold the build folder and builds are reproducible
OPT      := -O2 -msimd128 -ffunction-sections -fdata-sections -DNDEBUG \
	-ffile-prefix-map=$(WORK)/src/=

# Leptonica: every file in src/ (format readers it lacks libraries for build
# as stubs, see config/leptonica/config_auto.h)
LEPT_CFLAGS := $(TARGET) $(OPT) -DHAVE_CONFIG_H -I$(HERE)config/leptonica -I$(GEN) -I$(LEPT)/src \
	-D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID \
	-Wno-everything
LEPT_SRCS := $(wildcard $(LEPT)/src/*.c)
LEPT_OBJS := $(patsubst $(LEPT)/src/%.c,$(OBJ)/leptonica/%.o,$(LEPT_SRCS))

# TESSERACT_IMAGEDATA_AS_PIX keeps text line images as pixels: by default
# Tesseract stores them as PNG between steps, and this build has no libpng.
# TESSERACT_DISABLE_DEBUG_FONTS skips the debug overlay font (a TIFF).
#
# Tesseract: cmake/SourceLists.cmake of 5.5.5 with DISABLED_LEGACY_ENGINE,
# without the C API, the renderers, the CPU specific dot products, the
# training tools and viewer/svutil.cpp (the ScrollView socket client, which
# GRAPHICS_DISABLED leaves unused)
TESS_DIRS := api arch ccmain ccstruct ccutil classify cutil dict lstm textord viewer wordrec
TESS_CXXFLAGS := $(TARGET) $(OPT) -std=c++17 -fno-exceptions -fignore-exceptions \
	-DHAVE_CONFIG_H -DDISABLED_LEGACY_ENGINE -DGRAPHICS_DISABLED -DTESS_EXPORTS \
	-DTESSERACT_IMAGEDATA_AS_PIX -DTESSERACT_DISABLE_DEBUG_FONTS \
	-D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS \
	-I$(HERE)config/tesseract -I$(GEN) -I$(TESS)/include $(addprefix -I$(TESS)/src/,$(TESS_DIRS)) \
	-I$(GEN) -I$(LEPT)/src -Wno-everything

TESS_SRCS := \
	api/baseapi.cpp \
	arch/dotproduct.cpp arch/simddetect.cpp arch/intsimdmatrix.cpp \
	ccmain/applybox.cpp ccmain/control.cpp ccmain/fontstyle.cpp ccmain/linerec.cpp \
	ccmain/ltrresultiterator.cpp ccmain/mutableiterator.cpp ccmain/output.cpp \
	ccmain/pageiterator.cpp ccmain/pagesegmain.cpp ccmain/pagewalk.cpp ccmain/paragraphs.cpp \
	ccmain/paramsd.cpp ccmain/pgedit.cpp ccmain/reject.cpp ccmain/resultiterator.cpp \
	ccmain/tessedit.cpp ccmain/tesseractclass.cpp ccmain/tessvars.cpp ccmain/thresholder.cpp \
	ccmain/werdit.cpp \
	ccstruct/blamer.cpp ccstruct/blobbox.cpp ccstruct/blobs.cpp ccstruct/blread.cpp \
	ccstruct/boxread.cpp ccstruct/boxword.cpp ccstruct/coutln.cpp ccstruct/detlinefit.cpp \
	ccstruct/dppoint.cpp ccstruct/image.cpp ccstruct/imagedata.cpp ccstruct/linlsq.cpp \
	ccstruct/matrix.cpp ccstruct/mod128.cpp ccstruct/normalis.cpp ccstruct/ocrblock.cpp \
	ccstruct/ocrpara.cpp ccstruct/ocrrow.cpp ccstruct/otsuthr.cpp ccstruct/pageres.cpp \
	ccstruct/pdblock.cpp ccstruct/points.cpp ccstruct/polyblk.cpp ccstruct/quadlsq.cpp \
	ccstruct/quspline.cpp ccstruct/ratngs.cpp ccstruct/rect.cpp ccstruct/rejctmap.cpp \
	ccstruct/seam.cpp ccstruct/split.cpp ccstruct/statistc.cpp ccstruct/stepblob.cpp \
	ccstruct/werd.cpp \
	ccutil/ccutil.cpp ccutil/errcode.cpp ccutil/params.cpp ccutil/scanutils.cpp \
	ccutil/serialis.cpp ccutil/tessdatamanager.cpp ccutil/tprintf.cpp ccutil/unichar.cpp \
	ccutil/unicharcompress.cpp ccutil/unicharmap.cpp ccutil/unicharset.cpp \
	classify/classify.cpp \
	cutil/oldlist.cpp \
	dict/context.cpp dict/dawg.cpp dict/dawg_cache.cpp dict/dict.cpp dict/stopper.cpp dict/trie.cpp \
	lstm/convolve.cpp lstm/dropout.cpp lstm/fullyconnected.cpp lstm/functions.cpp lstm/input.cpp \
	lstm/lstm.cpp lstm/lstmrecognizer.cpp lstm/maxpool.cpp lstm/network.cpp lstm/networkio.cpp \
	lstm/parallel.cpp lstm/plumbing.cpp lstm/recodebeam.cpp lstm/reconfig.cpp lstm/reversed.cpp \
	lstm/series.cpp lstm/stridemap.cpp lstm/weightmatrix.cpp \
	textord/alignedblob.cpp textord/baselinedetect.cpp textord/bbgrid.cpp textord/blkocc.cpp \
	textord/blobgrid.cpp textord/ccnontextdetect.cpp textord/cjkpitch.cpp textord/colfind.cpp \
	textord/colpartition.cpp textord/colpartitiongrid.cpp textord/colpartitionset.cpp \
	textord/devanagari_processing.cpp textord/drawtord.cpp textord/edgblob.cpp textord/edgloop.cpp \
	textord/equationdetectbase.cpp textord/fpchop.cpp textord/gap_map.cpp textord/imagefind.cpp \
	textord/linefind.cpp textord/makerow.cpp textord/oldbasel.cpp textord/pithsync.cpp \
	textord/pitsync1.cpp textord/scanedg.cpp textord/sortflts.cpp textord/strokewidth.cpp \
	textord/tabfind.cpp textord/tablefind.cpp textord/tablerecog.cpp textord/tabvector.cpp \
	textord/textlineprojection.cpp textord/textord.cpp textord/topitch.cpp textord/tordmain.cpp \
	textord/tospace.cpp textord/tovars.cpp textord/underlin.cpp textord/wordseg.cpp \
	textord/workingpartset.cpp \
	viewer/scrollview.cpp viewer/svmnode.cpp \
	wordrec/tface.cpp wordrec/wordrec.cpp
TESS_OBJS := $(patsubst %.cpp,$(OBJ)/tesseract/%.o,$(TESS_SRCS))

SHIM_OBJ := $(OBJ)/shim.o $(OBJ)/wasi_stubs.o

LDFLAGS := $(TARGET) -mexec-model=reactor -fno-exceptions \
	-Wl,--gc-sections -Wl,--strip-all -Wl,-z,stack-size=8388608 \
	-lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-getpid

.PHONY: all
all: $(OUT)

$(OBJ)/leptonica/%.o: $(LEPT)/src/%.c
	@mkdir -p $(dir $@)
	$(CC) $(LEPT_CFLAGS) -c $< -o $@

$(OBJ)/tesseract/%.o: $(TESS)/src/%.cpp
	@mkdir -p $(dir $@)
	$(CXX) $(TESS_CXXFLAGS) -c $< -o $@

$(OBJ)/shim.o: $(HERE)shim.cpp
	@mkdir -p $(dir $@)
	$(CXX) $(TESS_CXXFLAGS) -c $< -o $@

$(OBJ)/wasi_stubs.o: $(HERE)wasi_stubs.c
	@mkdir -p $(dir $@)
	$(CC) $(TARGET) $(OPT) -c $< -o $@

$(OBJ)/tesseract.wasm: $(LEPT_OBJS) $(TESS_OBJS) $(SHIM_OBJ)
	$(CXX) $(LDFLAGS) -o $@ $^

$(OUT): $(OBJ)/tesseract.wasm
	@mkdir -p $(dir $@)
	gzip -9 -n -c $< > $@
