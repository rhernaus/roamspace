package main

import (
	"regexp"
	"strings"
)

const cyan = "36"

var shellWords = " if then elif else fi for while until do done case esac in function "

// unclear is where Bash can read a # or a quote in another way than this does: what comes after =~, a # or a quote after a line that goes on,
// and a $ that is no start of $'text' but looks like it.
var unclear = regexp.MustCompile(`=~|\\\n[ \t]*[#'"]|[\\$]\$['"]`)

// inName is where a # can be a part of a name with [ or of a calculation, and no comment.
var inName = regexp.MustCompile(`[A-Za-z0-9_]\[|\(\(|\$\[`)

// shell gives a script its colors: comments, text between quotes, variables and the words of the shell itself. They only help
// to read it. So if this does not understand all of it, there are none: live code must not look like a comment or a text.
func shell(script string) []line {
	var all line
	var open []byte   // What has to be closed: " ` ) } or ( for one within others
	var docs []string // What ends each text that begins on the next line
	add := func(style, text string) { all = append(all, words(style, text)...) }
	last := func() byte {
		if len(open) == 0 {
			return 0
		}
		return open[len(open)-1]
	}
	isLetter := func(b byte) bool {
		return b == '_' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9'
	}
	if unclear.MatchString(script) || strings.Contains(script, ";;") && !strings.Contains(script, "esac") {
		return plain(script)
	}
	isStart := true // Whether a command can begin here
	word := -1      // The end of what was escaped: a # there belongs to a word
	for i := 0; i < len(script); {
		rest, one := script[i:], script[i]
		size, style, in := 1, normal, last()
		begins := i != word && (i == 0 || strings.IndexByte(" \t\n;&|", script[i-1]) >= 0)
		if in == '"' || in == '}' {
			style = map[byte]string{'"': green, '}': cyan}[in]
		}
		switch {
		case one == '\\':
			size, isStart = min(2, len(rest)), false
			word = i + size
		case one == '$' && strings.HasPrefix(rest, "$("):
			size, style, isStart = 2, normal, true
			open = append(open, ')')
		case one == '$' && strings.HasPrefix(rest, "${"):
			size, style, isStart = 2, cyan, false
			open = append(open, '}')
		case one == '$' && len(rest) > 1 && (isLetter(rest[1]) || strings.IndexByte("@*#?$!-", rest[1]) >= 0):
			for size = 2; isLetter(rest[1]) && size < len(rest) && isLetter(rest[size]); size++ {
			}
			style, isStart = cyan, false
		case one == '`':
			style = normal
			if in == '`' {
				open = open[:len(open)-1]
			} else {
				open, isStart = append(open, '`'), true
			}
		case one == '"':
			style = green
			if in == '"' {
				open = open[:len(open)-1]
			} else {
				open = append(open, '"')
			}
			isStart = false
		case in == '}':
			if one == '\'' {
				return plain(script) // Its rules differ from place to place.
			}
			if one == '}' {
				open = open[:len(open)-1]
			}
		case in == '"':
		case one == '\'':
			isDollar := i > 0 && script[i-1] == '$'
			for size = 1; size < len(rest) && rest[size] != '\''; size++ {
				if isDollar && rest[size] == '\\' {
					size++
				}
			}
			if size++; size > len(rest) {
				return plain(script)
			}
			style, isStart = green, false
		case one == '#' && begins:
			if inName.MatchString(script[:i]) {
				return plain(script)
			}
			if size = strings.IndexByte(rest, '\n'); size < 0 {
				size = len(rest)
			}
			style = dim
		case one == '(':
			open, isStart = append(open, '('), true
		case one == ')':
			// Without something to close, it is of `case`, which can also stand within $( ).
			if in != '(' && in != ')' || strings.Contains(script, "esac") && in == ')' {
				if in != 0 {
					return plain(script)
				}
			} else {
				open = open[:len(open)-1]
			}
			isStart = in == 0
		case strings.HasPrefix(rest, "<<<"):
			size = 3
		case strings.HasPrefix(rest, "<<"):
			mark := strings.TrimLeft(strings.TrimPrefix(rest[2:], "-"), " ")
			end := strings.IndexAny(mark+"\n", " \t\n;&|<>()")
			name := strings.Trim(mark[:min(end, len(mark))], `'"\`)
			if name == "" || strings.ContainsAny(name, "'\"\\$`0123456789") {
				return plain(script)
			}
			docs, size, isStart = append(docs, name), len(rest)-len(mark)+end, false
		case one == '\n':
			isStart = true
			for _, name := range docs { // A text can have commands in it, so it gets no color at all.
				for {
					next, _, isMore := strings.Cut(script[i+size:], "\n")
					if !isMore && strings.TrimLeft(next, "\t") != name {
						return plain(script)
					}
					if size += len(next); isMore {
						size++
					}
					if strings.TrimLeft(next, "\t") == name {
						break
					}
				}
			}
			docs = nil
		case strings.IndexByte(";&|{!", one) >= 0:
			isStart = true
		case isLetter(one):
			for size < len(rest) && (isLetter(rest[size]) || strings.IndexByte("-./=+:", rest[size]) >= 0) {
				size++
			}
			isWord := strings.Contains(shellWords, " "+rest[:size]+" ") && (isStart || rest[:size] == "in")
			if isWord {
				style = magenta
			}
			isStart = isWord && !isOne(rest[:size], "for case in function")
		case one != ' ' && one != '\t':
			isStart = false
		}
		add(style, rest[:size])
		i += size
	}
	if len(open) > 0 || len(docs) > 0 {
		return plain(script)
	}
	return split(all)
}
func plain(script string) []line { return split(words(normal, script)) }
func split(all line) []line {
	lines, from := []line{}, 0
	for i, one := range all {
		if one.sign == '\n' {
			lines, from = append(lines, all[from:i]), i+1
		}
	}
	return append(lines, all[from:])
}
