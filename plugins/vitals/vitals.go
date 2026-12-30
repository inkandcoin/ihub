package vitals

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
	kit "github.com/inkandcoin/ihub/internal/plugkit"
)

var metricsList = []string{"cpu", "memory", "disk", "network", "battery", "system", "processes", "ports", "docker"}

var refreshByMetric = map[string]int{
	"cpu": 15, "memory": 15, "disk": 60, "network": 15,
	"battery": 120, "system": 60, "processes": 15, "ports": 15, "docker": 120,
}

type vitalsConfig struct {
	Interval  int    `json:"interval"`
	DiskPath  string `json:"disk_path"`
	Iface     string `json:"iface"`
	Docker    bool   `json:"docker"`
	Processes int    `json:"processes"`
}

type cpuSample struct {
	User    float64 `json:"user"`
	Sys     float64 `json:"sys"`
	Idle    float64 `json:"idle"`
	Percent float64 `json:"percent"`
}

type memSample struct {
	Total      int64    `json:"total,omitempty"`
	Used       *int64   `json:"used,omitempty"`
	Free       *int64   `json:"free,omitempty"`
	Compressed *int64   `json:"compressed,omitempty"`
	Wired      *int64   `json:"wired,omitempty"`
	Swap       swapStat `json:"swap,omitempty"`
}

type swapStat struct {
	Total *int64 `json:"total,omitempty"`
	Used  *int64 `json:"used,omitempty"`
	Free  *int64 `json:"free,omitempty"`
}

type diskSample struct {
	Path    string `json:"path"`
	Total   int64  `json:"total"`
	Used    int64  `json:"used"`
	Free    int64  `json:"free"`
	Percent int64  `json:"percent"`
}

type netSample struct {
	Iface   string   `json:"iface"`
	RxTotal *int64   `json:"rx_total"`
	TxTotal *int64   `json:"tx_total"`
	Rx      *float64 `json:"rx"`
	Tx      *float64 `json:"tx"`
}

type battSample struct {
	Present   bool   `json:"present"`
	Percent   *int   `json:"percent,omitempty"`
	State     string `json:"state,omitempty"`
	Remaining string `json:"remaining,omitempty"`
	AC        bool   `json:"ac,omitempty"`
	Cycles    *int   `json:"cycles,omitempty"`
	Health    *int   `json:"health,omitempty"`
}

type procRow struct {
	PID       int     `json:"pid"`
	CPU       float64 `json:"cpu"`
	Mem       float64 `json:"mem"`
	Command   string  `json:"command"`
	Name      string  `json:"name"`
	Protected bool    `json:"protected"`
}

type portRow struct {
	PID       int    `json:"pid"`
	Port      int    `json:"port"`
	Address   string `json:"address"`
	Process   string `json:"process"`
	UID       *int   `json:"uid"`
	Protected bool   `json:"protected"`
}

type dockerSample struct {
	Running int `json:"running"`
	Paused  int `json:"paused"`
	Stopped int `json:"stopped"`
	Images  int `json:"images"`
}

type sampleData struct {
	Ts        float64       `json:"ts"`
	CPU       *cpuSample    `json:"cpu"`
	Load      []float64     `json:"load"`
	Cores     *int          `json:"cores"`
	Mem       *memSample    `json:"mem"`
	Disk      *diskSample   `json:"disk"`
	Net       netSample     `json:"net"`
	Battery   battSample    `json:"battery"`
	Processes int           `json:"processes"`
	Top       []procRow     `json:"top"`
	Ports     []portRow     `json:"ports"`
	Docker    *dockerSample `json:"docker"`
	Uptime    *int64        `json:"uptime,omitempty"`
	BootAt    *int64        `json:"boot_at,omitempty"`
}

func configPath() string { return filepath.Join(kit.ConfigRoot(), "vitals.json") }

func normalizeConfig(raw map[string]any) vitalsConfig {
	cfg := vitalsConfig{Interval: 3, DiskPath: "/", Iface: "", Docker: true, Processes: 5}
	if raw == nil {
		return cfg
	}
	if n, ok := toInt(raw["interval"]); ok {
		cfg.Interval = clamp(n, 1, 60)
	}
	if s, ok := raw["disk_path"].(string); ok && strings.TrimSpace(s) != "" {
		cfg.DiskPath = clipStr(strings.TrimSpace(s), 200)
	}
	if s, ok := raw["iface"].(string); ok {
		cfg.Iface = clipStr(strings.TrimSpace(s), 32)
	}
	if b, ok := raw["docker"].(bool); ok {
		cfg.Docker = b
	}
	if n, ok := toInt(raw["processes"]); ok {
		cfg.Processes = clamp(n, 1, 12)
	}
	return cfg
}

