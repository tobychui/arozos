# PLATFORMS := darwin/amd64 darwin/arm64 freebsd/amd64 linux/386 linux/amd64 linux/arm linux/arm64 linux/mipsle windows/386 windows/amd64 windows/arm windows/arm64
PLATFORMS := darwin/amd64 darwin/arm64 linux/amd64 linux/386 linux/arm linux/arm64 linux/mipsle  linux/riscv64 linux/loong64 windows/amd64 windows/arm64
temp = $(subst /, ,$@)
os = $(word 1, $(temp))
arch = $(word 2, $(temp))

# The OCR engine (Tesseract compiled to WebAssembly) that mod/ocr embeds.
# When it is missing, scripts/tesseract builds it (or reuses its dist/) and
# install.sh copies it in; see scripts/tesseract/README.md.
OCR_ENGINE := mod/ocr/engine/tesseract.wasm.gz
OCR_SCRIPTS := ../scripts/tesseract

all:  web.tar.gz $(PLATFORMS) fixwindows arozos_file_checksum.sha1

binary: $(PLATFORMS)

hash: arozos_file_checksum.sha1

web: web.tar.gz

clean: 
	rm -f arozos_*_*
	rm -f web.tar.gz

ocr-engine: $(OCR_ENGINE)

$(OCR_ENGINE):
	@echo "OCR engine $(OCR_ENGINE) not found"
	@if [ -s $(OCR_SCRIPTS)/dist/tesseract.wasm.gz ]; then \
		echo "Using the engine already built in $(OCR_SCRIPTS)/dist"; \
	else \
		echo "Building it with $(OCR_SCRIPTS)/build.sh (downloads the pinned sources and wasi-sdk)"; \
		sh $(OCR_SCRIPTS)/build.sh; \
	fi
	bash $(OCR_SCRIPTS)/install.sh

$(PLATFORMS): $(OCR_ENGINE)
	@echo "Building $(os)/$(arch)"
#	GOROOT_FINAL=Git/ GOOS=$(os) GOARCH=$(arch) GOARM=6 go build -o './dist/arozos_$(os)_$(arch)'  -ldflags "-s -w" -trimpath
	GOROOT_FINAL=Git/ GOOS=$(os) GOARCH=$(arch) $(if $(filter linux/arm,$(os)/$(arch)),GOARM=6,) go build -o './dist/arozos_$(os)_$(arch)'  -ldflags "-s -w" -trimpath

fixwindows:
	-mv ./dist/arozos_windows_amd64 ./dist/arozos_windows_amd64.exe
	-mv ./dist/arozos_windows_arm64 ./dist/arozos_windows_arm64.exe

web.tar.gz:
	
	@echo "Removing old build resources, if exists"
	-rm -rf ./dist/
	-mkdir ./dist/

	@echo "Moving subfolders to build folder"
	-cp -r ./web ./dist/web/
	# cp -r ./subservice ./dist/subservice/
	-cp -r ./system ./dist/system/

	@ echo "Remove sensitive information"
	-rm ./dist/system/dev.uuid
	-rm ./dist/system/ao.db
	-rm ./dist/system/smtp_conf.json
	-rm ./dist/system/storage.json
	# -mv ./dist/system/storage.json ./dist/system/storage.json.example
	-rm -rf ./dist/system/aecron/
	-rm -rf ./dist/system/logs/
	-rm -rf ./dist/system/cache/
	-rm -rf ./dist/system/storage/
	-rm ./dist/system/cron.json
	-rm ./dist/system/bridge.json
	-rm ./dist/system/auth/authlog.db
	-rm -rf ./dist/system/git/
	-rm -rf ./dist/system/mail/
	-rm -rf ./dist/system/cluster/
	-rm ./dist/system/cluster.db
	-rm ./dist/system/telegram_conf.json
	
	@ echo "Remove ip2country, todo: Add binary base searching for this function"
	-rm -rf "./dist/system/ip2country"

	@ echo "Remove modules that should not go into the build folder"
	-rm -rf "./dist/web/Cyinput"
	-rm -rf "./dist/web/Label Maker"
	-rm -rf "./dist/web/Dummy"
	

	@echo "Creating tarball for all required files"
	-rm ./dist/web.tar.gz
	-cd ./dist/ && COPYFILE_DISABLE=1 tar --exclude='*.psd' --exclude='.DS_Store' --exclude='._*' -czf ./web.tar.gz system/ web/

	@echo "Clearing up unzipped folder structures"
	-rm -rf "./dist/web"
	-rm -rf "./dist/system"

arozos_file_checksum.sha1:
	@echo "Generating the checksum, if sha1sum installed"
	-sha1sum ./dist/web.tar.gz > ./dist/arozos_file_checksum.sha1