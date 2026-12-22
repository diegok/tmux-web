package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// What an install does to a settings.json that was the user's before it ran.

const userSettings = `{"env":{"API_KEY":"secret"}}` + "\n"

// settingsAt is a project's settings.json path, with its directory made.
func settingsAt(t *testing.T, root string) string {
	t.Helper()
	path := filepath.Join(root, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func symlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func assertStillALink(t *testing.T, path string) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode()&os.ModeSymlink == 0 {
		t.Errorf("%s was a symlink and the install replaced it with a file", path)
	}
}

// A settings.json kept in a dotfiles repository is a link, and renaming over it
// would leave the real file stale.
func TestASymlinkedSettingsFileIsWrittenThroughTheLink(t *testing.T) {
	for name, link := range map[string]func(t *testing.T, settings, real string){
		"absolute": func(t *testing.T, settings, real string) { symlink(t, real, settings) },
		"relative": func(t *testing.T, settings, real string) {
			rel, err := filepath.Rel(filepath.Dir(settings), real)
			if err != nil {
				t.Fatal(err)
			}
			symlink(t, rel, settings)
		},
		"a chain": func(t *testing.T, settings, real string) {
			hop := filepath.Join(filepath.Dir(real), "hop.json")
			symlink(t, filepath.Base(real), hop)
			symlink(t, hop, settings)
		},
	} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, "project")
			settings := settingsAt(t, root)
			real := filepath.Join(base, "dotfiles", "claude.json")
			installWrite(t, real, userSettings)
			link(t, settings, real)

			r := installCLI(t, "", "--agent", "claude", "--yes", root)
			r.wantCode(t, 0)

			assertStillALink(t, settings)
			after := parseSettings(t, real)
			if after["env"] == nil || len(hooksOf(t, after)) == 0 {
				t.Errorf("the link's target was not merged into: %v", after)
			}
			if !strings.Contains(r.stderr, real) {
				t.Errorf("the file really written, %s, was not named:\n%s", real, r)
			}

			installCLI(t, "", "--agent", "claude", "--yes", "--remove", root).wantCode(t, 0)
			assertStillALink(t, settings)
			if got := hooksOf(t, parseSettings(t, real)); len(got) != 0 {
				t.Errorf("--remove left hooks in the link's target: %v", got)
			}
		})
	}
}