func loadConfig() vitalsConfig {
	raw, err := os.ReadFile(configPath())
	if err != nil {
		return normalizeConfig(nil)
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return normalizeConfig(nil)
	}
	return normalizeConfig(m)
}

func saveConfig(cfg vitalsConfig) error {
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(configPath(), append(raw, '\n'), 0o644)
}

// ---------------------------------------------------------------- command runner

func runCmd(timeout time.Duration, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(),
		"LC_ALL=C",
		"PATH="+strings.TrimRight(os.Getenv("PATH"), ":")+":/usr/local/bin:/opt/homebrew/bin:/usr/sbin:/sbin",
	)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return "", err
	}
	return out.String(), nil
}

func maybeCmd(timeout time.Duration, name string, args ...string) string {
	s, err := runCmd(timeout, name, args...)
	if err != nil {
		return ""
	}
	return s
}

// ---------------------------------------------------------------- collectors (macOS)

var (
	cpuRe      = regexp.MustCompile(`([\d.]+)%\s*user,\s*([\d.]+)%\s*sys,\s*([\d.]+)%\s*idle`)
	loadRe     = regexp.MustCompile(`\d+\.\d+`)
	pageRe     = regexp.MustCompile(`([\w \-]+?):\s+(\d+)\.?\s*$`)
	swapRe     = regexp.MustCompile(`total = ([\d.]+)M\s+used = ([\d.]+)M\s+free = ([\d.]+)M`)
	ifaceRe    = regexp.MustCompile(`interface:\s*(\S+)`)
	battRe     = regexp.MustCompile(`(\d+)%;\s*([^;]+);\s*([\d:]+)\s+remaining`)
	battAltRe  = regexp.MustCompile(`(\d+)%;\s*([^;]+);`)
	cycleRe    = regexp.MustCompile(`"CycleCount"\s*=\s*(\d+)`)
	healthRe   = regexp.MustCompile(`"MaxCapacity"\s*=\s*(\d+)`)
	bootRe     = regexp.MustCompile(`sec = (\d+)`)
)

func round1(f float64) float64 { return math.Round(f*10) / 10 }

func collectCPU() *cpuSample {
	// `top -l 2` second sample measures interval delta (no Mach cgo needed).
	text := maybeCmd(4*time.Second, "top", "-l", "2", "-n", "0")
	matches := cpuRe.FindAllStringSubmatch(text, -1)
	if len(matches) == 0 {
		return nil
	}
	last := matches[len(matches)-1]
	u, _ := strconv.ParseFloat(last[1], 64)
	s, _ := strconv.ParseFloat(last[2], 64)
	i, _ := strconv.ParseFloat(last[3], 64)
	return &cpuSample{User: round1(u), Sys: round1(s), Idle: round1(i), Percent: round1(u + s)}
}

func collectLoad() []float64 {
	text := maybeCmd(2*time.Second, "sysctl", "-n", "vm.loadavg")
	matches := loadRe.FindAllString(text, 3)
	out := []float64{}
	for _, m := range matches {
		if f, err := strconv.ParseFloat(m, 64); err == nil {
			out = append(out, f)
		}
	}
	return out
}

func sysctlInt(key string) *int {
	text := strings.TrimSpace(maybeCmd(2*time.Second, "sysctl", "-n", key))
	n, err := strconv.Atoi(text)
	if err != nil {
		return nil
	}
	return &n
}

func collectMem() *memSample {
	keysOut := maybeCmd(2*time.Second, "sysctl", "-n", "hw.memsize", "hw.pagesize")
	lines := strings.Split(strings.TrimSpace(keysOut), "\n")
	var memsize, pagesize int64 = 0, 0
	if len(lines) > 0 {
		memsize, _ = strconv.ParseInt(strings.TrimSpace(lines[0]), 10, 64)
	}
	if len(lines) > 1 {
		pagesize, _ = strconv.ParseInt(strings.TrimSpace(lines[1]), 10, 64)
	}
	pages := map[string]int64{}
	for _, line := range strings.Split(maybeCmd(2*time.Second, "vm_stat"), "\n") {
		if m := pageRe.FindStringSubmatch(line); m != nil {
			v, _ := strconv.ParseInt(m[2], 10, 64)
			pages[strings.ToLower(strings.TrimSpace(m[1]))] = v
		}
	}
	page := pagesize
	if page == 0 {
		page = 16384
	}
	freePages := pages["pages free"] + pages["pages speculative"]
	out := &memSample{}
	if memsize > 0 {
		out.Total = memsize
	}
	if freePages > 0 {
		freeBytes := freePages * page
		used := memsize - freeBytes
		if used < 0 {
			used = 0
		}
		comp := pages["pages occupied by compressor"] * page
		wired := pages["pages wired down"] * page
		out.Used = &used
		out.Free = &freeBytes
		out.Compressed = &comp
		out.Wired = &wired
	}
	swapText := maybeCmd(2*time.Second, "sysctl", "-n", "vm.swapusage")
	if m := swapRe.FindStringSubmatch(swapText); m != nil {
		var totalB, usedB, freeB int64
		if f, err := strconv.ParseFloat(m[1], 64); err == nil {
			totalB = int64(f * 1024 * 1024)
		}
		if f, err := strconv.ParseFloat(m[2], 64); err == nil {
			usedB = int64(f * 1024 * 1024)
		}
		if f, err := strconv.ParseFloat(m[3], 64); err == nil {
			freeB = int64(f * 1024 * 1024)
		}
		out.Swap = swapStat{Total: &totalB, Used: &usedB, Free: &freeB}
	}
	return out
}

