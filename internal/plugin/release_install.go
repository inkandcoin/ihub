package plugin

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

// InstallOptions controls how Manager installs a plugin.
// Mode: "auto" (Release bundle first, fall back to git clone if no release/asset),
// "release" (prebuilt bundle only), or "git" (git clone only).
type InstallOptions struct {
	Source string
	Subdir string
	Force  bool
	Mode   string
	Ref    string
}

// InstallReport describes where and how a plugin was installed from.
type InstallReport struct {
	Source           string `json:"source"`
	ResolvedRepo     string `json:"resolved_repo,omitempty"`
	Method           string `json:"method"` // local | release | git-clone
	Ref              string `json:"ref,omitempty"`
	Asset            string `json:"asset,omitempty"`
	SHA256           string `json:"sha256,omitempty"`
	ChecksumVerified bool   `json:"checksum_verified"`
}

// CatalogEntry mirrors one entry in the ihub-plugins registry.json index.
type CatalogEntry struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	NameZH        string `json:"name_zh"`
	Description   string `json:"description"`
	DescriptionZH string `json:"description_zh"`
	Repo          string `json:"repo"`
	Subdir        string `json:"subdir,omitempty"`
	Version       string `json:"version"`
	MinIhub       string `json:"min_ihub"`
	Ref           string `json:"ref"`
}

var (
	errReleaseUnavailable = errors.New("prebuilt release bundle unavailable")

	regCacheMu   sync.Mutex
	regCacheURL  string
	regCacheAt   time.Time
	regCacheData []CatalogEntry
)

func registryIndexURL() string {
	if u := strings.TrimSpace(os.Getenv("IHUB_REGISTRY_URL")); u != "" {
		return u
	}
	return "https://raw.githubusercontent.com/ihub-plugins/ihub-plugins/main/registry.json"
}

func githubAPIBase() string {
	if u := strings.TrimSpace(os.Getenv("IHUB_GITHUB_API_URL")); u != "" {
		return strings.TrimRight(u, "/")
	}
	return "https://api.github.com"
}

func installerHTTPClient() *http.Client {
	return &http.Client{Timeout: 5 * time.Minute}
}

