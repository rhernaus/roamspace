package main

import (
	"fmt"
	"slices"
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
	deaf       time.Time // Until then, keys do not count: they were meant for what was there before
	query      string
	body       []row // Of the page that is there now
	height     int
	listed     []int  // For each command, its row in the list
	listRoom   int    // Rows of the list that fit
	back       string // The page to go to after that with the keys
	shownTitle string
}

// place is where someone is on a page. They can look at another page, and come back.
type place struct {
	top    int
	seen   int  // Rows from the start that were on the screen
	all    bool // Whether all of them were
	end    bool // Whether the last one is there now
	cursor int  // The chosen line of the output
	found  int  // The row that a search found, and one more
	cols   int
}

var modes = []string{"", "nothing runs without you", "what you asked for runs", "what you asked for runs and is sent"}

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

// follow shows the command that is busy, unless the user reads another one.
func (a *app) follow() {
	if a.page == "question" || a.page == "list" && a.selected >= len(a.steps)-2 {
		if a.page == "question" {
			a.turn("list")
			a.deaf = time.Now().Add(300 * time.Millisecond)
		}
		a.selected = len(a.steps) - 1
	}
}

// attend shows the question, unless the user reads or types something now.
func (a *app) attend() {
	delete(a.pages, "question")
	last := len(a.steps) - 1
	if time.Since(a.touched) < 30*time.Second && (a.page == "open" && a.selected != last || a.page == "list" && a.input != "") {
		return
	}
	a.selected = last
	a.turn("question")
	a.deaf = time.Now().Add(300 * time.Millisecond)
}
func (a *app) hasQuestion() bool { return a.phase == "asks" || a.phase == "looks" }

// ---- What is on the screen

func clock(since time.Time) string {
	seconds := int(time.Since(since).Seconds())
	return fmt.Sprintf("%d:%02d", seconds/60, seconds%60)
}
func (a *app) bar() line {
	state, color := "", "30;46"
	switch {
	case a.hasQuestion():
		state, color = fmt.Sprintf("*** #%d NEEDS YOU ***", a.n), "30;43"
	case a.phase == "runs":
		state, color = fmt.Sprintf("runs #%d", a.n), "30;42"
	case a.phase == "sends":
		state = fmt.Sprintf("sends #%d", a.n)
	case a.page == "choice":
		state, color = "waits for your choice", "30;43"
	default:
		state = "waits for the agent"
	}
	a.title(state)
	left := fmt.Sprintf(" %s | %s %s", a.host, state, clock(a.since))
	right := "until " + a.until.Format("15:04") + " "
	if long := modes[a.mode] + " | " + right; a.mode > 0 && len(left)+len(long)+2 <= a.cols {
		right = long
	}
	left = left[:min(len(left), a.cols-len(right)-1)]
	return words(color, left+strings.Repeat(" ", a.cols-len(left)-len(right))+right)
}

// title is for the window, so it can be seen there too. Never with text of an agent.
func (a *app) title(state string) {
	if state != a.shownTitle {
		a.shownTitle = state
		fmt.Printf("\x1b]0;relay: %s\a", state)
	}
	if a.bell {
		a.bell = false
		fmt.Print("\a")
	}
}

// show draws all of it. What is below the page depends on what the user has seen of it, and takes rows from it. So this lays
// out the page again until that fits: a row that is not on the screen must not count as seen.
func (a *app) show() {
	bar := a.bar()
	p := a.at(a.page)
	before := *p
	var head, body, foot []line
	cursor, space := -1, 0
	for below := 1; ; below = len(foot) {
		*p = before
		space = max(3, a.rows-1-below)
		head, body = a.lay(space)
		foot, cursor = a.foot()
		if len(foot) <= below || space == 3 {
			break
		}
	}
	rows := append(append([]line{bar}, head...), body...)
	rows = append(rows, make([]line, max(0, a.rows-len(rows)-len(foot)))...)
	rows = append(rows, foot...)
	a.draw(rows, 1+len(head), 1+len(head)+len(body), cursor)
}

// lay gives what stays at the top, and what scrolls below it.
func (a *app) lay(space int) (head, shown []line) {
	if a.page == "list" {
		rows := a.list(space)
		return rows[:min(len(rows), space)], nil
	}
	head, body := a.content()
	if space-len(head) < 5 { // Then the start of it scrolls too.
		first := make([]row, len(head))
		for i, l := range head {
			first[i] = row{l, -1}
		}
		head, body = nil, append(first, body...)
	}
	return head, a.scrolled(body, space-len(head))
}