func collectDisk(path string) *diskSample {
	out, err := runCmd(3*time.Second, "df", "-k", path)
	if err != nil {
		return nil
	}
	lines := []string{}
	for _, l := range strings.Split(out, "\n") {
		if strings.TrimSpace(l) != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) < 2 {
		return nil
	}
	parts := strings.Fields(lines[len(lines)-1])
	if len(parts) < 4 {
		return nil
	}
	usedK, e1 := strconv.ParseInt(parts[2], 10, 64)
	freeK, e2 := strconv.ParseInt(parts[3], 10, 64)
	if e1 != nil || e2 != nil {
		return nil
	}
	used, free := usedK*1024, freeK*1024
	usable := used + free
	pct := int64(0)
	if usable > 0 {
		pct = int64(math.Round(float64(used) / float64(usable) * 100))
	}
	return &diskSample{Path: path, Total: usable, Used: used, Free: free, Percent: pct}
}

func defaultIface() string {
	m := ifaceRe.FindStringSubmatch(maybeCmd(2*time.Second, "route", "-n", "get", "default"))
	if m != nil {
		return m[1]
	}
	return ""
}

func netCounters() map[string][2]int64 {
	counters := map[string][2]int64{}
	lines := strings.Split(maybeCmd(3*time.Second, "netstat", "-ibn"), "\n")
	for i, line := range lines {
		if i == 0 {
			continue
		}
		parts := strings.Fields(line)
		link := -1
		for idx, tok := range parts {
			if strings.HasPrefix(tok, "<Link#") {
				link = idx
				break
			}
		}
		if len(parts) < 9 || link < 0 || link+7 >= len(parts) {
			continue
		}
		name := strings.TrimSuffix(parts[0], "*")
		if _, exists := counters[name]; exists {
			continue
		}
		rx, e1 := strconv.ParseInt(parts[link+4], 10, 64)
		tx, e2 := strconv.ParseInt(parts[link+7], 10, 64)
		if e1 == nil && e2 == nil {
			counters[name] = [2]int64{rx, tx}
		}
	}
	return counters
}

var netLast = struct {
	sync.Mutex
	m map[string][3]float64
}{m: map[string][3]float64{}}