func newInstallerRequest(ctx context.Context, method, rawURL string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ihub-plugin-installer/1.0")
	u, _ := url.Parse(rawURL)
	host := ""
	if u != nil {
		host = strings.ToLower(u.Hostname())
	}
	isGitHub := host == "api.github.com" || strings.HasSuffix(host, "github.com") || strings.HasSuffix(host, "githubusercontent.com")
	if isGitHub {
		req.Header.Set("Accept", "application/vnd.github+json")
		if tok := firstNonEmpty(os.Getenv("GH_TOKEN"), os.Getenv("GITHUB_TOKEN")); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	return req, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// FetchCatalog fetches registry.json (cached 5 minutes per URL).
func (m *Manager) FetchCatalog(ctx context.Context) ([]CatalogEntry, error) {
	u := registryIndexURL()
	regCacheMu.Lock()
	if regCacheURL == u && time.Since(regCacheAt) < 5*time.Minute && regCacheData != nil {
		out := append([]CatalogEntry(nil), regCacheData...)
		regCacheMu.Unlock()
		return out, nil
	}
	regCacheMu.Unlock()

	req, err := newInstallerRequest(ctx, http.MethodGet, u)
	if err != nil {
		return nil, err
	}
	resp, err := installerHTTPClient().Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch registry failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fetch registry returned HTTP %d", resp.StatusCode)
	}
	var body struct {
		Plugins []CatalogEntry `json:"plugins"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&body); err != nil {
		return nil, fmt.Errorf("decode registry: %w", err)
	}
	regCacheMu.Lock()
	regCacheURL = u
	regCacheAt = time.Now()
	regCacheData = append([]CatalogEntry(nil), body.Plugins...)
	regCacheMu.Unlock()
	return body.Plugins, nil
}

func isBarePluginID(s string) bool {
	if s == "" || strings.ContainsAny(s, "/\\.:") {
		return false
	}
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

// splitRepoAndRef splits trailing "@tag" when it appears after the last "/".
func splitRepoAndRef(raw string) (string, string) {
	s := strings.TrimSpace(raw)
	idx := strings.LastIndex(s, "@")
	lastSlash := strings.LastIndex(s, "/")
	if idx > 0 && idx > lastSlash && idx < len(s)-1 {
		return s[:idx], s[idx+1:]
	}
	return s, ""
}

func parseGitHubOwnerRepo(raw string) (string, string, bool) {
	base, ref := splitRepoAndRef(raw)
	if strings.HasPrefix(base, "https://github.com/") || strings.HasPrefix(base, "http://github.com/") {
		u, err := url.Parse(base)
		if err != nil {
			return "", "", false
		}
		parts := strings.Split(strings.Trim(u.Path, "/"), "/")
		if len(parts) >= 2 && parts[0] != "" && parts[1] != "" {
			repo := strings.TrimSuffix(parts[1], ".git")
			return parts[0] + "/" + repo, ref, true
		}
		return "", "", false
	}
	if strings.HasPrefix(base, "git@github.com:") {
		return "", ref, false
	}
	parts := strings.Split(strings.Trim(base, "/"), "/")
	if len(parts) == 2 && parts[0] != "" && parts[1] != "" && !strings.Contains(parts[1], " ") {
		return parts[0] + "/" + strings.TrimSuffix(parts[1], ".git"), ref, true
	}
	return "", ref, false
}

// InstallWithOptions installs a plugin from a local directory, registry short ID,
// owner/repo[@ref], GitHub URL, direct .tar.gz/.zip URL, or git URL.
func (m *Manager) InstallWithOptions(opts InstallOptions) (Manifest, InstallReport, error) {
	source := strings.TrimSpace(opts.Source)
	mode := strings.ToLower(strings.TrimSpace(opts.Mode))
	if mode == "" {
		mode = "auto"
	}
	if mode != "auto" && mode != "release" && mode != "git" {
		return Manifest{}, InstallReport{}, fmt.Errorf("unsupported install mode %q (expected auto, release, or git)", mode)
	}
	if source == "" {
		return Manifest{}, InstallReport{}, fmt.Errorf("plugin install source cannot be empty")
	}

	// Local directory copy
	expanded := config.ExpandHome(source)
	if st, err := os.Stat(expanded); err == nil && st.IsDir() {
		srcDir := expanded
		if strings.TrimSpace(opts.Subdir) != "" {
			p, err := resolveSafeSubpath(expanded, opts.Subdir)
			if err != nil {
				return Manifest{}, InstallReport{}, err
			}
			srcDir = p
		}
		mf, err := m.copyInstallDir(srcDir, opts.Force)
		return mf, InstallReport{Source: source, Method: "local"}, err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()

	// Registry bare ID resolution (e.g. "music" -> ihub-plugins/ihub-plugin-music@v1.0.0)
	ref := strings.TrimSpace(opts.Ref)
	subdir := strings.TrimSpace(opts.Subdir)
	if isBarePluginID(source) {
		entries, err := m.FetchCatalog(ctx)
		if err != nil {
			return Manifest{}, InstallReport{}, err
		}
		found := false
		for _, e := range entries {
			if e.ID == source {
				found = true
				source = e.Repo
				if ref == "" {
					ref = e.Ref
				}
				if subdir == "" {
					subdir = e.Subdir
				}
				break
			}
		}
		if !found {
			if !strings.Contains(source, "/") {
				return Manifest{}, InstallReport{}, fmt.Errorf("plugin %q was not found in registry; use owner/repo or a full URL", source)
			}
		}
	}

	// Direct archive URL (.tar.gz / .tgz / .zip)
	if strings.HasPrefix(source, "http://") || strings.HasPrefix(source, "https://") {
		low := strings.ToLower(source)
		if strings.HasSuffix(low, ".tar.gz") || strings.HasSuffix(low, ".tgz") || strings.HasSuffix(low, ".zip") {
			assetName := filepath.Base(strings.Split(source, "?")[0])
			mf, rep, err := m.installArchiveFromURL(ctx, source, assetName, subdir, opts.Force)
			rep.Source = source
			return mf, rep, err
		}
	}

	ownerRepo, parsedRef, isGH := parseGitHubOwnerRepo(source)
	if ref == "" {
		ref = parsedRef
	}
	if isGH {
		if mode != "git" {
			mf, rep, err := m.installFromGitHubRelease(ctx, ownerRepo, ref, subdir, opts.Force)
			if err == nil {
				rep.Source = source
				return mf, rep, nil
			}
			if mode == "release" || !errors.Is(err, errReleaseUnavailable) {
				return Manifest{}, rep, err
			}
			// auto mode: fall through to git clone on missing release/asset only
		}
		cloneURL := fmt.Sprintf("https://github.com/%s.git", ownerRepo)
		mf, rep, err := m.installFromGitClone(cloneURL, ref, subdir, opts.Force)
		rep.Source = source
		return mf, rep, err
	}

	gitURL, ok := parseGitSource(source)
	if !ok {
		return Manifest{}, InstallReport{}, fmt.Errorf("unrecognized source %q: expected plugin id, owner/repo[@tag], git URL, archive URL, or local directory", source)
	}
	mf, rep, err := m.installFromGitClone(gitURL, ref, subdir, opts.Force)
	rep.Source = source
	return mf, rep, err
}

func (m *Manager) installFromGitClone(gitURL, ref, subdir string, force bool) (Manifest, InstallReport, error) {
	tmpDir, err := os.MkdirTemp("", "ihub-plugin-clone-*")
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}
	defer os.RemoveAll(tmpDir)

	args := []string{"clone", "--depth", "1"}
	if ref != "" {
		args = append(args, "--branch", strings.TrimPrefix(ref, "refs/tags/"))
	}
	args = append(args, gitURL, tmpDir)
	cmd := exec.Command("git", args...)
	if out, err := cmd.CombinedOutput(); err != nil {
		return Manifest{}, InstallReport{}, fmt.Errorf("git clone %s failed: %s", gitURL, strings.TrimSpace(string(out)))
	}
	srcDir := tmpDir
	if subdir != "" {
		p, err := resolveSafeSubpath(tmpDir, subdir)
		if err != nil {
			return Manifest{}, InstallReport{}, err
		}
		srcDir = p
	}
	mf, err := m.copyInstallDir(srcDir, force)
	return mf, InstallReport{Method: "git-clone", Ref: ref, Source: gitURL}, err
}

type ghReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	URL                string `json:"url"`
}

type ghRelease struct {
	TagName string           `json:"tag_name"`
	Assets  []ghReleaseAsset `json:"assets"`
}

func (m *Manager) installFromGitHubRelease(ctx context.Context, ownerRepo, ref, subdir string, force bool) (Manifest, InstallReport, error) {
	apiBase := githubAPIBase()
	endpoint := apiBase + "/repos/" + ownerRepo + "/releases/latest"
	if ref != "" {
		endpoint = apiBase + "/repos/" + ownerRepo + "/releases/tags/" + url.PathEscape(ref)
	}
	req, err := newInstallerRequest(ctx, http.MethodGet, endpoint)
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}
	resp, err := installerHTTPClient().Do(req)
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return Manifest{}, InstallReport{}, fmt.Errorf("%w: no GitHub release found for %s@%s (or repository is private/missing)", errReleaseUnavailable, ownerRepo, ref)
	}
	if resp.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return Manifest{}, InstallReport{}, fmt.Errorf("GitHub releases API returned HTTP %d for %s: %s", resp.StatusCode, ownerRepo, strings.TrimSpace(string(snippet)))
	}
	var rel ghRelease
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&rel); err != nil {
		return Manifest{}, InstallReport{}, err
	}

	asset, err := pickPlatformAsset(rel.Assets)
	if err != nil {
		return Manifest{}, InstallReport{}, fmt.Errorf("%w: %s release %s", errReleaseUnavailable, ownerRepo, rel.TagName)
	}

	// Download selected asset
	data, err := downloadReleaseAsset(ctx, asset)
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}

	// Optional SHA256 checksum verification
	checksumVerified := false
	var checksumHex string
	if ckAsset, ok := findChecksumAsset(rel.Assets); ok {
		ckData, err := downloadReleaseAsset(ctx, ckAsset)
		if err != nil {
			return Manifest{}, InstallReport{}, fmt.Errorf("download checksum file: %w", err)
		}
		expected, found := lookupChecksum(string(ckData), asset.Name)
		if !found {
			return Manifest{}, InstallReport{}, fmt.Errorf("checksum file %s does not list asset %s", ckAsset.Name, asset.Name)
		}
		sum := sha256.Sum256(data)
		got := hex.EncodeToString(sum[:])
		if !strings.EqualFold(expected, got) {
			return Manifest{}, InstallReport{}, fmt.Errorf("SHA256 mismatch for %s: expected %s, got %s", asset.Name, expected, got)
		}
		checksumVerified = true
		checksumHex = strings.ToLower(got)
	}

	mf, tmpClean, err := m.installArchiveBytes(data, strings.ToLower(asset.Name), subdir, force)
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}
	tmpClean()
	return mf, InstallReport{
		Method:           "release",
		Ref:              rel.TagName,
		Asset:            asset.Name,
		SHA256:           checksumHex,
		ChecksumVerified: checksumVerified,
	}, nil
}

func downloadReleaseAsset(ctx context.Context, a ghReleaseAsset) ([]byte, error) {
	dlURL := a.BrowserDownloadURL
	if dlURL == "" {
		dlURL = a.URL
	}
	if dlURL == "" {
		return nil, fmt.Errorf("asset %s has no download URL", a.Name)
	}
	req, err := newInstallerRequest(ctx, http.MethodGet, dlURL)
	if err != nil {
		return nil, err
	}
	if a.BrowserDownloadURL == "" {
		req.Header.Set("Accept", "application/octet-stream")
	}
	resp, err := installerHTTPClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download asset %s returned HTTP %d", a.Name, resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 256<<20+1))
	if err != nil {
		return nil, err
	}
	if len(data) > 256<<20 {
		return nil, fmt.Errorf("asset %s exceeds 256 MiB size limit", a.Name)
	}
	return data, nil
}

func findChecksumAsset(assets []ghReleaseAsset) (ghReleaseAsset, bool) {
	for _, a := range assets {
		if strings.EqualFold(a.Name, "checksums.txt") || strings.EqualFold(a.Name, "sha256sums.txt") {
			return a, true
		}
	}
	return ghReleaseAsset{}, false
}

func lookupChecksum(content, assetName string) (string, bool) {
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		name := strings.TrimPrefix(fields[len(fields)-1], "*")
		if name == assetName || filepath.Base(name) == assetName {
			return strings.ToLower(fields[0]), true
		}
	}
	return "", false
}

func pickPlatformAsset(assets []ghReleaseAsset) (ghReleaseAsset, error) {
	goos := strings.ToLower(runtime.GOOS)
	goarch := strings.ToLower(runtime.GOARCH)
	wrongArch := func(n string) bool {
		if goarch == "arm64" {
			return strings.Contains(n, "amd64") || strings.Contains(n, "x86-64") || strings.Contains(n, "x86_64")
		}
		return strings.Contains(n, "arm64") || strings.Contains(n, "aarch64")
	}
	isArchive := func(n string) bool {
		return strings.HasSuffix(n, ".tar.gz") || strings.HasSuffix(n, ".tgz") || strings.HasSuffix(n, ".zip")
	}

	// Exact preferred names first
	for _, a := range assets {
		ln := strings.ToLower(strings.ReplaceAll(a.Name, "_", "-"))
		if !isArchive(ln) || wrongArch(ln) {
			continue
		}
		if strings.Contains(ln, goos+"-"+goarch) {
			return a, nil
		}
	}
	// Fallback matching os and arch tokens
	for _, a := range assets {
		ln := strings.ToLower(strings.ReplaceAll(a.Name, "_", "-"))
		if !isArchive(ln) || wrongArch(ln) {
			continue
		}
		if strings.Contains(ln, goos) && strings.Contains(ln, goarch) {
			return a, nil
		}
	}
	var avail []string
	for _, a := range assets {
		avail = append(avail, a.Name)
	}
	return ghReleaseAsset{}, fmt.Errorf("no prebuilt asset matching %s/%s (available: %s)", goos, goarch, strings.Join(avail, ", "))
}

func (m *Manager) installArchiveFromURL(ctx context.Context, rawURL, assetName, subdir string, force bool) (Manifest, InstallReport, error) {
	req, err := newInstallerRequest(ctx, http.MethodGet, rawURL)
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}
	resp, err := installerHTTPClient().Do(req)
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Manifest{}, InstallReport{}, fmt.Errorf("download bundle returned HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 256<<20+1))
	if err != nil {
		return Manifest{}, InstallReport{}, err
	}
	if len(data) > 256<<20 {
		return Manifest{}, InstallReport{}, fmt.Errorf("archive exceeds 256 MiB size limit")
	}
	mf, clean, err := m.installArchiveBytes(data, strings.ToLower(assetName), subdir, force)
	clean()
	return mf, InstallReport{Method: "release", Asset: assetName, Source: rawURL}, err
}

func (m *Manager) installArchiveBytes(data []byte, lowerName, subdir string, force bool) (Manifest, func(), error) {
	noop := func() {}
	tmpDir, err := os.MkdirTemp("", "ihub-bundle-*")
	if err != nil {
		return Manifest{}, noop, err
	}
	clean := func() { _ = os.RemoveAll(tmpDir) }

	if strings.HasSuffix(lowerName, ".zip") {
		err = extractZipSafe(data, tmpDir)
	} else {
		err = extractTarGzSafe(data, tmpDir)
	}
	if err != nil {
		clean()
		return Manifest{}, noop, err
	}

	root, err := locateBundleRoot(tmpDir, subdir)
	if err != nil {
		clean()
		return Manifest{}, noop, err
	}
	mf, err := LoadManifest(root)
	if err != nil {
		clean()
		return Manifest{}, noop, err
	}
	if err := ensureCommandExecutable(root, mf.Command); err != nil {
		clean()
		return Manifest{}, noop, err
	}
	installed, err := m.copyInstallDir(root, force)
	if err != nil {
		clean()
		return Manifest{}, noop, err
	}
	return installed, clean, nil
}

func locateBundleRoot(extractDir, subdir string) (string, error) {
	if strings.TrimSpace(subdir) != "" {
		return resolveSafeSubpath(extractDir, subdir)
	}
	hasManifest := func(dir string) bool {
		fi, err := os.Stat(filepath.Join(dir, "manifest.json"))
		return err == nil && !fi.IsDir()
	}
	if hasManifest(extractDir) {
		return extractDir, nil
	}
	entries, err := os.ReadDir(extractDir)
	if err != nil {
		return "", err
	}
	var candidates []string
	for _, e := range entries {
		if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
			p := filepath.Join(extractDir, e.Name())
			if hasManifest(p) {
				candidates = append(candidates, p)
			}
		}
	}
	if len(candidates) == 1 {
		return candidates[0], nil
	}
	return "", fmt.Errorf("archive does not contain manifest.json at its root or a single top-level folder")
}

func ensureCommandExecutable(root string, cmd []string) error {
	if len(cmd) == 0 {
		return fmt.Errorf("manifest does not declare a backend command")
	}
	bin := strings.TrimSpace(cmd[0])
	if strings.Contains(bin, "/") {
		cleaned := filepath.Clean(bin)
		if cleaned == "." || strings.HasPrefix(cleaned, "..") {
			return fmt.Errorf("unsafe command path %q", bin)
		}
		p, err := resolveSafeSubpath(root, cleaned)
		if err != nil {
			return err
		}
		fi, err := os.Stat(p)
		if err != nil || fi.IsDir() {
			return fmt.Errorf("bundle is missing executable %q (source-only repository is not a prebuilt bundle)", bin)
		}
		return os.Chmod(p, 0o755)
	}
	// Bare executable name: prefer bundle-local file, then system PATH
	local := filepath.Join(root, bin)
	if fi, err := os.Stat(local); err == nil && !fi.IsDir() {
		return os.Chmod(local, 0o755)
	}
	if _, err := exec.LookPath(bin); err == nil {
		return nil
	}
	return fmt.Errorf("executable %q not found in bundle or on system PATH", bin)
}

func safeArchiveRel(name string) (string, error) {
	n := strings.ReplaceAll(name, "\\", "/")
	n = strings.TrimPrefix(n, "./")
	if n == "" || n == "." || strings.HasPrefix(n, "/") || strings.Contains(n, ":") {
		if n == "." || n == "" {
			return ".", nil
		}
		return "", ErrInvalidPath
	}
	for _, seg := range strings.Split(n, "/") {
		if seg == ".." {
			return "", ErrInvalidPath
		}
	}
	return filepath.FromSlash(n), nil
}

const maxUnpackedBytes int64 = 512 << 20

func extractZipSafe(data []byte, dst string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	var total int64
	for _, f := range zr.File {
		rel, err := safeArchiveRel(f.Name)
		if err != nil {
			return err
		}
		if rel == "." || strings.HasPrefix(rel, "__MACOSX") || strings.Contains(rel, string(filepath.Separator)+"__MACOSX") {
			continue
		}
		target := filepath.Join(dst, rel)
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if f.Mode()&os.ModeSymlink != 0 {
			continue
		}
		total += int64(f.UncompressedSize64)
		if total > maxUnpackedBytes {
			return fmt.Errorf("archive unpacked size exceeds limit")
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, f.Mode().Perm()|0o600)
		if err != nil {
			rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, maxUnpackedBytes+1))
		rc.Close()
		if err := out.Close(); err != nil {
			return err
		}
		if copyErr != nil {
			return copyErr
		}
	}
	return nil
}

func extractTarGzSafe(data []byte, dst string) error {
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var total int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		rel, err := safeArchiveRel(hdr.Name)
		if err != nil {
			return err
		}
		if rel == "." || strings.HasPrefix(rel, "__MACOSX") || strings.Contains(rel, string(filepath.Separator)+"__MACOSX") {
			continue
		}
		target := filepath.Join(dst, rel)
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			total += hdr.Size
			if total > maxUnpackedBytes {
				return fmt.Errorf("archive unpacked size exceeds limit")
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			perm := hdr.FileInfo().Mode().Perm() | 0o600
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, io.LimitReader(tr, hdr.Size))
			if cerr := out.Close(); copyErr == nil {
				copyErr = cerr
			}
			if copyErr != nil {
				return copyErr
			}
			if perm&0o111 != 0 {
				_ = os.Chmod(target, 0o755)
			}
		default:
			// Skip symlinks, hardlinks and special files
			continue
		}
	}
	return nil
}
