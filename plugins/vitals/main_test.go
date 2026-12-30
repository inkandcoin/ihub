package vitals

import (
	"strings"
	"testing"
)

func TestRenderVitalsMetrics(t *testing.T) {
	up := int64(90061)
	used := int64(16 * 1024 * 1024 * 1024)
	pct := 80
	s := &sampleData{
		Load:   []float64{1.25, 1.1, 0.9},
		Cores:  ptrInt(10),
		Uptime: &up,
		Mem:    &memSample{Total: 32 * 1024 * 1024 * 1024, Used: &used},
		CPU:    &cpuSample{User: 10, Sys: 5, Idle: 85, Percent: 15},
		Battery: battSample{Present: true, Percent: &pct, State: "charging"},
	}
	cfg := vitalsConfig{DiskPath: "/"}

	sumCPU, blocksCPU, _ := renderMetric("cpu", s, cfg, "zh-CN")
	if sumCPU != "15% · 负载 1.25" || len(blocksCPU) != 6 {
		t.Fatalf("unexpected cpu render: %s %+v", sumCPU, blocksCPU)
	}

	sumMem, _, _ := renderMetric("memory", s, cfg, "zh-CN")
	if sumMem != "16.0G / 32.0G（50%）" {
		t.Fatalf("unexpected mem summary: %s", sumMem)
	}

	sumSys, _, _ := renderMetric("system", s, cfg, "en")
	if sumSys != "up 1d 1h" {
		t.Fatalf("unexpected system summary: %s", sumSys)
	}

	sumBat, _, _ := renderMetric("battery", s, cfg, "zh-CN")
	if sumBat != "80% · 充电中" {
		t.Fatalf("unexpected battery summary: %s", sumBat)
	}

	sumMissing, _, detailMissing := renderMetric("docker", &sampleData{}, cfg, "en")
	if sumMissing != "Docker is not answering" || len(detailMissing) != 1 || !strings.Contains(detailMissing[0].Text, "docker CLI") {
		t.Fatalf("unexpected docker missing render: %s", sumMissing)
	}

	// Protect PID 1, self, and port 8790 owner.
	if !isProtectedPID(1, nil, 0) || !isProtectedPID(123, nil, 8790) {
		t.Fatal("guardrail failed")
	}
}

func ptrInt(n int) *int { return &n }