func collectNet(iface string) netSample {
	counters := netCounters()
	chosen := iface
	if chosen == "" {
		chosen = defaultIface()
	}
	if chosen == "" {
		keys := make([]string, 0, len(counters))
		for k := range counters {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if len(keys) > 0 {
			chosen = keys[0]
		}
	}
	empty := netSample{Iface: chosen}
	cur, ok := counters[chosen]
	if !ok {
		return empty
	}
	now := float64(time.Now().UnixMilli()) / 1000.0
	netLast.Lock()
	defer netLast.Unlock()
	prev, hasPrev := netLast.m[chosen]
	if !hasPrev {
		first := cur
		prevTs := now
		time.Sleep(250 * time.Millisecond)
		counters = netCounters()
		cur, ok = counters[chosen]
		if !ok {
			return empty
		}
		now = float64(time.Now().UnixMilli()) / 1000.0
		prev = [3]float64{prevTs, float64(first[0]), float64(first[1])}
		hasPrev = true
	}
	netLast.m[chosen] = [3]float64{now, float64(cur[0]), float64(cur[1])}

	rxTotal, txTotal := cur[0], cur[1]
	empty.RxTotal, empty.TxTotal = &rxTotal, &txTotal
	span := now - prev[0]
	if hasPrev && span >= 0.2 && float64(cur[0]) >= prev[1] && float64(cur[1]) >= prev[2] {
		rateRx := (float64(cur[0]) - prev[1]) / span
		rateTx := (float64(cur[1]) - prev[2]) / span
		empty.Rx, empty.Tx = &rateRx, &rateTx
	}
	return empty
}

func isProtectedPID(pid int, uid *int, port int) bool {
	if pid <= 1 || pid == os.Getpid() || pid == os.Getppid() {
		return true
	}
	if port != 0 && port == 8790 {
		return true
	}
	if uid != nil && *uid == 0 && os.Geteuid() != 0 {
		return true
	}
	return false
}

var psLineRe = regexp.MustCompile(`^\s*(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\S.*)$`)

func collectProcesses(limit int) (int, []procRow) {
	text := maybeCmd(3*time.Second, "ps", "-A", "-o", "pid=,pcpu=,pmem=,comm=", "-r")
	rows := []procRow{}
	total := 0
	for _, line := range strings.Split(text, "\n") {
		m := psLineRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		pid, err1 := strconv.Atoi(m[1])
		cpu, err2 := strconv.ParseFloat(m[2], 64)
		mem, err3 := strconv.ParseFloat(m[3], 64)
		command := strings.TrimSpace(m[4])
		if err1 != nil || err2 != nil || err3 != nil || command == "" {
			continue
		}
		total++
		if len(rows) >= limit {
			continue
		}
		name := command
		if slash := strings.LastIndex(command, "/"); slash >= 0 {
			name = command[slash+1:]
		}
		rows = append(rows, procRow{PID: pid, CPU: cpu, Mem: mem, Command: command, Name: name, Protected: isProtectedPID(pid, nil, 0)})
	}
	return total, rows
}

func listPorts() []portRow {
	text := maybeCmd(4*time.Second, "lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcnTu")
	rows := []portRow{}
	seen := map[string]bool{}
	curPID := -1
	curCmd := ""
	var curUID *int

	for _, line := range strings.Split(text, "\n") {
		if len(line) < 2 {
			continue
		}
		tag, val := line[0], line[1:]
		switch tag {
		case 'p':
			pid, err := strconv.Atoi(val)
			if err != nil {
				curPID = -1
			} else {
				curPID = pid
			}
			curCmd = ""
			curUID = nil
		case 'c':
			curCmd = val
		case 'u':
			if u, err := strconv.Atoi(val); err == nil {
				curUID = &u
			}
		case 'n':
			if curPID < 0 {
				continue
			}
			colon := strings.LastIndex(val, ":")
			if colon < 0 {
				continue
			}
			port, err := strconv.Atoi(val[colon+1:])
			if err != nil {
				continue
			}
			addr := val[:colon]
			if addr == "" {
				addr = "*"
			}
			key := fmt.Sprintf("%d|%d|%s", curPID, port, addr)
			if seen[key] {
				continue
			}
			seen[key] = true
			procName := curCmd
			if procName == "" {
				procName = fmt.Sprintf("pid:%d", curPID)
			}
			rows = append(rows, portRow{
				PID: curPID, Port: port, Address: addr, Process: procName, UID: curUID,
				Protected: isProtectedPID(curPID, curUID, port),
			})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Port != rows[j].Port {
			return rows[i].Port < rows[j].Port
		}
		return rows[i].PID < rows[j].PID
	})
	if rows == nil {
		rows = []portRow{}
	}
	return rows
}

func collectBattery() battSample {
	text := maybeCmd(2*time.Second, "pmset", "-g", "batt")
	if !strings.Contains(text, "InternalBattery") {
		return battSample{Present: false}
	}
	m := battRe.FindStringSubmatch(text)
	remaining := ""
	if m == nil {
		m = battAltRe.FindStringSubmatch(text)
	} else {
		remaining = strings.TrimSpace(m[3])
	}
	out := battSample{Present: true, AC: strings.Contains(text, "AC Power")}
	if m != nil {
		pct, _ := strconv.Atoi(m[1])
		out.Percent = &pct
		out.State = strings.TrimSpace(m[2])
		out.Remaining = remaining
	}
	ioreg := maybeCmd(2*time.Second, "ioreg", "-r", "-c", "AppleSmartBattery", "-w0")
	if cm := cycleRe.FindStringSubmatch(ioreg); cm != nil {
		if n, err := strconv.Atoi(cm[1]); err == nil {
			out.Cycles = &n
		}
	}
	if hm := healthRe.FindStringSubmatch(ioreg); hm != nil {
		if n, err := strconv.Atoi(hm[1]); err == nil {
			out.Health = &n
		}
	}
	return out
}

func collectDocker(enabled bool) *dockerSample {
	if !enabled {
		return nil
	}
	text := strings.TrimSpace(maybeCmd(2*time.Second, "docker", "info", "--format",
		"{{.ContainersRunning}} {{.ContainersPaused}} {{.ContainersStopped}} {{.Images}}"))
	parts := strings.Fields(text)
	if len(parts) < 4 {
		return nil
	}
	r, e1 := strconv.Atoi(parts[0])
	p, e2 := strconv.Atoi(parts[1])
	s, e3 := strconv.Atoi(parts[2])
	im, e4 := strconv.Atoi(parts[3])
	if e1 != nil || e2 != nil || e3 != nil || e4 != nil {
		return nil
	}
	return &dockerSample{Running: r, Paused: p, Stopped: s, Images: im}
}

var sampleCache struct {
	sync.Mutex
	at   time.Time
	data *sampleData
}

func sample(force bool) (*sampleData, error) {
	if !isDarwin() {
		return nil, errors.New("vitals is only supported on macOS")
	}
	cfg := loadConfig()
	ttl := time.Duration(cfg.Interval) * time.Second
	if ttl < time.Second {
		ttl = time.Second
	}
	sampleCache.Lock()
	if !force && sampleCache.data != nil && time.Since(sampleCache.at) < ttl {
		data := sampleCache.data
		sampleCache.Unlock()
		return data, nil
	}
	sampleCache.Unlock()

	data := collectAll(cfg)

	sampleCache.Lock()
	sampleCache.data = data
	sampleCache.at = time.Now()
	sampleCache.Unlock()
	return data, nil
}

func invalidateSample() {
	sampleCache.Lock()
	sampleCache.at = time.Time{}
	sampleCache.data = nil
	sampleCache.Unlock()
}

func collectAll(cfg vitalsConfig) *sampleData {
	now := time.Now().Unix()
	s := &sampleData{Ts: float64(now)}

	var wg sync.WaitGroup
	wg.Add(9)
	go func() { defer wg.Done(); s.CPU = collectCPU() }()
	go func() { defer wg.Done(); s.Load = collectLoad() }()
	go func() { defer wg.Done(); s.Cores = sysctlInt("hw.ncpu") }()
	go func() { defer wg.Done(); s.Mem = collectMem() }()
	go func() { defer wg.Done(); s.Disk = collectDisk(cfg.DiskPath) }()
	go func() { defer wg.Done(); s.Net = collectNet(cfg.Iface) }()
	go func() { defer wg.Done(); s.Battery = collectBattery() }()
	go func() { defer wg.Done(); s.Processes, s.Top = collectProcesses(cfg.Processes) }()
	go func() { defer wg.Done(); s.Ports = listPorts() }()
	dockerCh := make(chan *dockerSample, 1)
	go func() { dockerCh <- collectDocker(cfg.Docker) }()

	var uptime *int64
	go func() {
		m := bootRe.FindStringSubmatch(maybeCmd(2*time.Second, "sysctl", "-n", "kern.boottime"))
		if m != nil {
			sec, err := strconv.ParseInt(m[1], 10, 64)
			if err == nil {
				up := now - sec
				if up < 0 {
					up = 0
				}
				uptime = &up
			}
		}
	}()
	wg.Wait()
	s.Docker = <-dockerCh
	s.Uptime = uptime
	if s.Load == nil {
		s.Load = []float64{}
	}
	if s.Top == nil {
		s.Top = []procRow{}
	}
	return s
}

func isDarwin() bool { return runtime.GOOS == "darwin" }

// ---------------------------------------------------------------- rendering

func humanBytes(v *int64) string {
	if v == nil {
		return "—"
	}
	size := float64(*v)
	for _, cut := range []struct {
		v   float64
		u   string
	}{{1 << 40, "T"}, {1 << 30, "G"}, {1 << 20, "M"}, {1024, "K"}} {
		if math.Abs(size) >= cut.v {
			return fmt.Sprintf("%.1f%s", size/cut.v, cut.u)
		}
	}
	return fmt.Sprintf("%.0fB", size)
}

func rateText(v *float64) string {
	if v == nil {
		return "—"
	}
	if *v < 1024 {
		return fmt.Sprintf("%.0f B/s", *v)
	}
	b := int64(math.Round(*v))
	return humanBytes(&b) + "/s"
}

func durationText(v *int64) string {
	if v == nil {
		return "—"
	}
	total := int(*v)
	days, rest := total/86400, total%86400
	hours, rest := rest/3600, rest%3600
	minutes := rest / 60
	if days > 0 {
		return fmt.Sprintf("%dd %dh", days, hours)
	}
	if hours > 0 {
		return fmt.Sprintf("%dh %dm", hours, minutes)
	}
	return fmt.Sprintf("%dm", minutes)
}

func batteryStateText(raw string, ac bool, locale string) string {
	text := strings.ToLower(raw)
	switch {
	case strings.Contains(text, "discharg"):
		return vt(locale, "state.discharging", nil)
	case strings.Contains(text, "finish"):
		return vt(locale, "state.finishing", nil)
	case strings.Contains(text, "not charging"):
		return vt(locale, "state.idle", nil)
	case strings.Contains(text, "charged"):
		return vt(locale, "state.charged", nil)
	case strings.Contains(text, "charging"):
		return vt(locale, "state.charging", nil)
	}
	if ac {
		return vt(locale, "state.ac", nil)
	}
	return vt(locale, "state.unknown", nil)
}

func renderMetric(metric string, s *sampleData, cfg vitalsConfig, locale string) (string, []kit.Block, []kit.DetailItem) {
	blocks := []kit.Block{}
	detailText := []string{}
	summary := "—"
	addBlock := func(label, value string) {
		if value != "" && value != "<nil>" {
			blocks = append(blocks, kit.Block{Label: label, Value: value})
		}
	}
	loadText := "—"
	if len(s.Load) > 0 {
		loadText = fmt.Sprintf("%.2f", s.Load[0])
	}
	cpu := s.CPU
	if cpu == nil {
		cpu = &cpuSample{}
	}
	f1 := func(v float64) string { return strconv.FormatFloat(v, 'f', -1, 64) }
	pctCPU := f1(cpu.Percent)
	if cpu.Percent == 0 {
		pctCPU = "0"
	}

	switch metric {
	case "cpu":
		detailText = append(detailText, vt(locale, "detail.cpu", map[string]any{"user": f1(cpu.User), "sys": f1(cpu.Sys), "idle": f1(cpu.Idle)}))
		percentStr := pctCPU + "%"
		addBlock(vt(locale, "label.cpu", nil), percentStr)
		addBlock(vt(locale, "label.load", nil), loadText)
		cores := "—"
		if s.Cores != nil {
			cores = strconv.Itoa(*s.Cores)
		}
		addBlock(vt(locale, "label.cores", nil), cores)
		addBlock(vt(locale, "label.user", nil), f1(cpu.User)+"%")
		addBlock(vt(locale, "label.sys", nil), f1(cpu.Sys)+"%")
		addBlock(vt(locale, "label.idle", nil), f1(cpu.Idle)+"%")
		summary = vt(locale, "cell.cpu", map[string]any{"percent": pctCPU, "load": loadText})

	case "memory":
		mem := s.Mem
		if mem == nil {
			mem = &memSample{}
		}
		var pct any = "—"
		if mem.Total > 0 && mem.Used != nil {
			pct = int64(math.Round(float64(*mem.Used) / float64(mem.Total) * 100))
		}
		addBlock(vt(locale, "label.used", nil), humanBytes(mem.Used))
		addBlock(vt(locale, "label.free", nil), humanBytes(mem.Free))
		addBlock(vt(locale, "label.compressed", nil), humanBytes(mem.Compressed))
		addBlock(vt(locale, "label.wired", nil), humanBytes(mem.Wired))
		addBlock(vt(locale, "label.swap", nil), humanBytes(mem.Swap.Used))
		if mem.Swap.Total != nil && *mem.Swap.Total != 0 {
			detailText = append(detailText, vt(locale, "detail.swap", map[string]any{"used": humanBytes(mem.Swap.Used), "total": humanBytes(mem.Swap.Total)}))
		}
		detailText = append(detailText, vt(locale, "detail.wired", map[string]any{"wired": humanBytes(mem.Wired)}))
		summary = vt(locale, "cell.memory", map[string]any{"used": humanBytes(mem.Used), "total": humanBytes(ptrInt64(&mem.Total)), "percent": pct})

	case "disk":
		d := s.Disk
		if d == nil {
			d = &diskSample{Path: cfg.DiskPath}
		}
		addBlock(vt(locale, "label.used", nil), humanBytes(&d.Used))
		addBlock(vt(locale, "label.free", nil), humanBytes(&d.Free))
		pctStr := "—"
		if d.Path != "" || s.Disk != nil {
			pctStr = strconv.FormatInt(d.Percent, 10)
		}
		addBlock(vt(locale, "label.percent", nil), pctStr+"%")
		detailText = append(detailText, vt(locale, "detail.disk", map[string]any{"total": humanBytes(&d.Total)}))
		path := d.Path
		if path == "" {
			path = cfg.DiskPath
		}
		summary = vt(locale, "cell.disk", map[string]any{"path": path, "percent": pctStr})

	case "network":
		n := s.Net
		addBlock(vt(locale, "label.down", nil), rateText(n.Rx))
		addBlock(vt(locale, "label.up", nil), rateText(n.Tx))
		addBlock(vt(locale, "label.received", nil), humanBytes(n.RxTotal))
		addBlock(vt(locale, "label.sent", nil), humanBytes(n.TxTotal))
		iface := n.Iface
		if iface == "" {
			iface = "—"
		}
		detailText = append(detailText, vt(locale, "detail.net", map[string]any{"iface": iface, "sent": humanBytes(n.TxTotal)}))
		summary = vt(locale, "cell.net", map[string]any{"down": rateText(n.Rx), "up": rateText(n.Tx)})

	case "battery":
		b := s.Battery
		if !b.Present {
			summary = vt(locale, "cell.battery_none", nil)
			detailText = append(detailText, vt(locale, "detail.battery_none", nil))
		} else {
			state := batteryStateText(b.State, b.AC, locale)
			pct := "—"
			if b.Percent != nil {
				pct = strconv.Itoa(*b.Percent)
			}
			addBlock(vt(locale, "label.battery", nil), pct+"%")
			addBlock(vt(locale, "label.state", nil), state)
			cycles := "—"
			if b.Cycles != nil && *b.Cycles != 0 {
				cycles = strconv.Itoa(*b.Cycles)
			}
			addBlock(vt(locale, "label.cycles", nil), cycles)
			if b.Remaining != "" {
				detailText = append(detailText, vt(locale, "detail.remaining", map[string]any{"time": b.Remaining}))
			}
			if b.Health != nil {
				detailText = append(detailText, vt(locale, "detail.health", map[string]any{"percent": *b.Health}))
			}
			summary = vt(locale, "cell.battery", map[string]any{"percent": pct, "state": state})
		}

	case "system":
		var swapUsed *int64
		if s.Mem != nil {
			swapUsed = s.Mem.Swap.Used
		}
		upStr := durationText(s.Uptime)
		addBlock(vt(locale, "label.uptime", nil), upStr)
		procStr := "—"
		if s.Processes > 0 {
			procStr = strconv.Itoa(s.Processes)
		}
		addBlock(vt(locale, "label.processes", nil), procStr)
		addBlock(vt(locale, "label.swap", nil), humanBytes(swapUsed))
		if len(s.Load) == 3 {
			detailText = append(detailText, vt(locale, "detail.load", map[string]any{
				"one": fmt.Sprintf("%.2f", s.Load[0]), "five": fmt.Sprintf("%.2f", s.Load[1]), "fifteen": fmt.Sprintf("%.2f", s.Load[2]),
			}))
		}
		summary = vt(locale, "cell.system", map[string]any{"uptime": upStr})

	case "processes":
		rows := s.Top
		for i, r := range rows {
			if i >= 6 {
				break
			}
			addBlock(kit.Clip(r.Name, 18), fmt.Sprintf("%.0f%%", r.CPU))
		}
		for _, r := range rows {
			detailText = append(detailText, vt(locale, "detail.process", map[string]any{
				"name": kit.Clip(r.Name, 24), "cpu": fmt.Sprintf("%.1f", r.CPU), "mem": fmt.Sprintf("%.1f", r.Mem),
			}))
		}
		if len(rows) > 0 {
			summary = vt(locale, "cell.processes", map[string]any{"name": kit.Clip(rows[0].Name, 18), "cpu": fmt.Sprintf("%.0f", rows[0].CPU)})
		} else {
			summary = vt(locale, "cell.processes_none", nil)
		}

	case "ports":
		for i, p := range s.Ports {
			if i >= 6 {
				break
			}
			addBlock(fmt.Sprintf(":%d", p.Port), kit.Clip(p.Process, 14))
		}
		for i, p := range s.Ports {
			if i >= 5 {
				break
			}
			detailText = append(detailText, vt(locale, "detail.port", map[string]any{"port": p.Port, "process": kit.Clip(p.Process, 20), "pid": p.PID}))
		}
		if len(s.Ports) > 0 {
			summary = vt(locale, "cell.ports", map[string]any{"count": len(s.Ports)})
		} else {
			summary = vt(locale, "cell.ports_none", nil)
		}

	case "docker":
		if s.Docker == nil {
			summary = vt(locale, "cell.docker_missing", nil)
			detailText = append(detailText, vt(locale, "detail.docker_missing", nil))
		} else {
			dk := s.Docker
			addBlock(vt(locale, "label.running", nil), strconv.Itoa(dk.Running))
			addBlock(vt(locale, "label.stopped", nil), strconv.Itoa(dk.Stopped))
			addBlock(vt(locale, "label.images", nil), strconv.Itoa(dk.Images))
			if dk.Paused > 0 {
				detailText = append(detailText, vt(locale, "detail.paused", map[string]any{"count": dk.Paused}))
			}
			summary = vt(locale, "cell.docker", map[string]any{"running": dk.Running, "stopped": dk.Stopped})
		}
	}

	detail := make([]kit.DetailItem, 0, len(detailText))
	for _, line := range detailText {
		if line != "" {
			detail = append(detail, kit.DetailItem{Text: line})
		}
	}
	return summary, blocks, detail
}

func ptrInt64(v *int64) *int64 {
	if v == nil {
		return nil
	}
	return v
}

// ---------------------------------------------------------------- HTTP

func NewHandler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /tile/cells", func(w http.ResponseWriter, r *http.Request) {
		locale := kit.Locale(r)
		if !isDarwin() {
			kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": []kit.Cell{}})
			return
		}
		s, err := sample(false)
		if err != nil || s == nil {
			kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": []kit.Cell{}})
			return
		}
		cfg := loadConfig()
		cells := make([]kit.Cell, 0, len(metricsList))
		now := time.Now().Unix()
		for idx, metric := range metricsList {
			summary, blocks, detail := renderMetric(metric, s, cfg, locale)
			if len(detail) > 5 {
				detail = detail[:5]
			}
			cells = append(cells, kit.Cell{
				ID:         "vitals." + metric,
				Title:      vt(locale, "metric."+metric, nil),
				Status:     "ok",
				Summary:    kit.Clip(summary, 80),
				Href:       "/?tool=vitals",
				Zone:       "status",
				Order:      90 + idx,
				StaleAfter: refreshByMetric[metric] * 4,
				Source:     "vitals:" + metric,
				Blocks:     blocks,
				Detail:     detail,
				UpdatedAt:  now,
			})
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": cells})
	})

	mux.HandleFunc("GET /api/vitals", func(w http.ResponseWriter, r *http.Request) {
		locale := kit.Locale(r)
		s, err := sample(false)
		if err != nil || s == nil {
			kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "supported": false})
			return
		}
		cfg := loadConfig()
		cards := map[string]any{}
		for _, m := range metricsList {
			summary, blocks, detail := renderMetric(m, s, cfg, locale)
			cards[m] = map[string]any{"summary": summary, "blocks": blocks, "detail": detail}
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok": true, "supported": true, "config": cfg, "path": configPath(), "sample": s, "cards": cards,
		})
	})

	mux.HandleFunc("GET /api/vitals/ports", func(w http.ResponseWriter, r *http.Request) {
		ports := listPorts()
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "ports": ports, "count": len(ports)})
	})

	mux.HandleFunc("GET /api/vitals/config", func(w http.ResponseWriter, r *http.Request) {
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "config": loadConfig(), "path": configPath(), "supported": isDarwin()})
	})

	mux.HandleFunc("POST /api/vitals/config", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if !kit.DecodeJSON(w, r, &body) {
			return
		}
		merged := map[string]any{}
		cur := loadConfig()
		merged["interval"], merged["disk_path"], merged["iface"] = cur.Interval, cur.DiskPath, cur.Iface
		merged["docker"], merged["processes"] = cur.Docker, cur.Processes
		for _, k := range []string{"interval", "disk_path", "iface", "docker", "processes"} {
			if v, exists := body[k]; exists && v != nil {
				merged[k] = v
			}
		}
		saved := normalizeConfig(merged)
		if err := saveConfig(saved); err != nil {
			kit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		invalidateSample()
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "config": saved, "path": configPath()})
	})

	mux.HandleFunc("POST /api/vitals/process/kill", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			PID   any  `json:"pid"`
			Force bool `json:"force"`
		}
		if !kit.DecodeJSON(w, r, &body) {
			return
		}
		pid, ok := toInt(body.PID)
		if !ok || pid <= 1 {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "protected pid"})
			return
		}
		if isProtectedPID(pid, nil, 0) {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "cannot kill ihub or protected process"})
			return
		}
		for _, row := range listPorts() {
			if row.PID == pid && row.Port == 8790 {
				kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "cannot kill process serving ihub's port 8790"})
				return
			}
		}
		sig := syscall.SIGTERM
		sigName := "SIGTERM"
		if body.Force {
			sig = syscall.SIGKILL
			sigName = "SIGKILL"
		}
		if err := syscall.Kill(pid, sig); err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		invalidateSample()
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "pid": pid, "signal": sigName})
	})

	return mux
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case float64:
		if n == float64(int(n)) {
			return int(n), true
		}
	case int64:
		return int(n), true
	case json.Number:
		i, err := n.Int64()
		return int(i), err == nil
	case string:
		i, err := strconv.Atoi(strings.TrimSpace(n))
		return i, err == nil
	}
	return 0, false
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func clipStr(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func toStr(v any) string {
	if v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	default:
		return fmt.Sprint(x)
	}
}

// Main serves the plugin as a standalone process on IHUB_LISTEN.
func Main() error {
	return kit.Run("vitals", NewHandler())
}
