package capsule

import (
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
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// CatalogEntry describes one HTML capsule in the ihub-plugins registry.json index.
type CatalogEntry struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	NameZH        string `json:"name_zh,omitempty"`
	Author        string `json:"author,omitempty"`
	Description   string `json:"description,omitempty"`
	DescriptionZH string `json:"description_zh,omitempty"`
	Repo          string `json:"repo"`
	Asset         string `json:"asset,omitempty"`
	Ref           string `json:"ref,omitempty"`
	Storage       string `json:"storage,omitempty"`
}

// ReleaseInfo describes a resolved downloadable capsule artifact (GitHub Release or raw branch fallback).
type ReleaseInfo struct {
	Method      string `json:"method"` // "release" | "raw"
	Repo        string `json:"repo"`
	Version     string `json:"version"`
	Asset       string `json:"asset"`
	DownloadURL string `json:"download_url"`
	ChecksumURL string `json:"checksum_url,omitempty"`
}

// InstallResult summarizes a marketplace install or GitHub Release upgrade.
type InstallResult struct {
	Relpath          string `json:"relpath"`
	Repo             string `json:"repo"`
	Asset            string `json:"asset"`
	Version          string `json:"version"`
	Method           string `json:"method"`
	Bytes            int    `json:"bytes"`
	ETag             string `json:"etag"`
	SHA256           string `json:"sha256"`
	ChecksumVerified bool   `json:"checksum_verified"`
	Upgraded         bool   `json:"upgraded"`
}

// UpdateStatus reports whether a repo-bound capsule has a newer release available.
type UpdateStatus struct {
	Relpath        string `json:"relpath"`
	Repo           string `json:"repo"`
	CurrentVersion string `json:"current_version"`
	LatestVersion  string `json:"latest_version"`
	Method         string `json:"method"`
	HasUpdate      bool   `json:"has_update"`
	Error          string `json:"error,omitempty"`
}

var (
	catalogMu      sync.Mutex
	catalogURL     string
	catalogAt      time.Time
	catalogEntries []CatalogEntry
)

