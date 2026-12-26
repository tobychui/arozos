package hwdev

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"strconv"
	"strings"
)

func itoa(n int) string { return strconv.Itoa(n) }

// edid is what a monitor says about itself
type edid struct {
	vendor         string //three letters
	name           string
	serial         string
	width, height  int //preferred resolution
	cmWide, cmTall int
	year           int
}

// monitorMakers names the vendor codes seen most
var monitorMakers = map[string]string{
	"ACI": "ASUS", "ACR": "Acer", "AOC": "AOC", "APP": "Apple", "AUO": "AU Optronics", "AUS": "ASUS", "BNQ": "BenQ", "BOE": "BOE",
	"CMN": "Innolux", "DEL": "Dell", "ENC": "EIZO", "GBT": "Gigabyte", "GSM": "LG", "HPN": "HP", "HWP": "HP", "IVM": "iiyama",
	"LEN": "Lenovo", "LGD": "LG Display", "MSI": "MSI", "NEC": "NEC", "PHL": "Philips", "SAM": "Samsung", "SDC": "Samsung Display",
	"SHP": "Sharp", "SNY": "Sony", "VSC": "ViewSonic", "XMI": "Xiaomi",
}

func parseEDID(b []byte) (edid, bool) {
	var e edid
	if len(b) < 128 || !bytes.Equal(b[:8], []byte{0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0}) {
		return e, false
	}
	id := binary.BigEndian.Uint16(b[8:]) //three letters of five bits
	for _, shift := range []uint{10, 5, 0} {
		if c := byte(id >> shift & 31); c >= 1 && c <= 26 {
			e.vendor += string(rune('A' + c - 1))
		}
	}
	e.cmWide, e.cmTall = int(b[21]), int(b[22])
	if b[17] > 0 {
		e.year = 1990 + int(b[17])
	}
	for at := 54; at+18 <= 126; at += 18 {
		d := b[at : at+18]
		if d[0] != 0 || d[1] != 0 { //a timing; the first is the preferred one
			if e.width == 0 {
				e.width, e.height = int(d[2])|int(d[4]&0xf0)<<4, int(d[5])|int(d[7]&0xf0)<<4
			}
			continue
		}
		text := func() string {
			s, _, _ := bytes.Cut(d[5:], []byte{'\n'})
			return strings.TrimSpace(printable(string(s)))
		}
		switch d[3] {
		case 0xfc:
			e.name = text()
		case 0xff:
			e.serial = text()
		}
	}
	return e, true
}

// describe adds what the monitor says to its device
func (e edid) describe(d *Device) {
	maker := monitorMakers[e.vendor]
	if maker == "" {
		maker = e.vendor
	}
	d.Manufacturer = maker
	if e.name != "" {
		d.Name = e.name
		if maker != "" && !strings.HasPrefix(strings.ToLower(e.name), strings.ToLower(maker)) {
			d.Name = maker + " " + e.name
		}
	}
	if e.width > 0 && e.height > 0 {
		d.detail("resolution", fmt.Sprintf("%d x %d", e.width, e.height))
	}
	if e.cmWide > 0 && e.cmTall > 0 {
		d.detail("screenSize", fmt.Sprintf("%d x %d cm", e.cmWide, e.cmTall))
	}
	if e.year > 0 {
		d.detail("year", itoa(e.year))
	}
	d.detail("serial", e.serial)
}

// printable drops what does not belong into a name
func printable(s string) string {
	return strings.Map(func(r rune) rune {
		if r < ' ' || r == 0x7f || r == 0xfffd {
			return -1
		}
		return r
	}, s)
}
