package smart

import (
	"errors"
	"strings"
	"testing"
)

func TestParseHealth(t *testing.T) {
	cases := []struct {
		name   string
		json   string
		status string
		detail string
	}{
		{"healthy", `{"model_name":"Disk A","serial_number":" S1 ","smart_status":{"passed":true},
			"ata_smart_attributes":{"table":[{"id":5,"name":"Reallocated_Sector_Ct","raw":{"value":0}},{"id":9,"name":"Power_On_Hours","raw":{"value":30000}}]}}`, HealthOK, ""},
		{"reallocated", `{"smart_status":{"passed":true},
			"ata_smart_attributes":{"table":[{"id":5,"raw":{"value":8}},{"id":197,"raw":{"value":2}}]}}`, HealthWarning, "8 reallocated sectors, 2 sectors waiting"},
		{"failed in the past", `{"smart_status":{"passed":true},
			"ata_smart_attributes":{"table":[{"id":190,"name":"Airflow_Temperature_Cel","when_failed":"In_the_past","raw":{"value":40}}]}}`, HealthWarning, "Airflow Temperature Cel failed in the past"},
		{"failing", `{"smart_status":{"passed":false},
			"ata_smart_attributes":{"table":[{"id":5,"name":"Reallocated_Sector_Ct","when_failed":"FAILING_NOW","raw":{"value":900}}]}}`, HealthFailing, "the overall health test failed, Reallocated Sector Ct is failing, 900 reallocated"},
		{"nvme worn", `{"smart_status":{"passed":true},"nvme_smart_health_information_log":{"critical_warning":0,"media_errors":3,"percentage_used":104,"available_spare":100,"available_spare_threshold":10}}`, HealthWarning, "3 media errors, worn out (104% used)"},
		{"nvme read only", `{"smart_status":{"passed":true},"nvme_smart_health_information_log":{"critical_warning":8}}`, HealthFailing, "the disk reports that it is no longer reliable"},
		{"nvme spare", `{"smart_status":{"passed":true},"nvme_smart_health_information_log":{"critical_warning":1,"available_spare":5,"available_spare_threshold":10}}`, HealthWarning, "critical warning 0x1, 5% spare left"},
	}
	for _, c := range cases {
		h, err := parseHealth([]byte(c.json))
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if h.Status != c.status || !strings.HasPrefix(h.Detail, c.detail) {
			t.Errorf("%s: %q %q, want %q %q", c.name, h.Status, h.Detail, c.status, c.detail)
		}
	}
	h, _ := parseHealth([]byte(cases[0].json))
	if h.Model != "Disk A" || h.Serial != "S1" {
		t.Errorf("model and serial: %+v", h)
	}
	for _, bad := range []string{``, `{`, `{"smartctl":{"exit_status":2}}`} {
		if _, err := parseHealth([]byte(bad)); !errors.Is(err, ErrNoAnswer) {
			t.Errorf("%q: %v", bad, err)
		}
	}
}

func TestRank(t *testing.T) {
	if !(rank(HealthFailing) > rank(HealthWarning) && rank(HealthWarning) > rank(HealthOK) && rank("") == rank(HealthOK)) {
		t.Error("ranks out of order")
	}
}

func TestDisksOf(t *testing.T) {
	disks, err := DisksOf(t.TempDir())
	if err != nil {
		t.Skipf("the disk of the temporary folder is not known here: %v", err)
	}
	if len(disks) == 0 || disks[0] == "" {
		t.Errorf("disks: %q", disks)
	}
}
