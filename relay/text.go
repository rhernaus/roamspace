package main

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"unicode/utf8"
)

// The colors of the terminal itself. Each also has a word or a sign, so nothing depends on them alone.
const (
	normal  = ""
	bold    = "1"
	dim     = "2"
	red     = "1;31"
	green   = "32"
	yellow  = "33"
	magenta = "35"
	found   = "7"
)

type cell struct {
	sign  rune
	style string
}
type line []cell

// row is a line on the screen, and which line of the command or the output it shows. That is -1 for relay's own words.
type row struct {
	line
	of     int
	output bool
}

func words(style, text string) line {
	made := make(line, 0, len(text))
	for _, sign := range text {
		made = append(made, cell{sign, style})
	}
	return made
}
func join(parts ...line) line {
	var all line
	for _, part := range parts {
		all = append(all, part...)
	}
	return all
}
func (l line) String() string {
	var text strings.Builder
	for _, one := range l {
		text.WriteRune(one.sign)
	}
	return text.String()
}

// fold breaks a line that is too wide, after a space if there is one that leaves no large hole.
func fold(l line, width int) []line {
	var all []line
	for len(l) > width {
		at := width
		for i := width; i > width/2; i-- {
			if l[i-1].sign == ' ' {
				at = i
				break
			}
		}
		all, l = append(all, l[:at]), l[at:]
	}
	return append(all, l)
}

// clip shows that something is missing.
func clip(l line, width int) line {
	if len(l) <= width {
		return l
	}
	return join(l[:max(0, width-3)], words(dim, "..."))
}

const label = 9

// field is a label, and text that starts further to the right on every line. So no text can look like a label, and all of
// it has the same color.
func field(name, style, text string, width int) []line {
	var all []line
	for i, part := range fold(words(style, text), max(20, width-label)) {
		if i > 0 {
			name = ""
		}
		all = append(all, join(words(dim, fmt.Sprintf("%-*s", label, name)), part))
	}
	return all
}

// numbered gives each line a number, and the rest of one that is too wide has none. So text of others never starts a row.
func numbered(lines []line, width int, edge string, mark func(int) line) []row {
	var all []row
	digits := max(3, len(fmt.Sprint(len(lines))))
	room := max(20, width-digits-2-len(edge))
	for n, l := range lines {
		number := fmt.Sprintf("%*d", digits, n+1)
		for _, part := range fold(l, room) {
			all = append(all, row{join(mark(n), words(dim, number+edge), part), n, false})
			number = strings.Repeat(" ", digits)
		}
	}
	return all
}

var letters = regexp.MustCompile(`(?i)utf-?8`).MatchString(firstOf(os.Getenv("LC_ALL"), os.Getenv("LC_CTYPE"), os.Getenv("LANG")))

func firstOf(all ...string) string {
	for _, one := range all {
		if one != "" {
			return one
		}
	}
	return ""
}

// isSimple is for what takes one place on the screen, and hides or moves nothing: accents, and the lines that programs draw.
func isSimple(r rune) bool {
	return letters && (r >= 0xa1 && r <= 0x24f && r != 0xad || r >= 0x2010 && r <= 0x2027 || r == 0x20ac ||
		r >= 0x2190 && r <= 0x21ff || r >= 0x2500 && r <= 0x25fc)
}

// visible shows all that a command printed. What is no simple letter becomes a code in another color.
func visible(in []byte) line {
	out := make(line, 0, len(in))
	for len(in) > 0 {
		sign, size := utf8.DecodeRune(in)
		switch {
		case sign == '\t':
			out = append(out, words(normal, strings.Repeat(" ", 8-len(out)%8))...)
		case sign == utf8.RuneError && size == 1:
			out = append(out, words(magenta, fmt.Sprintf("<%02x>", in[0]))...)
		case sign < ' ' || sign == 0x7f:
			out = append(out, words(magenta, "^"+string(sign^0x40))...)
		case sign < 0x7f || isSimple(sign):
			out = append(out, cell{sign, normal})
		default:
			out = append(out, words(magenta, fmt.Sprintf("<%04x>", sign))...)
		}
		in = in[size:]
	}
	return out
}

// Only a help for who looks: this misses some, and finds some that are none.
var secrets = regexp.MustCompile(`(?i)(pass(word|wd|phrase)?|wachtwoord|secret|token|credentials?|(api|access|private|secret)[_-]?key)["']?\s*[:=]\s*["']?[^\s"',;]{4,}|` +
	`authorization["']?\s*[:=]\s*\S+|bearer\s+[a-z0-9._~+/-]{12,}|://[^\s/:@]+:[^\s/@]+@|` +
	`\b(AKIA[0-9A-Z]{16}|gh[opsur]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,}|hvs\.[\w-]{16,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,})|` +
	`https://[^\s"']*(hooks?|webhook\w*)[./][^\s"']*/[\w@-]{8,}`)

var edges = regexp.MustCompile(`(?i)-----(BEGIN|END) [A-Z ]*PRIVATE KEY`)

// marks are the lines that look like a secret. Of a private key, those are all lines, also if its start or its end is not there.
// Gap is the line where output was left out, or -1.
func marks(lines [][]byte, gap int) map[int]bool {
	marked := map[int]bool{}
	from, isKey := 0, false
	for n, l := range lines {
		if n == gap {
			from = n + 1
		}
		if isKey || secrets.Match(l) {
			marked[n] = true
		}
		for _, edge := range edges.FindAllSubmatch(l, -1) { // Both can be on one line, such as in JSON.
			isEnd := len(edge[1]) == len("END")
			for i := from; isEnd && !isKey && i < n; i++ {
				marked[i] = true
			}
			marked[n], isKey = true, !isEnd
		}
	}
	return marked
}
