.PHONY: build test clean install

build:
	mkdir -p bin
	go build -o bin/pinpoint-go ./cmd/pinpoint-go

install:
	go install ./cmd/pinpoint-go

test:
	go test -v -race ./...

clean:
	rm -rf bin
