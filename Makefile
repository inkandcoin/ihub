.PHONY: test vet build-web build-server build-desktop build-linux build-go-plugins package-macos clean

VERSION ?= 0.1.0
LDFLAGS := -s -w -X github.com/inkandcoin/ihub/internal/config.Version=$(VERSION)

test:
	go test -race -tags server -count=1 ./...

vet:
	CGO_ENABLED=0 go vet -tags purego ./...
	CGO_ENABLED=0 go vet -tags server ./...

build-web:
	cd web && npm run build && touch dist/.gitkeep

build-server: build-web
	mkdir -p bin
	CGO_ENABLED=0 go build -tags server -ldflags "$(LDFLAGS)" -o bin/ihub .

build-desktop: build-web
	mkdir -p bin
	CGO_ENABLED=0 go build -tags purego -ldflags "$(LDFLAGS)" -o bin/ihub-desktop .

build-linux: build-web
	mkdir -p bin
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -tags server -ldflags "$(LDFLAGS)" -o bin/ihub-linux-amd64 .

# Standalone Go plugins (httpjson, rss, vitals): separate binaries, never linked into the core.
build-go-plugins:
	@set -e; for id in httpjson rss vitals; do \
		mkdir -p dist/plugins/$$id && \
		CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o dist/plugins/$$id/$$id ./cmd/plugins/$$id && \
		cp plugins/$$id/manifest.json dist/plugins/$$id/manifest.json && \
		if [ -d plugins/$$id/panel ]; then \
			rm -rf dist/plugins/$$id/panel && cp -R plugins/$$id/panel dist/plugins/$$id/panel; \
		fi; \
	done
	@echo "Built standalone Go plugins into dist/plugins"

package-macos: build-desktop
	@rm -rf bin/ihub.app
	@mkdir -p bin/ihub.app/Contents/MacOS bin/ihub.app/Contents/Resources
	@cp bin/ihub-desktop bin/ihub.app/Contents/MacOS/ihub
	@cp assets/icon.icns bin/ihub.app/Contents/Resources/icon.icns
	@printf '%s\n' \
		'<?xml version="1.0" encoding="UTF-8"?>' \
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' \
		'<plist version="1.0"><dict>' \
		'  <key>CFBundleExecutable</key><string>ihub</string>' \
		'  <key>CFBundleIconFile</key><string>icon</string>' \
		'  <key>CFBundleIdentifier</key><string>app.ihub.desktop</string>' \
		'  <key>CFBundleName</key><string>ihub</string>' \
		'  <key>CFBundleVersion</key><string>$(VERSION)</string>' \
		'  <key>CFBundleShortVersionString</key><string>$(VERSION)</string>' \
		'  <key>LSUIElement</key><true/>' \
		'  <key>NSHighResolutionCapable</key><true/>' \
		'  <key>NSLocalNetworkUsageDescription</key>' \
		'  <string>ihub needs local network access to connect to your LAN services and plugins.</string>' \
		'  <key>NSAppTransportSecurity</key>' \
		'  <dict>' \
		'    <key>NSAllowsLocalNetworking</key><true/>' \
		'    <key>NSExceptionDomains</key>' \
		'    <dict>' \
		'      <key>localhost</key>' \
		'      <dict>' \
		'        <key>NSIncludesSubdomains</key><true/>' \
		'        <key>NSExceptionAllowsInsecureHTTPLoads</key><true/>' \
		'      </dict>' \
		'    </dict>' \
		'  </dict>' \
		'</dict></plist>' > bin/ihub.app/Contents/Info.plist
	@codesign --force --deep --sign - bin/ihub.app >/dev/null 2>&1 || true
	@echo "Packaged bin/ihub.app"

clean:
	rm -rf bin web/dist/*