// foot is what the user can do, and what they type.
func (a *app) foot() (foot []line, cursor int) {
	foot = fold(words(bold, a.hints()), a.cols, true)
	if a.silent != "" {
		foot = append(foot, words(yellow, "The storage does not answer ("+a.silent+"). Trying again."))
	} else if a.notice != "" {
		foot = append(foot, fold(words(yellow, a.notice), a.cols, true)...)
	}
	if a.page != "question" && a.page != "choice" && a.input == "" {
		return foot, -1
	}
	typed := []rune(a.input)
	typed = typed[max(0, len(typed)-a.cols+4):]
	return append(foot, words(normal, "> "+string(typed))), 2 + len(typed)
}

// scrolled is the part of the page that fits, and remembers what was there.
func (a *app) scrolled(body []row, height int) []line {
	p := a.at(a.page)
	if p.cols != a.cols && p.cols != 0 && len(a.body) > 0 { // The rows are other ones now, so look for the same line.
		of := a.body[min(p.top, len(a.body)-1)].of
		p.top, p.seen, p.found = max(0, slices.IndexFunc(body, func(r row) bool { return r.of == of })), 0, 0
	}
	p.cols, a.body, a.height = a.cols, body, height
	last := max(0, len(body)-height)
	if a.page == "open" && p.end && a.steps[a.selected].running != nil {
		p.top = last
	}
	p.top = min(max(0, p.top), last)
	if p.top <= p.seen {
		p.seen = max(p.seen, min(len(body), p.top+height))
	}
	p.all, p.end = p.all || p.seen >= len(body), p.top == last
	var rows []line
	for i := p.top; i < min(len(body), p.top+height); i++ {
		l := body[i].line
		if i+1 == p.found {
			l = words(found, l.String())
		}
		rows = append(rows, l)
	}
	return rows
}

func (s *step) risks(width int) []line {
	switch {
	case s.isHigh():
		return field("Risk", red, strings.ToUpper(s.risk)+". "+s.reason, width)
	case s.risk == "medium":
		return field("Risk", yellow, "medium. "+s.reason, width)
	}
	return field("Risk", green, "low. "+s.reason, width)
}
func none(int) line { return words(normal, "  ") }
func (s *step) script(width int) []row {
	var lines []line
	for _, l := range strings.Split(s.command, "\n") {
		lines = append(lines, words(normal, l))
	}
	return numbered(lines, width, "  ", none)
}

// printed is the output. The user can choose a line of it, if chosen is not -1.
func (s *step) printed(width, chosen int) []row {
	var lines []line
	for n, l := range s.lines() {
		if s.hidden[n] {
			lines = append(lines, words(magenta, hiddenLine))
		} else {
			lines = append(lines, visible(l))
		}
	}
	return numbered(lines, width, " | ", func(n int) line {
		mark := words(normal, "  ")
		if n == chosen {
			mark[0] = cell{'>', bold}
		}
		if s.marked[n] && !s.hidden[n] {
			mark[1] = cell{'!', yellow}
		}
		return mark
	})
}
func count(n int, what string) string {
	if n == 1 {
		return "1 " + what
	}
	return fmt.Sprintf("%d %ss", n, what)
}
func (s *step) outputRule(width int) line {
	text := "output, " + count(len(s.lines()), "line")
	if len(s.hidden) > 0 {
		text += fmt.Sprintf(", %d hidden", len(s.hidden))
	}
	if n := s.open(); n > 0 {
		text += fmt.Sprintf(", %d with a ! can hold a secret", n)
	}
	return rule(text, width)
}

// open counts the lines that look like a secret and are not hidden.
func (s *step) open() int {
	count := 0
	for n := range s.marked {
		if !s.hidden[n] {
			count++
		}
	}
	return count
}

// became says in a few words what happened, for the list, and with which color.
func (s *step) became() (what, style, output string) {
	switch s.state {
	case "asks":
		return "asks", yellow, "needs you"
	case "refused":
		return "refused", yellow, ""
	case "runs":
		return "runs", green, clock(s.since)
	}
	what, style = "ok", green
	if s.code != 0 {
		what, style = fmt.Sprintf("exit %d", s.code), red
	}
	switch {
	case s.state == "looks":
		output = "needs you"
	case s.state == "kept":
		output = "kept"
	case len(s.output) == 0:
		output = "no output"
	case !s.look:
		output = "sent by itself"
	default:
		output = "sent"
	}
	if len(s.hidden) > 0 && s.state == "sent" {
		output += fmt.Sprintf(", %d hidden", len(s.hidden))
	}
	return what, style, output
}

