.PHONY: build test clean

build:
	mkdir -p bin/shim
	go build -o bin/pinpoint-go-toolexec ./cmd/pinpoint-go-toolexec
	go build -o bin/shim/go ./cmd/pinpoint-go-shim

test:
	go test -v -race ./...

clean:
	rm -rf bin
