package main

import (
	"log"

	"github.com/inkandcoin/ihub/plugins/vitals"
)

func main() {
	if err := vitals.Main(); err != nil {
		log.Fatal(err)
	}
}