// list has one line for each command, and below it the chosen one.
func (a *app) list(height int) []line {
	rows := []line{clip(join(words(bold, "You asked  "), words(normal, a.goal)), a.cols)}
	if len(a.steps) == 0 {
		rows = append(rows, nil)
		for _, l := range fold(words(normal, "Tell your agent in the chat what you want. Its commands come here."), a.cols, true) {
			rows = append(rows, l)
		}
		return rows
	}
	var list []line
	a.listed = nil
	chosen, isNew := 0, false
	for i, s := range a.steps {
		if since := a.leftAt(); !isNew && i > 0 && !since.IsZero() && s.at.After(since) {
			isNew = true
			list = append(list, rule("since you last pressed a key, "+since.Format("15:04"), a.cols))
		}
		mark := "  "
		a.listed = append(a.listed, len(list))
		if i == a.selected {
			mark, chosen = "> ", len(list)
		}
		what, style, output := s.became()
		took, warn := "", " "
		if s.took > 0 {
			took = fmt.Sprintf("%d s", int(s.took.Seconds()))
		}
		if s.open() > 0 && s.state == "sent" {
			warn = "!"
		}
		list = append(list, clip(join(words(bold, mark), words(normal, fmt.Sprintf("#%-4d%s  ", s.n, s.at.Format("15:04"))), words(style, fmt.Sprintf("%-8s", what)),
			words(normal, fmt.Sprintf(" %5s  ", took)), words(yellow, warn), words(normal, fmt.Sprintf("%-16s", output)), words(normal, s.why)), a.cols))
		if s.words != "" {
			list = append(list, clip(words(dim, strings.Repeat(" ", 15)+"you: "+s.words), a.cols))
		}
	}
	room := min(len(list), max(3, (height-2)*9/20))
	a.listRoom = room
	top := min(max(0, chosen-room+2), len(list)-room)
	rows = append(rows, list[top:top+room]...)
	s := a.steps[a.selected]
	rows = append(rows, rule(fmt.Sprintf("#%d", s.n), a.cols))
	return append(rows, a.short(s, height-len(rows))...)
}

// short is as much of a command as fits.
func (a *app) short(s *step, height int) []line {
	rows := append(field("Agent", normal, s.why, a.cols), s.risks(a.cols)...)
	some := func(all []row, room int, isEnd bool) {
		if len(all) > room {
			room = max(0, room-1)
			more := words(dim, "     ... "+count(len(all)-room, "more line"))
			if isEnd {
				rows, all = append(rows, more), all[len(all)-room:]
			} else {
				defer func() { rows = append(rows, more) }()
				all = all[:room]
			}
		}
		for _, r := range all {
			rows = append(rows, r.line)
		}
	}
	script, output := s.script(a.cols), s.printed(a.cols, -1)
	room := height - len(rows)
	if len(output) == 0 {
		some(script, room, false)
		return rows
	}
	room--
	forOutput := min(len(output), max(room/2, room-len(script)))
	some(script, room-forOutput, false)
	rows = append(rows, s.outputRule(a.cols))
	some(output, forOutput, s.running != nil)
	return rows
}

