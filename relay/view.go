package main

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// view is what the user looks at. There is one line for each command, and what needs them has a page of its own.
type view struct {
	page       string // choice, list, question, open or keys
	input      string
	notice     string
	selected   int // In steps
	pages      map[string]*place
	touched    time.Time // The last key
	away       time.Time // The last key before the user was away
	ignore     time.Time // Until then, keys do not count: they were meant for what was there before
	broke      time.Time // When the user last ended a command
	follows    bool      // Whether the list goes to what happens now. Not after the user chose an older command
	query      string
	body       []row // Of the page that is there now
	height     int
	airy       bool      // Whether there is room for boxes and empty rows
	listed     []int     // For each command, its row in the list
	listRoom   int       // Rows of the list that fit
	back       string    // The page to go to after that with the keys
	picked     int       // The permissions that are chosen on their page, before Enter
	settled    time.Time // Until then, no command starts or ends: the user may go on to other permissions
	noted      int       // The permissions that are in the log
	shownTitle string
}

// place is where someone is on a page. They can look at another page, and come back.
type place struct {
	top    int
	seen   int  // Rows from the start that were on the screen
	all    bool // Whether all of them were
	end    bool // Whether the last one is there now
	cursor int  // The chosen line of the output
	aimed  bool // Whether one was chosen
	found  int  // The row that a search found, and one more
	cols   int
}

// permissions are what may happen without the user. The names are those that they know from T3 Code.
var permissions = []struct{ name, color, does string }{
	{},
	{"Supervised", cyan, "Ask before each command, and before its output is sent."},
	{"Auto", yellow, "Run what you asked for. Send its output if no secret is seen in it. Ask otherwise."},
	{"Full access", red, "Run every command and send its output, without asking."},
}

func (a *app) say(text string) { a.notice = text }
func (a *app) at(page string) *place {
	if a.pages == nil {
		a.pages = map[string]*place{}
	}
	if a.pages[page] == nil {
		a.pages[page] = &place{}
	}
	return a.pages[page]
}
func (a *app) turn(page string) {
	a.page, a.input = page, ""
	if page != "question" {
		delete(a.pages, page)
	}
}

// follow chooses what happens now in the list, unless the chosen command still runs.
func (a *app) follow() {
	if !a.follows || a.page != "list" || a.steps[a.selected].state == "runs" {
		return
	}
	a.selected = len(a.steps) - 1
	if runs := a.those("runs"); len(runs) > 0 {
		a.selected = runs[len(runs)-1].n - 1
	}
}

// attend shows the question, unless the user reads or types something now.
func (a *app) attend() {
	isReading := a.page == "open" && a.selected != a.asked().n-1 || a.page == "list" && a.input != ""
	if a.page == "question" || isReading && time.Since(a.touched) < 30*time.Second {
		return
	}
	a.ask()
}

// ask shows the question that is first.
func (a *app) ask() {
	a.selected, a.follows = a.asked().n-1, true
	a.turn("question")
	a.ignore = time.Now().Add(300 * time.Millisecond)
}

// ---- The keys

// touch keeps when the user was here last, so that the list can show what is new since then.
func (a *app) touch() {
	if time.Since(a.touched) > time.Minute {
		a.away = a.touched
	}
	a.touched = time.Now()
}
func (a *app) leftAt() time.Time {
	if time.Since(a.touched) > time.Minute {
		return a.touched
	}
	return a.away
}

