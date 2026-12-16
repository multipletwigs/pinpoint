package importcfg

import (
	"encoding/json"
	"os"
	"sort"
	"strings"
)

// Manifest maps import paths (pinpoint/rt and its transitive stdlib deps) to compiled .a paths.
type Manifest struct {
	Packages map[string]string `json:"packages"`
}

func LoadManifest(path string) (*Manifest, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	return &m, nil
}

func SaveManifest(path string, m *Manifest) error {
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o644)
}

// PatchFile copies an existing importcfg (for compile or link) to dstPath and
// appends any missing `packagefile <pkg>=<archive>` entries from m.
func PatchFile(srcPath, dstPath string, m *Manifest) error {
	raw, err := os.ReadFile(srcPath)
	if err != nil {
		return err
	}
	existing := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "packagefile ") {
			rest := strings.TrimPrefix(line, "packagefile ")
			if eq := strings.IndexByte(rest, '='); eq > 0 {
				existing[rest[:eq]] = true
			}
		}
	}

	var b strings.Builder
	b.Write(raw)
	if len(raw) > 0 && raw[len(raw)-1] != '\n' {
		b.WriteByte('\n')
	}

	keys := make([]string, 0, len(m.Packages))
	for k := range m.Packages {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, pkg := range keys {
		if existing[pkg] {
			continue
		}
		archive := m.Packages[pkg]
		if archive == "" {
			continue
		}
		b.WriteString("packagefile ")
		b.WriteString(pkg)
		b.WriteByte('=')
		b.WriteString(archive)
		b.WriteByte('\n')
	}
	return os.WriteFile(dstPath, []byte(b.String()), 0o644)
}
