package main

import (
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/term"
)

// The screen writes only what changed, also within a row, because this can go over a slow connection.
type screen struct {
	before     *term.State
	rows, cols int
	shown      []line
	cursor     [2]int
}

func (s *screen) open() error {
	before, err := term.MakeRaw(0)
	if err != nil {
		return err
	}
	s.before = before
	fmt.Print("\x1b[?1049h\x1b[?7l") // A page of its own, on which a line that is too long does not go on below.
	s.measure()
	return nil
}
func (s *screen) close() {
	if s.before != nil {
		fmt.Print("\x1b]0;relay\a\x1b[0m\x1b[?25h\x1b[?7h\x1b[?1049l")
		term.Restore(0, s.before)
		s.before = nil
	}
}

// measure also draws all of it again.
func (s *screen) measure() {
	cols, rows, err := term.GetSize(0)
	if err != nil || cols < 1 || rows < 1 {
		cols, rows = 80, 24
	}
	s.rows, s.cols, s.shown = max(rows, 10), max(cols, 40), nil
}

func (l line) paint() string {
	var out strings.Builder
	style := normal
	for _, one := range l {
		if one.style != style {
			style = one.style
			out.WriteString("\x1b[0")
			if style != normal {
				out.WriteString(";" + style)
			}
			out.WriteString("m")
		}
		out.WriteRune(one.sign)
	}
	if style != normal {
		out.WriteString("\x1b[0m")
	}
	return out.String()
}

// scrolled says how far the rows from top to end moved up. The terminal can do that by itself.
func (s *screen) scrolled(rows []line, top, end int) int {
	differ := func(by int) int {
		count := 0
		for i := max(top, top-by); i < min(end, end-by); i++ {
			if !slices.Equal(rows[i], s.shown[i+by]) {
				count++
			}
		}
		return count + max(by, -by)
	}
	best, least := 0, differ(0)-3
	for by := top - end + 1; by < end-top; by++ {
		if count := differ(by); by != 0 && count < least {
			best, least = by, count
		}
	}
	return best
}

// draw shows these rows. What is between top and end can have scrolled. The cursor goes to this row and column, or nowhere if they are 0.
func (s *screen) draw(rows []line, top, end int, cursor [2]int) {
	var out strings.Builder
	if s.shown == nil {
		out.WriteString("\x1b[0m\x1b[2J")
		s.shown = make([]line, s.rows)
	} else if by := s.scrolled(rows, top, end); by != 0 {
		way := "S"
		if by < 0 {
			way = "T"
		}
		fmt.Fprintf(&out, "\x1b[%d;%dr\x1b[%d%s\x1b[r", top+1, end, max(by, -by), way)
		moved := make([]line, end-top)
		for i := range moved {
			if from := top + i + by; from >= top && from < end {
				moved[i] = s.shown[from]
			}
		}
		copy(s.shown[top:end], moved)
	}
	for i := range s.shown {
		var next line
		if i < len(rows) {
			next = rows[i][:min(len(rows[i]), s.cols)]
		}
		if old := s.shown[i]; !slices.Equal(next, old) {
			from, to := 0, len(next)
			for from < min(len(next), len(old)) && next[from] == old[from] {
				from++
			}
			for len(next) == len(old) && next[to-1] == old[to-1] {
				to--
			}
			fmt.Fprintf(&out, "\x1b[%d;%dH%s", i+1, from+1, next[from:to].paint())
			// Not after a full row: the cursor is still at its last sign then, and some terminals would erase that.
			if len(next) < s.cols && (len(next) < len(old) || old == nil) {
				out.WriteString("\x1b[K")
			}
			s.shown[i] = next
		}
	}
	if out.Len() > 0 || cursor != s.cursor {
		s.cursor = cursor
		if cursor[0] > 0 {
			fmt.Fprintf(&out, "\x1b[%d;%dH\x1b[?25h", cursor[0], cursor[1])
		} else {
			out.WriteString("\x1b[?25l")
		}
		os.Stdout.WriteString(out.String())
	}
}

var names = map[string]string{
	"[A": "up", "OA": "up", "[B": "down", "OB": "down", "[C": "right", "OC": "right", "[D": "left", "OD": "left",
	"[Z": "shift-tab", "[5~": "back", "[6~": "next", "[H": "home", "OH": "home", "[1~": "home", "[7~": "home", "[F": "end", "OF": "end", "[4~": "end", "[8~": "end",
}

// keys gives each sign that is typed, or the name of another key. It ends with the terminal.
func keys(from io.Reader) <-chan string {
	raw, out := make(chan byte, 4096), make(chan string, 4096)
	go func() {
		defer close(raw)
		part := make([]byte, 256)
		for {
			n, err := from.Read(part)
			for _, one := range part[:n] {
				raw <- one
			}
			if err != nil || n == 0 {
				return
			}
		}
	}()
	go func() {
		defer close(out)
		for one := range raw {
			switch {
			case one == 27:
				out <- escape(raw)
			case one == '\r' || one == '\n':
				out <- "enter"
			case one == '\t':
				out <- "tab"
			case one == 8 || one == 127:
				out <- "erase"
			case one < ' ':
				out <- "ctrl-" + string(rune(one+96))
			case one < 128:
				out <- string(rune(one))
			default: // The rest of a letter such as é comes right after it.
				sign := []byte{one}
				for len(sign) < 4 && !utf8.FullRune(sign) {
					next, ok := <-raw
					if !ok {
						return
					}
					sign = append(sign, next)
				}
				out <- string(sign)
			}
		}
	}()
	return out
}
func escape(raw <-chan byte) string {
	code := ""
	for len(code) < 16 {
		select {
		case one, ok := <-raw:
			code += string(rune(one))
			if !ok || len(code) == 1 && one != '[' && one != 'O' {
				return ""
			}
			if len(code) > 1 && one >= '@' && one <= '~' {
				return names[code]
			}
		case <-time.After(200 * time.Millisecond):
			if code == "" {
				return "esc"
			}
			return ""
		}
	}
	return ""
}