// content is what stays at the top of a page, and what can scroll below it.
func (a *app) content() (head []line, body []row) {
	switch a.page {
	case "choice":
		return nil, a.text(
			"Commands run as "+a.user+" on "+a.host+", "+fmt.Sprint(int(a.limit.Seconds()))+" seconds each at most. The log is "+a.logTo+".", "",
			"A second AI compares each command with what you asked, here and in the chat. It can be wrong. What you did not ask for always needs your approval.", "",
			"What may happen without you?", "",
			"[1] nothing", "[2] what I asked for runs, and I look at the output", "[3] that, and its output goes to the agent")
	case "keys":
		for i, one := range [][2]string{
			{"Up, Down", "look around, also with Page Up and Page Down"},
			{"Space, Enter", "the next page"},
			{"Home, End", "the start and the end. At a command, only as far as you read it"},
			{"Left, Right", "the command before or after, if you opened one"},
			{"Tab", "the next line with a !, which can hold a secret"},
			{"Esc", "back. At a question, it shows the list, and then the question again"},
			{"/word", "and Enter: search. Only / goes on"},
			{"Ctrl-C", "ends the command that runs"},
			{"Ctrl-L", "draws the screen again"},
			{},
			{"At a question, type this and press Enter:"},
			{"y, or yes", "runs it, and then you look at the output"},
			{"s", "runs it and sends the output, or sends the output that is there"},
			{"n, n and why", "refuses it"},
			{"h", "hides the chosen line of the output, or shows it again"},
			{"h word", "hides each line with that word"},
			{"u", "undoes the last h"},
			{"x, x and why", "does not send the output"},
			{"q", "stops, also while it waits"},
			{},
			{"You asked", a.goal},
			{"The log is", a.logTo},
		} {
			name := fmt.Sprintf("%-14s", one[0])
			for _, l := range fold(words(normal, one[1]), a.cols-14, true) {
				body = append(body, row{join(words(bold, name), l), i})
				name = strings.Repeat(" ", 14)
			}
		}
		return nil, body
	}
	if a.page == "open" {
		s := a.steps[a.selected]
		what, style, output := s.became()
		head = append(head, join(words(bold, fmt.Sprintf("#%d", s.n)), words(normal, ", "+s.at.Format("15:04")+"  "), words(style, what), words(normal, "  "+output)))
		if s.words != "" {
			head = append(head, field("You", normal, s.words, a.cols)...)
		}
		head = append(append(head, field("Agent", normal, s.why, a.cols)...), s.risks(a.cols)...)
		body = s.script(a.cols)
		head = append(head, rule("command, "+count(body[len(body)-1].of+1, "line"), a.cols))
		if output := s.printed(a.cols, -1); len(output) > 0 {
			body = append(append(body, row{s.outputRule(a.cols), -1}), output...)
		}
		return head, body
	}
	s := a.now()
	if a.phase == "looks" {
		head = append(head, join(words(bold, fmt.Sprintf("#%d", s.n)), words(normal, fmt.Sprintf("  Exit code %d after %d s. The agent gets what you see here, if you send it.", s.code, int(s.took.Seconds())))))
		head = append(head, field("Agent", normal, s.why, a.cols)...)
		first, _, isMore := strings.Cut(s.command, "\n")
		if isMore {
			first += " ..."
		}
		head = append(head, clip(join(words(bold, "Command  "), words(normal, first)), a.cols), s.outputRule(a.cols))
		return head, s.printed(a.cols, a.at("question").cursor)
	}
	asks := s.asks
	if s.isOld(15*time.Minute) || asks == "" && a.mode > 1 {
		asks = fmt.Sprintf("This needs your approval, because it is from %d minutes ago, or the clock here (%s) is wrong.", int(time.Since(s.asked).Minutes()), time.Now().Format("15:04"))
	}
	if asks != "" {
		head = append(head, fold(words(normal, asks), a.cols, true)...)
	}
	head = append(append(head, field("Agent", normal, s.why, a.cols)...), s.risks(a.cols)...)
	body = s.script(a.cols)
	return append(head, rule("command, "+count(body[len(body)-1].of+1, "line"), a.cols)), body
}
func (a *app) text(all ...string) []row {
	var rows []row
	for i, one := range all {
		for _, l := range fold(words(normal, one), a.cols, true) {
			rows = append(rows, row{l, i})
		}
	}
	return rows
}

func (a *app) hints() string {
	switch a.page {
	case "choice":
		return "Type 1, 2 or 3 and press Enter."
	case "keys":
		return "[Esc] back"
	case "open":
		return "[Up] [Down] [Space] move   [Left] [Right] other command   [/] search   [Esc] back   [?] keys"
	case "list":
		does := map[string]string{"asks": "[Esc] to the question   ", "looks": "[Esc] to the question   ", "runs": "[Ctrl-C] end it   ", "waits": "[c] choose again   [q] stop   "}[a.phase]
		return does + "[Up] [Down] choose   [Enter] open   [/] search   [?] keys"
	}
	p := a.at("question")
	where := ""
	if !p.all && p.seen > 0 && p.seen <= len(a.body) {
		last := a.body[len(a.body)-1].of + 1
		where = fmt.Sprintf("%d of %d lines. [Space] more   ", a.body[p.seen-1].of+1, last)
	}
	if a.phase == "looks" {
		if p.all {
			return "[s] send   [h] hide or show line " + fmt.Sprint(p.cursor+1) + ", or h and a word   [u] undo   [x] do not send, or x and why   [?] keys"
		}
		return where + "[End] all of it   [h] hide   [x] do not send, or x and why   [?] keys"
	}
	does := where
	if p.all {
		does = "[y] run, then I look   [s] run and send   "
		if a.now().needsYes() {
			does = "[yes] run, then I look   "
		}
	}
	return does + "[n] refuse, or n and why   [q] stop   [Esc] look back   [?] keys"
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
	if key == "ctrl-c" { // Also when it was meant for what was there before.
		if a.phase == "runs" {
			a.now().running.end("the user ended it", true)
		} else if a.phase == "sends" && a.tries > 0 {
			a.quiet = true
			a.stop("It is not sure that this arrived. Tell your agent what happened. Stopped.", 1)
		} else {
			a.say("Ctrl-C only ends a command that runs. To stop, type q and press Enter.")
		}
		return
	}
	if time.Now().Before(a.deaf) {
		a.deaf = time.Now().Add(300 * time.Millisecond)
		return
	}
	a.notice = ""
	if key == "ctrl-l" {
		a.measure()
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
		a.selected = min(max(0, a.selected+map[string]int{"left": -1, "right": 1}[key]), len(a.steps)-1)
		a.turn("open")
	case (a.page == "question" || a.page == "choice") && len([]rune(key)) == 1 && key != " ":
		a.input = key
	default:
		a.move(key)
	}
}