func registryURL() string {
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

func githubRawBase() string {
	if u := strings.TrimSpace(os.Getenv("IHUB_GITHUB_RAW_URL")); u != "" {
		return strings.TrimRight(u, "/")
	}
	return "https://raw.githubusercontent.com"
}

func newMarketRequest(ctx context.Context, method, rawURL string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ihub-capsule-installer/1.0")
	u, _ := url.Parse(rawURL)
	host := ""
	if u != nil {
		host = strings.ToLower(u.Hostname())
	}
	if host == "api.github.com" || strings.HasSuffix(host, ".github.com") || host == "github.com" || strings.HasSuffix(host, "githubusercontent.com") {
		if host == "api.github.com" {
			req.Header.Set("Accept", "application/vnd.github+json")
		}
		if tok := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		} else if tok := strings.TrimSpace(os.Getenv("GH_TOKEN")); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	return req, nil
}

// FetchCatalog loads the "capsules" list from registry.json (cached 5 minutes per URL).
func FetchCatalog(ctx context.Context) ([]CatalogEntry, error) {
	u := registryURL()
	catalogMu.Lock()
	if catalogURL == u && time.Since(catalogAt) < 5*time.Minute && catalogEntries != nil {
		out := append([]CatalogEntry(nil), catalogEntries...)
		catalogMu.Unlock()
		return out, nil
	}
	catalogMu.Unlock()

	req, err := newMarketRequest(ctx, http.MethodGet, u)
	if err != nil {
		return nil, err
	}
	client := &http.Client{Timeout: 20 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fetch capsule catalog: HTTP %d", resp.StatusCode)
	}
	var payload struct {
		Capsules []CatalogEntry `json:"capsules"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4*1024*1024)).Decode(&payload); err != nil {
		return nil, err
	}
	if payload.Capsules == nil {
		payload.Capsules = []CatalogEntry{}
	}

	catalogMu.Lock()
	catalogURL = u
	catalogAt = time.Now()
	catalogEntries = payload.Capsules
	out := append([]CatalogEntry(nil), catalogEntries...)
	catalogMu.Unlock()
	return out, nil
}

// NormalizeRepo validates and normalizes an "owner/repo" (or GitHub URL) slug.
func NormalizeRepo(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "https://github.com/")
	s = strings.TrimPrefix(s, "http://github.com/")
	s = strings.TrimSuffix(s, ".git")
	s = strings.Trim(s, "/")
	parts := strings.Split(s, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", fmt.Errorf("invalid GitHub repo %q (expected owner/repo)", raw)
	}
	for _, p := range parts {
		if strings.ContainsAny(p, " \t\r\n?#") || p == "." || p == ".." {
			return "", fmt.Errorf("invalid GitHub repo %q", raw)
		}
	}
	return parts[0] + "/" + parts[1], nil
}

// DeriveCapsuleID derives a clean directory slug from a catalog ID or repo name.
func DeriveCapsuleID(id, repo string) string {
	s := strings.TrimSpace(id)
	if s == "" {
		parts := strings.Split(strings.Trim(repo, "/"), "/")
		s = parts[len(parts)-1]
		s = strings.TrimPrefix(s, "ihub-capsule-")
		s = strings.TrimPrefix(s, "capsule-")
	}
	s = strings.ToLower(s)
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	res := strings.Trim(b.String(), "-_")
	if res == "" {
		return "capsule"
	}
	return res
}

// ResolveLatest queries GitHub Latest Release for a capsule HTML asset, falling back
// to raw.githubusercontent.com/<repo>/<ref>/<asset> when no release asset exists.
func ResolveLatest(ctx context.Context, repo, preferredAsset, ref string) (ReleaseInfo, error) {
	normRepo, err := NormalizeRepo(repo)
	if err != nil {
		return ReleaseInfo{}, err
	}
	client := &http.Client{Timeout: 20 * time.Second}

	// 1. Try GitHub Latest Release first
	relURL := fmt.Sprintf("%s/repos/%s/releases/latest", githubAPIBase(), normRepo)
	if req, err := newMarketRequest(ctx, http.MethodGet, relURL); err == nil {
		if resp, err := client.Do(req); err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				var rel struct {
					TagName string `json:"tag_name"`
					Assets  []struct {
						Name               string `json:"name"`
						BrowserDownloadURL string `json:"browser_download_url"`
					} `json:"assets"`
				}
				if json.NewDecoder(io.LimitReader(resp.Body, 2*1024*1024)).Decode(&rel) == nil {
					var chosenName, chosenURL, checksumURL string
					for _, a := range rel.Assets {
						ln := strings.ToLower(a.Name)
						if ln == "sha256sums.txt" || ln == "checksums.txt" || strings.HasSuffix(ln, ".sha256") {
							checksumURL = a.BrowserDownloadURL
							continue
						}
						if !isEntryExt(a.Name) {
							continue
						}
						if preferredAsset != "" && strings.EqualFold(a.Name, preferredAsset) {
							chosenName = a.Name
							chosenURL = a.BrowserDownloadURL
						} else if chosenURL == "" {
							chosenName = a.Name
							chosenURL = a.BrowserDownloadURL
						}
					}
					if chosenURL != "" {
						ver := strings.TrimSpace(rel.TagName)
						if ver == "" {
							ver = "release"
						}
						return ReleaseInfo{
							Method:      "release",
							Repo:        normRepo,
							Version:     ver,
							Asset:       chosenName,
							DownloadURL: chosenURL,
							ChecksumURL: checksumURL,
						}, nil
					}
				}
			}
		}
	}

	// 2. Fallback to raw branch file (main or explicit ref)
	branch := strings.TrimSpace(ref)
	if branch == "" {
		branch = "main"
	}
	repoShort := strings.Split(normRepo, "/")[1]
	derived := DeriveCapsuleID("", normRepo)
	candidates := []string{}
	addCand := func(name string) {
		name = strings.TrimLeft(strings.TrimSpace(name), "/")
		if name == "" {
			return
		}
		for _, c := range candidates {
			if c == name {
				return
			}
		}
		candidates = append(candidates, name)
	}
	addCand(preferredAsset)
	addCand("index.html")
	addCand(derived + ".html")
	addCand(repoShort + ".html")

	for _, cand := range candidates {
		rawURL := fmt.Sprintf("%s/%s/%s/%s", githubRawBase(), normRepo, branch, cand)
		req, err := newMarketRequest(ctx, http.MethodHead, rawURL)
		if err != nil {
			continue
		}
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			return ReleaseInfo{
				Method:      "raw",
				Repo:        normRepo,
				Version:     branch,
				Asset:       cand,
				DownloadURL: rawURL,
			}, nil
		}
	}
	return ReleaseInfo{}, fmt.Errorf("no capsule HTML found in release or %s branch of %s", branch, normRepo)
}

// DownloadAndVerify downloads a capsule HTML file and verifies SHA256SUMS when provided.
func DownloadAndVerify(ctx context.Context, info ReleaseInfo) ([]byte, string, bool, error) {
	client := &http.Client{Timeout: 60 * time.Second}
	req, err := newMarketRequest(ctx, http.MethodGet, info.DownloadURL)
	if err != nil {
		return nil, "", false, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, "", false, fmt.Errorf("download capsule %s: HTTP %d", info.Asset, resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxCapsuleBytes+1))
	if err != nil {
		return nil, "", false, err
	}
	if len(data) == 0 {
		return nil, "", false, errors.New("downloaded capsule is empty")
	}
	if len(data) > MaxCapsuleBytes {
		return nil, "", false, errors.New("downloaded capsule exceeds 32 MiB limit")
	}
	sum := sha256.Sum256(data)
	gotHex := hex.EncodeToString(sum[:])

	verified := false
	if info.ChecksumURL != "" {
		creq, err := newMarketRequest(ctx, http.MethodGet, info.ChecksumURL)
		if err == nil {
			if cresp, err := client.Do(creq); err == nil {
				defer cresp.Body.Close()
				if cresp.StatusCode == http.StatusOK {
					cb, _ := io.ReadAll(io.LimitReader(cresp.Body, 256*1024))
					if expected, found := lookupSHA256(string(cb), info.Asset); found {
						if !strings.EqualFold(expected, gotHex) {
							return nil, gotHex, false, fmt.Errorf("checksum mismatch for %s: expected %s, got %s", info.Asset, expected, gotHex)
						}
						verified = true
					}
				}
			}
		}
	}
	return data, gotHex, verified, nil
}

func lookupSHA256(sumsText, assetName string) (string, bool) {
	base := filepath.Base(assetName)
	for _, line := range strings.Split(sumsText, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) < 2 {
			continue
		}
		hash := fields[0]
		if len(hash) != 64 {
			continue
		}
		name := strings.TrimPrefix(fields[1], "*")
		if name == assetName || filepath.Base(name) == base {
			return hash, true
		}
	}
	return "", false
}

// InstallFromMarket installs (or safely upgrades) a capsule from the catalog ID or owner/repo.
// New installs default to directory layout `<id>/index.html` (with sibling `data/` dir);
// existing `<id>.html` or `<id>/index.html` capsules are upgraded in place while respecting
// the `self-contained` safety lock.
func InstallFromMarket(ctx context.Context, store *Store, metaStore *MetaStore, idOrRepo, preferredAsset, ref string) (InstallResult, error) {
	var cat *CatalogEntry
	target := strings.TrimSpace(idOrRepo)
	repo := target
	asset := strings.TrimSpace(preferredAsset)
	branch := strings.TrimSpace(ref)

	if !strings.Contains(target, "/") {
		catalog, err := FetchCatalog(ctx)
		if err != nil {
			return InstallResult{}, err
		}
		for i := range catalog {
			if strings.EqualFold(catalog[i].ID, target) {
				cat = &catalog[i]
				break
			}
		}
		if cat == nil {
			return InstallResult{}, fmt.Errorf("capsule %q not found in catalog", target)
		}
		repo = cat.Repo
		if asset == "" {
			asset = cat.Asset
		}
		if branch == "" {
			branch = cat.Ref
		}
	}

	normRepo, err := NormalizeRepo(repo)
	if err != nil {
		return InstallResult{}, err
	}
	capsuleID := DeriveCapsuleID(func() string {
		if cat != nil {
			return cat.ID
		}
		return ""
	}(), normRepo)

	info, err := ResolveLatest(ctx, normRepo, asset, branch)
	if err != nil {
		return InstallResult{}, err
	}
	data, sumHex, verified, err := DownloadAndVerify(ctx, info)
	if err != nil {
		return InstallResult{}, err
	}

	// Find if already installed (by matching repo in metaStore, or <id>/index.html, or <id>.html)
	rel := ""
	upgraded := false
	existingList := store.List()
	allMeta := metaStore.All()
	for _, e := range existingList {
		if m, ok := allMeta[e.Path]; ok && strings.EqualFold(m.Repo, normRepo) {
			rel = e.Path
			upgraded = true
			break
		}
	}
	if rel == "" {
		for _, e := range existingList {
			if e.Path == capsuleID+"/index.html" || e.Path == capsuleID+".html" {
				rel = e.Path
				upgraded = true
				break
			}
		}
	}
	if rel == "" {
		rel = capsuleID + "/index.html"
	}

	var etag string
	if upgraded {
		etag, err = store.Upgrade(rel, data)
		if err != nil {
			return InstallResult{}, err
		}
	} else {
		if err := os.MkdirAll(filepath.Join(store.Root(), capsuleID, "data"), 0o755); err != nil {
			return InstallResult{}, err
		}
		etag, err = store.Save(rel, data, "")
		if err != nil {
			return InstallResult{}, err
		}
	}

	curMeta := metaStore.GetEntry(rel)
	curMeta.Repo = normRepo
	curMeta.Asset = info.Asset
	curMeta.Version = info.Version
	curMeta.SHA256 = sumHex
	if cat != nil {
		if curMeta.Title == "" && cat.Name != "" {
			curMeta.Title = cat.Name
		}
		if curMeta.Description == "" && cat.Description != "" {
			curMeta.Description = cat.Description
		}
	}
	_ = metaStore.Set(rel, curMeta)

	return InstallResult{
		Relpath:          rel,
		Repo:             normRepo,
		Asset:            info.Asset,
		Version:          info.Version,
		Method:           info.Method,
		Bytes:            len(data),
		ETag:             etag,
		SHA256:           sumHex,
		ChecksumVerified: verified,
		Upgraded:         upgraded,
	}, nil
}

// CheckUpdate compares an installed capsule's recorded Version against GitHub Latest Release.
func CheckUpdate(ctx context.Context, rel string, meta Meta) UpdateStatus {
	st := UpdateStatus{
		Relpath:        rel,
		Repo:           meta.Repo,
		CurrentVersion: meta.Version,
	}
	if strings.TrimSpace(meta.Repo) == "" {
		return st
	}
	info, err := ResolveLatest(ctx, meta.Repo, meta.Asset, "")
	if err != nil {
		st.Error = err.Error()
		return st
	}
	st.LatestVersion = info.Version
	st.Method = info.Method
	if info.Method == "release" {
		st.HasUpdate = info.Version != "" && info.Version != meta.Version
	} else {
		// In raw-branch fallback mode, allow refresh if current version is empty or not from release.
		st.HasUpdate = meta.Version == ""
	}
	return st
}