// ".." in a relative link counts from the directory the link is really in, and
// that is not the directory it was reached through when .claude is a link too.
func TestARelativeSettingsLinkInsideALinkedDirectory(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "project")
	real := filepath.Join(base, "dotfiles", "shared.json")
	installWrite(t, real, userSettings)
	if err := os.MkdirAll(filepath.Join(base, "dotfiles", "claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	symlink(t, filepath.Join("..", "shared.json"), filepath.Join(base, "dotfiles", "claude", "settings.json"))
	symlink(t, filepath.Join(base, "dotfiles", "claude"), filepath.Join(root, ".claude"))

	installCLI(t, "", "--agent", "claude", "--yes", root).wantCode(t, 0)

	assertStillALink(t, filepath.Join(root, ".claude", "settings.json"))
	if len(hooksOf(t, parseSettings(t, real))) == 0 {
		t.Errorf("the link's target was not merged into:\n%s", installRead(t, real))
	}
}

func TestADanglingSettingsLink(t *testing.T) {
	t.Run("creates the target when its directory is there", func(t *testing.T) {
		base := t.TempDir()
		root := filepath.Join(base, "project")
		settings := settingsAt(t, root)
		target := filepath.Join(base, "claude.json")
		symlink(t, target, settings)

		installCLI(t, "", "--agent", "claude", "--yes", root).wantCode(t, 0)

		assertStillALink(t, settings)
		if len(hooksOf(t, parseSettings(t, target))) == 0 {
			t.Errorf("no hooks in the link's target")
		}
	})

	// A dotfiles directory that is not mounted, say: making one up in its place
	// would hide the file from whoever mounts the real one.
	t.Run("refuses when its directory is not", func(t *testing.T) {
		base := t.TempDir()
		root := filepath.Join(base, "project")
		settings := settingsAt(t, root)
		symlink(t, filepath.Join(base, "unmounted", "claude.json"), settings)

		r := installCLI(t, "", "--agent", "claude", "--yes", root)

		r.wantCode(t, 1)
		if !strings.Contains(r.stderr, settings) {
			t.Errorf("the refusal does not name the link:\n%s", r)
		}
		assertStillALink(t, settings)
		if _, err := os.Stat(filepath.Join(root, ".claude", claudeScriptName)); err == nil {
			t.Errorf("the wrapper was written even though the install was refused")
		}
	})
}

// settings.json can hold keys under "env", so a 0600 one must not come back
// readable by everybody.
func TestTheSettingsFileKeepsItsMode(t *testing.T) {
	for _, mode := range []os.FileMode{0o600, 0o640} {
		root := t.TempDir()
		settings := settingsAt(t, root)
		installWrite(t, settings, userSettings)
		if err := os.Chmod(settings, mode); err != nil {
			t.Fatal(err)
		}
		for _, extra := range []string{"--global=false", "--remove"} {
			installCLI(t, "", "--agent", "claude", "--yes", extra, root).wantCode(t, 0)
			info, err := os.Stat(settings)
			if err != nil {
				t.Fatal(err)
			}
			if got := info.Mode().Perm(); got != mode {
				t.Errorf("after %s the mode is %04o, want %04o", extra, got, mode)
			}
		}
	}
}

// The user may put a hook of his own in the entry we wrote, or move ours into
// one of his. Only the one naming our script is ours.
func TestAHookSharingOurEntrySurvives(t *testing.T) {
	root := t.TempDir()
	settings := settingsAt(t, root)
	installWrite(t, settings, `{"hooks":{
  "PreToolUse":[{"matcher":"Bash","note":"mine","hooks":[
    {"type":"command","command":"first.sh"},
    {"type":"command","command":"'/old/place/`+claudeScriptName+`' PreToolUse"},
    {"type":"command","command":"last.sh","timeout":7}]}],
  "SubagentStop":[{"hooks":[
    {"type":"command","command":"'/old/place/`+claudeScriptName+`' SubagentStop"},
    {"type":"command","command":"other.sh"}]}]
}}`)

	installCLI(t, "", "--agent", "claude", "--yes", root).wantCode(t, 0)

	hooks := hooksOf(t, parseSettings(t, settings))
	if len(hooks["PreToolUse"]) != 1 {
		t.Fatalf("PreToolUse has %d entries, want the shared one alone: %v", len(hooks["PreToolUse"]), hooks["PreToolUse"])
	}
	script := filepath.Join(root, ".claude", claudeScriptName)
	if got, want := commandsOf(hooks["PreToolUse"][0]), "first.sh '"+script+"' PreToolUse last.sh"; got != want {
		t.Errorf("the shared entry runs\n  %s\nwant\n  %s", got, want)
	}
	if got := commandsOf(hooks["SubagentStop"][0]); got != "other.sh" {
		t.Errorf("an event we no longer register runs %q, want only the user's other.sh", got)
	}

	// The shared shape has to be as stable as our own.
	before, mtime := freezeFile(t, settings)
	r := installCLI(t, "", "--agent", "claude", "--yes", root)
	r.wantCode(t, 0)
	assertUntouched(t, settings, before, mtime)
	if !strings.Contains(r.stderr, "no change") {
		t.Errorf("a second install did not say `no change`:\n%s", r)
	}

	installCLI(t, "", "--agent", "claude", "--yes", "--remove", root).wantCode(t, 0)

	hooks = hooksOf(t, parseSettings(t, settings))
	if len(hooks) != 2 || len(hooks["PreToolUse"]) != 1 {
		t.Fatalf("--remove left %v, want the user's two entries", hooks)
	}
	entry := hooks["PreToolUse"][0].(map[string]any)
	if got := commandsOf(entry); got != "first.sh last.sh" {
		t.Errorf("--remove left %q, want the user's two hooks", got)
	}
	if entry["matcher"] != "Bash" || entry["note"] != "mine" {
		t.Errorf("the entry's own keys did not survive: %v", entry)
	}
	if !strings.Contains(installRead(t, settings), `"timeout": 7`) {
		t.Errorf("the user's hook lost its timeout:\n%s", installRead(t, settings))
	}
}

// promptEdit answers yes, after somebody has edited the file in the meantime.
type promptEdit struct {
	edit func()
	io.Reader
}

func (p *promptEdit) Read(b []byte) (int, error) {
	if p.edit != nil {
		p.edit()
		p.edit = nil
	}
	return p.Reader.Read(b)
}

func TestSettingsEditedDuringThePromptAreNotLost(t *testing.T) {
	install := func(t *testing.T, root, edited string) result {
		settings := settingsAt(t, root)
		installWrite(t, settings, `{"model":"old"}`)
		stdin := &promptEdit{
			edit:   func() { installWrite(t, settings, edited) },
			Reader: strings.NewReader("y\n"),
		}
		var out, errb strings.Builder
		code := runInstall([]string{"--agent", "claude", root}, stdin, &out, &errb)
		return result{code: code, stdout: out.String(), stderr: errb.String()}
	}

	t.Run("a valid edit is merged into", func(t *testing.T) {
		root := t.TempDir()
		install(t, root, `{"model":"new"}`).wantCode(t, 0)
		after := parseSettings(t, settingsAt(t, root))
		if after["model"] != "new" || len(hooksOf(t, after)) == 0 {
			t.Errorf("want the edit and our hooks, got %v", after)
		}
	})

	t.Run("a broken one refuses before anything is written", func(t *testing.T) {
		root := t.TempDir()
		install(t, root, `{"model":`).wantCode(t, 1)
		if got := installRead(t, settingsAt(t, root)); got != `{"model":` {
			t.Errorf("the user's file was rewritten: %q", got)
		}
		if _, err := os.Stat(filepath.Join(root, ".claude", claudeScriptName)); err == nil {
			t.Errorf("the wrapper was written even though the install was refused")
		}
	})
}

func TestNullSettingsAreEmptyOnes(t *testing.T) {
	for _, body := range []string{`null`, `{"hooks":null}`, `{"hooks":{"Stop":null}}`} {
		t.Run(body, func(t *testing.T) {
			merged, changed, err := mergeClaudeHooks([]byte(body), "/x/"+claudeScriptName, false)
			if err != nil || !changed || !strings.Contains(string(merged), claudeScriptName) {
				t.Errorf("merge = %s, changed %v, err %v", merged, changed, err)
			}
			if _, changed, err := mergeClaudeHooks([]byte(body), "/x/"+claudeScriptName, true); err != nil || changed {
				t.Errorf("remove: changed %v, err %v; there is nothing of ours in it", changed, err)
			}
		})
	}
}

// The user's commands keep their spelling: `a && b` must not come back as
// `a \u0026\u0026 b`.
func TestTheMergeDoesNotEscapeTheUsersCommands(t *testing.T) {
	const command = `a && b < in > out`
	root := t.TempDir()
	settings := settingsAt(t, root)
	// One beside ours in its own entry, one sharing ours, one in an event we
	// never touch: the three are encoded by different calls.
	installWrite(t, settings, `{"hooks":{
  "Stop":[{"hooks":[{"type":"command","command":"`+command+`"}]}],
  "PreToolUse":[{"hooks":[{"type":"command","command":"`+command+`"},{"type":"command","command":"/old/`+claudeScriptName+`"}]}],
  "SessionStart":[{"hooks":[{"type":"command","command":"`+command+`"}]}]}}`)

	for _, extra := range []string{"--global=false", "--remove"} {
		installCLI(t, "", "--agent", "claude", "--yes", extra, root).wantCode(t, 0)
		if got := strings.Count(installRead(t, settings), command); got != 3 {
			t.Errorf("after %s, %d of the user's 3 commands kept their spelling:\n%s", extra, got, installRead(t, settings))
		}
	}
}