func (a *app) pressInList(key string) {
	last := len(a.steps) - 1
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
		if a.hasQuestion() {
			a.turn("question")
		}
	case "c":
		if a.phase == "waits" {
			a.turn("choice")
			a.since = time.Now()
		} else {
			a.say("You can choose again while it waits for the agent.")
		}
	case "q":
		a.input = key
	}
	a.selected = max(0, min(a.selected, last))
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
	isOutput := a.page == "question" && a.phase == "looks"
	isScript := a.page == "question" && a.phase == "asks"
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
			s := a.now()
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
		p.cursor = a.body[min(p.top, len(a.body)-1)].of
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

// nextMark goes to the next line with a ! of a command that the user opened. Its output is what comes after the last rule.
func (a *app) nextMark() {
	s := a.steps[a.selected]
	output := len(a.body)
	for output > 0 && a.body[output-1].of >= 0 {
		output--
	}
	for i := range a.body {
		n := (a.at("open").after() + i) % len(a.body)
		if of := a.body[n].of; n >= output && s.marked[of] && !s.hidden[of] && a.body[n-1].of != of {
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
				a.selected = n
				return
			}
		}
	} else {
		p := a.at(a.page)
		for i := range a.body {
			if n := (p.after() + i) % len(a.body); has(a.body[n].String()) {
				if a.page == "question" && a.phase == "looks" && a.body[n].of >= 0 {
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
	case a.page == "choice" && text == "" && isOne(word, "1 2 3"):
		a.mode = int(word[0] - '0')
		a.note("From now on: "+strings.ToUpper(modes[a.mode][:1])+modes[a.mode][1:]+".", "")
		a.turn("list")
		a.selected = max(0, len(a.steps)-1)
		a.enter("waits")
		return
	case a.page == "list" && all == "q" && a.phase == "waits":
		a.stop("Stopped.", 0)
		return
	case a.page == "question" && a.phase == "asks":
		s := a.now()
		isYes := word == "yes" || word == "y" && !s.needsYes()
		switch {
		case text == "" && p.all && (isYes || word == "s" && !s.needsYes()):
			s.look = word != "s"
			a.run(s)
			return
		case word == "n":
			s.words = text
			a.note(s.about()+" You refused it:", s.command)
			a.answer("refused", []byte(text))
			return
		case word == "q" && text == "":
			a.note(s.about()+" You refused it:", s.command)
			a.stop("Stopped.", 0)
			return
		case text == "" && isOne(word, "y s"):
			if !p.all {
				a.say("First read all of it. [Space] shows more.")
			} else {
				a.say("For this one, type yes.")
			}
			return
		}
	case a.page == "question" && a.phase == "looks":
		s := a.now()
		switch {
		case word == "s" && text == "" && p.all:
			output := s.toSend()
			a.answer("sent", output)
			a.record = fmt.Sprintf("#%d you sent the output, %d bytes.", s.n, len(output))
			return
		case word == "s" && text == "":
			a.say("First look at all of it. [Space] shows more, and [End] goes to the end.")
			return
		case word == "x":
			s.words = text
			a.answer("kept", []byte(text))
			a.record = fmt.Sprintf("#%d you kept the output.", s.n)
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
	a.say("That is no answer here. [?] shows all keys.")
}

// hide hides the chosen line or shows it again, or hides all lines with a text.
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
		for n, l := range s.lines() {
			if strings.Contains(strings.ToLower(string(l)), text) {
				next[n] = true
			}
		}
		a.say(fmt.Sprintf("Lines hidden: %d.", len(next)-len(s.hidden)))
	}
	s.hidden, s.hiddenBefore = next, s.hidden
}
