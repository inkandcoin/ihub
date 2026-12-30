package main

import (
	"log"

	"github.com/inkandcoin/ihub/plugins/rss"
)

func main() {
	if err := rss.Main(); err != nil {
		log.Fatal(err)
	}
}
