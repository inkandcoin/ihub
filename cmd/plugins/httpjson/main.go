package main

import (
	"log"

	"github.com/inkandcoin/ihub/plugins/httpjson"
)

func main() {
	if err := httpjson.Main(); err != nil {
		log.Fatal(err)
	}
}