func (a *app) press(key string) {
	a.touch()
	if key == "ctrl-c" {
		a.end()
		return
	}
	if time.Now().Before(a.ignore) {
		a.ignore = time.Now().Add(300 * time.Millisecond)
		return
	}
	a.notice = ""
	if key == "ctrl-l" {
		a.measure()
		return
	}
	if key == "shift-tab" && a.mode > 0 && a.page != "choice" {
		a.mode = a.mode%3 + 1
		a.settled = time.Now().Add(1500 * time.Millisecond)
		a.say(permissions[a.mode].name + ": " + permissions[a.mode].does)
		return
	}
	if a.input != "" {
		sign, size := utf8.DecodeRuneInString(key)
		switch {
		case key == "enter":
			typed := strings.TrimSpace(a.input)
			a.input = ""
			a.typed(typed)
			return
		case key == "erase":
			_, size := utf8.DecodeLastRuneInString(a.input)
			a.input = a.input[:len(a.input)-size]
			return
		case key == "esc" || key == "ctrl-u":
			a.input = ""
			return
		case size > 0 && size == len(key) && (sign < 0x7f || isSimple(sign)) && unicode.IsPrint(sign):
			if len(a.input) < 300 {
				a.input += key
			}
			return
		}
	}
	switch {
	case key == "?" && a.page != "choice" && a.page != "keys":
		a.back = a.page
		a.turn("keys")
	case key == "/" && a.page != "choice" && a.page != "keys":
		a.input = key
	case a.page == "list":
		a.pressInList(key)
	case a.page == "choice" && key != "esc":
		switch {
		case key == "up" || key == "k":
			a.picked = max(1, a.picked-1)
		case key == "down" || key == "j":
			a.picked = min(3, a.picked+1)
		case isOne(key, "1 2 3"):
			a.picked = int(key[0] - '0')
		case key == "enter":
			a.mode = a.picked
			a.turn("list")
			a.selected, a.follows, a.since = max(0, len(a.steps)-1), true, time.Now()
		}
	case key == "esc":
		switch {
		case a.page == "keys":
			a.turn(a.back)
		case a.page != "choice" || a.mode > 0:
			a.turn("list")
		}
	case a.page == "open" && (key == "q" || key == "left" || key == "right"):
		if key == "q" {
			a.turn("list")
			break
		}
		a.pick(a.selected + map[string]int{"left": -1, "right": 1}[key])
		a.turn("open")
	case a.page == "question" && len([]rune(key)) == 1 && key != " ":
		a.input = key
	default:
		a.move(key)
	}
}

// end is for Ctrl-C: it ends the chosen command, or the only one that runs.
func (a *app) end() {
	runs := a.those("runs")
	isChosen := (a.page == "list" || a.page == "open") && len(runs) > 0 && a.steps[a.selected].state == "runs"
	switch {
	case time.Since(a.broke) < time.Second: // It was for the command that just ended.
	case isChosen:
		a.steps[a.selected].running.end("the user ended it", true)
	case len(runs) > 0 && a.page == "question":
		a.say("To end " + name(runs) + ", first press Esc, and choose it in the list.")
	case len(runs) == 1:
		runs[0].running.end("the user ended it", true)
	case len(runs) > 1:
		a.say("Choose which one to end in the list: " + name(runs) + ".")
	case len(a.unsent()) > 0 && a.tries > 0:
		a.quiet = true
		a.stop("It is not sure that "+name(a.unsent())+" arrived. Tell your agent what happened. Stopped.", 1)
	default:
		a.say("Ctrl-C only ends a command that runs. To stop, type q and press Enter.")
	}
}

// quit ends the session, but not while something would be lost with it.
func (a *app) quit() {
	all := append(a.those("runs"), a.unsent()...)
	all = append(all, a.those("looks")...)
	if a.page == "list" {
		all = append(all, a.those("asks")...)
	}
	if len(all) > 0 {
		a.say("To stop, first finish " + name(all) + ". In the list, Ctrl-C ends a command that runs.")
		return
	}
	for _, s := range a.those("asks") {
		a.note(s.about()+" You refused it:", s.command)
	}
	a.stop("Stopped.", 0)
}

// settle writes to the log what the user chose, once they are done with that.
func (a *app) settle() bool {
	if a.page == "choice" || time.Now().Before(a.settled) {
		return false
	}
	if a.noted != a.mode {
		a.noted = a.mode
		a.note("Permissions: "+permissions[a.mode].name+". "+permissions[a.mode].does, "")
	}
	return true
}

func (a *app) pressInList(key string) {
	last, before := len(a.steps)-1, a.selected
	switch key {
	case "up", "k":
		a.selected--
	case "down", "j":
		a.selected++
	case "back":
		a.pageInList(-1)
	case "next", " ":
		a.pageInList(1)
	case "home":
		a.selected = 0
	case "end":
		a.selected = last
	case "enter":
		if last >= 0 {
			a.turn("open")
		}
	case "esc":
		if len(a.queue) > 0 {
			a.ask()
			return
		}
	case "p":
		if a.isIdle() {
			a.turn("choice")
			a.picked, a.since = a.mode, time.Now()
		} else {
			a.say("That list is there while it waits for the agent. Shift+Tab always works.")
		}
	case "q":
		a.input = key
	}
	if a.selected != before {
		a.pick(a.selected)
	}
}

// pick chooses a command in the list.
func (a *app) pick(n int) {
	a.selected = max(0, min(n, len(a.steps)-1))
	a.follows = a.selected >= len(a.steps)-1
}

// pageInList goes on by as much as the list shows, so that no command is skipped.
func (a *app) pageInList(by int) {
	from := a.selected
	for a.selected += by; ; a.selected += by {
		next := a.selected + by
		if next < 0 || next >= len(a.listed) || max(a.listed[next]-a.listed[from], a.listed[from]-a.listed[next]) >= a.listRoom {
			return
		}
	}
}

// move goes through the page. What the user has to read cannot be skipped.
func (a *app) move(key string) {
	p := a.at(a.page)
	isOutput := a.page == "question" && a.looks()
	isScript := a.page == "question" && !a.looks()
	if key == "tab" && a.page == "open" {
		a.nextMark()
		return
	}
	p.found = 0
	top := p.top
	switch key {
	case "up", "k", "down", "j":
		by := 1
		if key == "up" || key == "k" {
			by = -1
		}
		if isOutput {
			a.choose(p.cursor + by)
			return
		}
		top += by
	case "back", "b":
		top -= a.height - 1
	case "next", " ", "enter":
		if key == "enter" && p.all && a.page == "question" {
			return // Only a letter runs or sends something.
		}
		top += a.height
		if a.page == "question" && !p.all && p.top > p.seen { // Back to what the user did not see yet.
			top = p.seen
		}
	case "home":
		top = 0
	case "end":
		top = len(a.body)
		if isOutput {
			p.all = true
		} else if isScript && !p.all {
			top = p.seen
		}
	case "tab":
		if isOutput {
			s := a.asked()
			for i := range s.lines() {
				if n := (p.cursor + 1 + i) % len(s.lines()); s.marked[n] && !s.hidden[n] {
					a.choose(n)
					return
				}
			}
			a.say("No other line looks like a secret. That is only a guess.")
		}
		return
	default:
		return
	}
	p.top = min(max(0, top), max(0, len(a.body)-a.height))
	if isOutput {
		a.aim()
	}
}

// aim chooses the first line on the screen that looks like a secret, because that is the one to hide. If there is none, the first.
func (a *app) aim() {
	p, s := a.at("question"), a.asked()
	p.aimed = true
	p.cursor = max(0, a.body[min(p.top, len(a.body)-1)].of)
	for _, r := range a.body[p.top:min(p.top+a.height, len(a.body))] {
		if s.marked[r.of] && !s.hidden[r.of] {
			p.cursor = r.of
			return
		}
	}
}

// choose a line of the output, and show it.
func (a *app) choose(n int) {
	p := a.at("question")
	p.cursor = max(0, min(n, a.body[len(a.body)-1].of))
	first := slices.IndexFunc(a.body, func(r row) bool { return r.of == p.cursor })
	last := first
	for last+1 < len(a.body) && a.body[last+1].of == p.cursor {
		last++
	}
	if p.top > first || last-first >= a.height {
		p.top = first
	} else if last >= p.top+a.height {
		p.top = last - a.height + 1
	}
}

// after is the row where a search goes on.
func (p *place) after() int {
	if p.found > 0 {
		return p.found
	}
	return p.top
}

// point shows a row, in another color.
func (a *app) point(n int) {
	p := a.at(a.page)
	if n < p.top || n >= p.top+a.height {
		p.top = n
	}
	p.found = n + 1
}

// nextMark goes to the next line with a ! of a command that the user opened.
func (a *app) nextMark() {
	s := a.steps[a.selected]
	for i := range a.body {
		n := (a.at("open").after() + i) % len(a.body)
		if one := a.body[n]; one.output && s.marked[one.of] && !s.hidden[one.of] && a.body[n-1].of != one.of {
			a.point(n)
			return
		}
	}
	a.say("No line here looks like a secret. That is only a guess.")
}

func (a *app) search(what string) {
	if what != "" {
		a.query = strings.ToLower(what)
	}
	has := func(text string) bool { return strings.Contains(strings.ToLower(text), a.query) }
	if a.query == "" {
		return
	}
	if a.page == "list" { // The newest first
		for i := range a.steps {
			n := (a.selected - 1 - i + 2*len(a.steps)) % len(a.steps)
			if s := a.steps[n]; has(s.why) || has(s.command) || has(s.reason) || has(s.words) || has(string(s.toSend())) {
				a.pick(n)
				return
			}
		}
	} else {
		p := a.at(a.page)
		for i := range a.body {
			if n := (p.after() + i) % len(a.body); has(a.body[n].String()) {
				if a.page == "question" && a.looks() && a.body[n].of >= 0 {
					a.choose(a.body[n].of)
				}
				a.point(n)
				return
			}
		}
	}
	a.say("Not found: " + a.query)
}

// typed is for what someone wrote, and then pressed Enter.
func (a *app) typed(all string) {
	if what, ok := strings.CutPrefix(all, "/"); ok {
		a.search(what)
		return
	}
	word, text, _ := strings.Cut(all, " ")
	word, text = strings.TrimSuffix(strings.ToLower(word), ":"), strings.TrimSpace(text)
	p := a.at("question")
	switch {
	case a.page == "list" && all == "q":
		a.quit()
		return
	case a.page == "question" && !a.looks():
		s := a.asked()
		isYes := word == "yes" || word == "y" && !s.needsYes()
		switch {
		case text == "" && p.all && (isYes || word == "s" && !s.needsYes()):
			s.look = word != "s"
			a.run(s)
			a.answered()
			return
		case word == "n":
			s.words = text
			a.note(s.about()+" You refused it:", s.command)
			a.answer(s, "refused", []byte(text))
			a.answered()
			return
		case word == "q" && text == "":
			a.quit()
			return
		case text == "" && isOne(word, "y s"):
			if !p.all {
				a.say("First read all of it. Space shows more.")
			} else {
				a.say("For this one, type yes.")
			}
			return
		}
	case a.page == "question":
		s := a.asked()
		switch {
		case word == "s" && text == "" && p.all:
			output := s.toSend()
			a.answer(s, "sent", output)
			a.answered()
			s.record = fmt.Sprintf("#%d you sent the output, %d bytes.", s.n, len(output))
			return
		case word == "s" && text == "":
			a.say("First look at all of it. Space shows more, and End goes to the end.")
			return
		case word == "x":
			s.words = text
			a.answer(s, "kept", []byte(text))
			a.answered()
			s.record = fmt.Sprintf("#%d you kept the output.", s.n)
			return
		case word == "h":
			a.hide(s, p.cursor, strings.ToLower(text))
			return
		case word == "u" && text == "":
			if s.hiddenBefore != nil {
				s.hidden, s.hiddenBefore = s.hiddenBefore, nil
			}
			return
		}
	}
	a.say("That is no answer here. ? shows all keys.")
}

var fromTo = regexp.MustCompile(`^(\d+)-(\d+)$`)

// hide hides the chosen line or shows it again, or hides all lines with a !, with these numbers, or with a text.
func (a *app) hide(s *step, chosen int, text string) {
	next := map[int]bool{}
	for n := range s.hidden {
		next[n] = true
	}
	if text == "" {
		if next[chosen] {
			delete(next, chosen)
		} else {
			next[chosen] = true
		}
	} else {
		isOne := func(_ int, l []byte) bool { return strings.Contains(strings.ToLower(string(l)), text) }
		if text == "!" {
			isOne = func(n int, _ []byte) bool { return s.marked[n] }
		} else if numbers := fromTo.FindStringSubmatch(text); numbers != nil {
			from, _ := strconv.Atoi(numbers[1])
			to, _ := strconv.Atoi(numbers[2])
			isOne = func(n int, _ []byte) bool { return n+1 >= from && n+1 <= to }
		}
		for n, l := range s.lines() {
			if isOne(n, l) {
				next[n] = true
			}
		}
		a.say(fmt.Sprintf("Lines hidden: %d.", len(next)-len(s.hidden)))
	}
	s.hidden, s.hiddenBefore = next, s.hidden
}
