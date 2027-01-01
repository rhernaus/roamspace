package main

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// What is on the screen. In a window with room, each part has a box and there are empty rows. In a small one, the script
// needs those rows, so a part only has a line above it.

type signs struct{ topLeft, topRight, lowLeft, lowRight, across, down, dot, good, bad, arrows string }

var draws = map[bool]signs{
	true:  {"╭", "╮", "╰", "╯", "─", "│", "●", "✓", "✗", "↑↓"},
	false: {"+", "+", "+", "+", "-", "|", "*", "+", "x", "up/down"},
}[letters]

// chosen is the style of a row that is chosen. Without 256 colors, the > has to be enough.
var hasShades = strings.Contains(os.Getenv("TERM"), "256")

func chosen(l line) line {
	if !hasShades {
		return l
	}
	made := slices.Clone(l)
	for i, one := range made {
		style := map[string]string{normal: "38;5;255", bold: "1;38;5;255", dim: "38;5;250"}[one.style]
		if style == "" {
			style = one.style
		}
		made[i].style = style + ";48;5;238"
	}
	return made
}
func pad(l line, width int) line {
	return join(l, words(normal, strings.Repeat(" ", max(0, width-len(l)))))
}

const margin = 2

// width is how wide a text can be.
func (a *app) width() int {
	if a.airy {
		return a.cols - 2*margin - 4
	}
	return a.cols
}

// top, side and low make a box. In a small window, there is only the top.
func (a *app) top(style, title string, right line) line {
	if !a.airy {
		return words(dim, "-- "+title+" "+strings.Repeat("-", max(0, a.cols-4-utf8.RuneCountInString(title))))
	}
	name := bold
	if style == normal {
		style = dim
	} else if style != dim {
		name = style
	}
	return a.edge(style, draws.topLeft, draws.topRight, words(name, strings.ToUpper(title[:1])+title[1:]), right)
}
func (a *app) low(style string, right line) line {
	return a.edge(style, draws.lowLeft, draws.lowRight, nil, right)
}
func (a *app) edge(style, from, to string, left, right line) line {
	l := words(style, strings.Repeat(" ", margin)+from+draws.across)
	if len(left) > 0 {
		l = join(l, words(normal, " "), left, words(normal, " "))
	}
	if len(right) > 0 {
		right = join(words(normal, " "), right, words(normal, " "))
	}
	room := a.cols - margin - 2 - len(l) - len(right)
	return join(l, words(style, strings.Repeat(draws.across, max(0, room))), right, words(style, draws.across+to))
}
func (a *app) side(style string, l line) line {
	if !a.airy {
		return l
	}
	return join(words(style, strings.Repeat(" ", margin)+draws.down+" "), pad(clip(l, a.width()), a.width()), words(style, " "+draws.down))
}
func (a *app) box(style, title string, right line, rows []line) []line {
	all := []line{a.top(style, title, right)}
	for _, l := range rows {
		all = append(all, a.side(style, l))
	}
	return append(all, a.low(style, nil))
}
func (a *app) text(style, text string) []line { return fold(words(style, text), a.width()) }

// gap is between two boxes, if the window is high.
func (a *app) gap() []line {
	if a.rows >= 46 {
		return []line{nil}
	}
	return nil
}

func clock(since time.Time) string {
	seconds := int(time.Since(since).Seconds())
	return fmt.Sprintf("%d:%02d", seconds/60, seconds%60)
}
func (a *app) bar() line {
	state, color, since := "", cyan, a.since
	runs := a.those("runs")
	switch {
	case len(a.queue) > 0:
		state, color, since = fmt.Sprintf("#%d needs you", a.queue[0].n), "1;30;43", a.queue[0].since
		if more := len(a.queue) - 1; more > 0 {
			state += fmt.Sprintf(", %d more", more)
		}
	case len(runs) > 0:
		state, color, since = "runs "+name(runs), green, runs[0].since
	case len(a.unsent()) > 0:
		state = "sends " + name(a.unsent())
	case a.page == "choice":
		state, color = "waits for your choice", yellow
	default:
		state = "waits for the agent"
	}
	a.title(state)
	sign := draws.dot + " "
	if len(a.queue) > 0 {
		sign, state = "", " "+state+" "
	}
	space := ""
	if a.airy {
		space = strings.Repeat(" ", margin)
	}
	end := join(words(normal, "  "), words(color, sign+state), words(dim, " "+clock(since)))
	if len(a.queue) > 0 && len(runs) > 0 { // The question is on the screen then, and not the list.
		end = join(end, words(dim, "  runs "+name(runs)))
	}
	right := words(dim, "until "+a.until.Format("15:04")+space)
	if long := join(words(permissions[a.mode].color, permissions[a.mode].name), words(dim, ", "), right); a.mode > 0 && !a.airy && len(space)+len(a.host)+len(end)+len(long)+2 <= a.cols {
		right = long
	}
	host := a.host[:max(0, min(len(a.host), a.cols-len(space)-len(end)-len(right)-1))]
	left := join(words(bold, space+host), end)
	return join(pad(left, a.cols-len(right)), right)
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
	a.airy = a.rows >= 34 && a.cols >= 80
	if a.airy && a.page != "list" && len(a.content().head) > a.rows-22 {
		a.airy = false // With a long reason, a script would have only a few rows.
	}
	bar := a.bar()
	p := a.at(a.page)
	before := *p
	var head, body, tail, foot []line
	var cursor [2]int
	for below := 1; ; below = len(foot) {
		*p = before
		space := max(3, a.rows-1-below)
		head, body, tail = a.lay(space)
		foot, cursor = a.foot()
		if len(foot) <= below || space == 3 {
			break
		}
	}
	if a.page == "question" && a.looks() && !p.aimed { // Only now it is known what fits.
		a.aim()
		a.show()
		return
	}
	rows := slices.Concat([]line{bar}, head, body, tail)
	rows = append(rows, make([]line, max(0, a.rows-len(rows)-len(foot)))...)
	if cursor[0] > 0 {
		cursor[0] += len(rows)
	}
	a.draw(append(rows, foot...), 1+len(head), 1+len(head)+len(body), cursor)
}

// page is what stays at the top, and what can scroll below it.
type page struct {
	head  []line
	title string // Of the box around the body, or none if it has boxes in it
	right line
	body  []row
}

func (a *app) lay(space int) (head, shown, tail []line) {
	if a.page == "list" {
		rows := a.list(space)
		return rows[:min(len(rows), space)], nil, nil
	}
	p := a.content()
	head = p.head
	if p.title != "" {
		head = append(head, a.top(normal, p.title, p.right))
	}
	if !a.airy {
		if space-len(head) < 5 { // Then the start of it scrolls too.
			first := make([]row, len(head))
			for i, l := range head {
				first[i] = row{l, -1, false}
			}
			head, p.body = nil, append(first, p.body...)
		}
		return head, a.scrolled(p.body, space-len(head)), nil
	}
	if p.title == "" {
		return head, a.scrolled(p.body, space-len(head)), nil
	}
	shown = a.scrolled(p.body, space-len(head)-1)
	seen := words(normal, "")
	if at := a.at(a.page); a.page == "question" && len(p.body) > 0 {
		seen = words(green, "you saw all of it")
		if !at.all || a.looks() && at.seen < len(p.body) { // End also allows it to be sent.
			seen = words(yellow, a.soFar())
		}
	}
	return head, shown, []line{a.low(dim, seen)}
}

// soFar says how many lines of the page the user has seen.
func (a *app) soFar() string {
	p := a.at("question")
	return fmt.Sprintf("%d of %d lines", a.body[max(0, min(p.seen, len(a.body))-1)].of+1, a.body[len(a.body)-1].of+1)
}

// scrolled is the part of the page that fits, and remembers what was there.
func (a *app) scrolled(body []row, height int) []line {
	p := a.at(a.page)
	if width := a.width(); p.cols != width {
		if p.cols != 0 && len(a.body) > 0 { // The rows are other ones now, so look for the same line.
			of := a.body[min(p.top, len(a.body)-1)].of
			p.top, p.seen, p.found = max(0, slices.IndexFunc(body, func(r row) bool { return r.of == of })), 0, 0
		}
		p.cols = width
	}
	height = max(1, height)
	a.body, a.height = body, height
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
		if body[i].of >= 0 {
			l = a.side(dim, l)
		}
		rows = append(rows, l)
	}
	return rows
}

// hint is a key, or what to type, and what that does. In a window with room, there are more words for it.
type hint struct{ key, does, long string }

// choices are the answers to a question. They are the only things that run or send something.
func (a *app) choices() []hint {
	p, s := a.at("question"), a.asked()
	var all []hint
	if !p.all {
		all = append(all, hint{"space", "more, " + a.soFar(), "Shows more. You saw " + a.soFar()})
	}
	if a.looks() {
		if p.all {
			all = append(all, hint{"s", "send it", "Send it to the agent"})
		} else {
			all = append(all, hint{"end", "all of it", "Go to the end, if you do not want to read all of it"})
		}
		n := p.cursor + 1
		all = append(all, hint{"h", fmt.Sprintf("hide/show line %d, h word, h !, h 2-9", n), fmt.Sprintf("Hide or show line %d. Or more: h word, h ! for each !, h 2-9", n)})
		if s.hiddenBefore != nil {
			all = append(all, hint{"u", "undo", "Undo the last h"})
		}
		return append(all, hint{"x", "do not send, or x and why", "Do not send it. Write why behind it, and the agent hears that"})
	}
	if p.all && s.needsYes() {
		all = append(all, hint{"yes", "run, then I look", "Run it, and then I look at the output"})
	} else if p.all {
		all = append(all, hint{"y", "run, then I look", "Run it, and then I look at the output"}, hint{"s", "run and send", "Run it, and send the output to the agent"})
	}
	return append(all, hint{"n", "refuse, or n and why", "Refuse it. Write why behind it, and the agent hears that"})
}
func (a *app) hints() []hint {
	move, search, keys := hint{draws.arrows, "move", ""}, hint{"/", "search", ""}, hint{"?", "all keys", ""}
	switch a.page {
	case "keys":
		return []hint{{"esc", "back", ""}}
	case "choice":
		all := []hint{{draws.arrows, "choose", ""}, {"enter", "select", ""}}
		if a.mode > 0 {
			all = append(all, hint{"esc", "back", ""})
		}
		return all
	case "open":
		return []hint{move, {"space", "next page", ""}, {"left/right", "other command", ""}, search, {"esc", "back", ""}, keys}
	case "list":
		var does []hint
		if len(a.queue) > 0 {
			does = append(does, hint{"esc", "to the question", ""})
		}
		if runs := a.those("runs"); len(runs) == 1 || len(runs) > 1 && a.steps[a.selected].state == "runs" {
			does = append(does, hint{"ctrl-c", "end it", ""})
		}
		if a.isIdle() {
			does = append(does, hint{"q", "stop", ""})
		}
		does = append(does, hint{draws.arrows, "choose", ""}, hint{"enter", "open", ""}, search)
		if a.isIdle() {
			does = append(does, hint{"p", "permissions", ""})
		}
		return append(does, hint{"shift+tab", "next permissions", ""}, keys)
	case "question":
		if !a.looks() {
			return []hint{{"q", "stop", ""}, {"esc", "look back", ""}, search, keys}
		}
		return []hint{{draws.arrows, "line", ""}, {"tab", "next !", ""}, search, {"esc", "look back", ""}, keys}
	}
	return nil
}

// flow puts as many of them on a row as fit.
func flow(all []hint, width int) []line {
	var rows []line
	for _, one := range all {
		l := join(words(bold, one.key), words(dim, " "+one.does))
		if n := len(rows) - 1; n >= 0 && len(rows[n])+3+len(l) <= width {
			rows[n] = join(rows[n], words(normal, "   "), l)
		} else {
			rows = append(rows, l)
		}
	}
	return rows
}

// foot is what the user can do, and what they type. The cursor is in its own rows and columns, from 1.
func (a *app) foot() (foot []line, cursor [2]int) {
	isTyping := a.page == "question" || a.input != ""
	var says []line
	if a.unread != "" || a.unwritten != "" {
		says = a.text(yellow, "The storage does not answer ("+firstOf(a.unwritten, a.unread)+"). Trying again.")
	} else if a.notice != "" {
		says = a.text(yellow, a.notice)
	}
	typed := []rune(a.input)
	typed = typed[max(0, len(typed)-a.width()+4):]
	input := words(normal, "> "+string(typed))
	if !a.airy {
		if a.page == "question" {
			foot = flow(append(a.choices(), a.hints()...), a.cols)
		} else {
			foot = flow(a.hints(), a.cols)
		}
		foot = append(foot, says...)
		if isTyping {
			foot = append(foot, input)
			cursor = [2]int{len(foot), len(input) + 1}
		}
		return foot, cursor
	}
	space := words(normal, strings.Repeat(" ", margin))
	foot = []line{nil}
	for _, l := range says {
		foot = append(foot, join(space, l))
	}
	switch {
	case a.page == "choice":
		foot = append(append(foot, a.box(yellow, "Permissions", nil, a.toPermit())...), a.gap()...)
	case a.page == "question":
		var rows []line
		title := "Do you want to run this?"
		if a.looks() {
			title = "Do you want to send this output?"
		}
		if asks := a.asks(); asks != "" {
			rows = append(a.text(yellow, asks), nil)
		}
		for _, one := range a.choices() {
			rows = append(rows, join(words(bold, fmt.Sprintf("%-7s", one.key)), words(normal, one.long)))
		}
		foot = append(foot, a.box(yellow, title, nil, append(rows, nil, input))...)
		cursor = [2]int{len(foot) - 1, margin + 2 + len(input) + 1}
		foot = append(foot, a.gap()...)
	case isTyping:
		foot = append(foot, join(space, input), nil)
		cursor = [2]int{len(foot) - 1, margin + len(input) + 1}
	}
	hints := a.hints()
	if a.mode > 0 && a.page != "choice" {
		hints = slices.DeleteFunc(hints, func(h hint) bool { return h.key == "shift+tab" })
		now := permissions[a.mode]
		foot = append(foot, join(space, words(now.color, draws.dot+" "+now.name), words(dim, " (shift+tab changes the permissions)")))
	}
	for _, l := range flow(hints, a.cols-2*margin) {
		foot = append(foot, join(space, l))
	}
	return foot, cursor
}

func (s *step) level() (style, word string) {
	switch {
	case s.isHigh():
		return red, strings.ToUpper(s.risk)
	case s.risk == "medium":
		return yellow, s.risk
	}
	return green, "low"
}

// about is who asks for what, and what the second AI says about it.
func (a *app) about(s *step, right line) []line {
	style, level := s.level()
	if !a.airy {
		return append(field("Agent", normal, s.why, a.cols), field("Risk", style, level+". "+s.reason, a.cols)...)
	}
	return slices.Concat(
		a.box(dim, fmt.Sprintf("#%d  Agent request", s.n), right, a.text(normal, s.why)), a.gap(),
		a.box(style, "Risk / classification: "+level, nil, a.text(style, s.reason)), a.gap())
}
func none(int) line                 { return words(normal, "  ") }
func (a *app) script(s *step) []row { return numbered(shell(s.command), a.width(), "  ", none) }
func (s *step) scriptTitle() string {
	return "command, " + count(strings.Count(s.command, "\n")+1, "line")
}

// printed is the output. The user can choose a line of it, if chosen is not -1.
func (a *app) printed(s *step, chosen int) []row {
	var lines []line
	for n, l := range s.lines() {
		if s.hidden[n] {
			lines = append(lines, words(magenta, hiddenLine))
		} else {
			lines = append(lines, visible(l))
		}
	}
	rows := numbered(lines, a.width(), " | ", func(n int) line {
		mark := words(normal, "  ")
		if n == chosen {
			mark[0] = cell{'>', bold}
		}
		if s.marked[n] && !s.hidden[n] {
			mark[1] = cell{'!', yellow}
		}
		return mark
	})
	for i := range rows {
		rows[i].output = true
	}
	return rows
}
func count(n int, what string) string {
	if n == 1 {
		return "1 " + what
	}
	return fmt.Sprintf("%d %ss", n, what)
}
func (a *app) outputTitle(s *step) (title string, right line) {
	title = "output, " + count(len(s.lines()), "line")
	if len(s.hidden) > 0 {
		title += fmt.Sprintf(", %d hidden", len(s.hidden))
	}
	if n := s.open(); n > 0 && a.airy {
		right = words(yellow, fmt.Sprintf("%d with a ! can hold a secret", n))
	} else if n > 0 {
		title += fmt.Sprintf(", %d with a ! can hold a secret", n)
	}
	return title, right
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

// became says in a few words what happened, with a sign and a color for the list.
func (s *step) became() (sign, style, what, output string) {
	switch s.state {
	case "asks":
		return "?", yellow, "needs you", ""
	case "refused":
		return draws.bad, yellow, "refused", ""
	case "runs":
		return draws.dot, green, "runs " + clock(s.since), ""
	}
	sign, style, what = draws.good, green, "ok"
	if s.code != 0 {
		sign, style, what = draws.bad, red, fmt.Sprintf("exit %d", s.code)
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
	return sign, style, what, output
}

// result is for the top of a command that is over, or not yet.
func (s *step) result() line {
	_, style, what, output := s.became()
	if output != "" {
		output = ", " + output
	}
	return join(words(dim, s.at.Format("15:04")+", "), words(style, what), words(dim, output))
}

// tags are at the end of its row in the list, and only say what is special.
func (s *step) tags() line {
	_, style, what, output := s.became()
	var all []line
	if what != "ok" {
		all = append(all, words(style, what))
	}
	if output == "needs you" {
		all = append(all, words(yellow, output))
	} else if output != "" && output != "sent" && output != "sent by itself" {
		all = append(all, words(dim, strings.TrimPrefix(output, "sent, ")))
	}
	if n := s.open(); n > 0 && s.state == "sent" {
		all = append(all, words(yellow, "! "+count(n, "line")))
	}
	var tags line
	for _, one := range all {
		tags = join(tags, words(normal, "  "), one)
	}
	return tags
}

// list has one line for each command, and below it the chosen one.
func (a *app) list(height int) []line {
	var rows []line
	space := 0
	if a.airy {
		rows, space = []line{nil}, margin
	}
	rows = append(rows, clip(join(words(dim, strings.Repeat(" ", space)+"You asked  "), words(normal, a.goal)), a.cols-space))
	if len(a.steps) == 0 {
		rows = append(rows, nil)
		for _, l := range fold(words(normal, "Tell your agent in the chat what you want. Its commands come here."), a.cols-2*space) {
			rows = append(rows, join(words(normal, strings.Repeat(" ", space)), l))
		}
		return rows
	}
	var list []line
	a.listed = nil
	at, isNew := 0, false
	for i, s := range a.steps {
		if since := a.leftAt(); !isNew && i > 0 && !since.IsZero() && s.at.After(since) {
			isNew = true
			list = append(list, words(dim, "-- since you last pressed a key, "+since.Format("15:04")+" --"))
		}
		a.listed = append(a.listed, len(list))
		sign, style, _, _ := s.became()
		took, name := "", normal
		if s.took > 0 {
			took = fmt.Sprintf("%d s", int(s.took.Seconds()))
		}
		mark := "  "
		if i == a.selected {
			mark, name, at = "> ", bold, len(list)
		}
		number := name // It has the color of the risk, so that an earlier command with a high one is easy to find.
		if s.isHigh() {
			number = "31"
		} else if s.risk == "medium" {
			number = yellow
		}
		tags := s.tags()
		l := join(words(bold, mark), words(style, sign), words(number, fmt.Sprintf(" #%-3d ", s.n)), words(dim, fmt.Sprintf("%s %5s   ", s.at.Format("15:04"), took)), words(name, s.why))
		l = join(pad(clip(l, a.width()-len(tags)), a.width()-len(tags)), tags)
		if i == a.selected {
			l = chosen(l)
		}
		list = append(list, l)
		if s.words != "" {
			list = append(list, clip(words(dim, strings.Repeat(" ", 10)+"you: "+s.words), a.width()))
		}
	}
	share := (height - 2) * 9 / 20
	if a.airy {
		share = (height - 6) / 3
	}
	room := min(len(list), max(3, share))
	a.listRoom = room
	top := min(max(0, at-room+2), len(list)-room)
	s := a.steps[a.selected]
	if a.airy {
		rows = append(append(rows, nil), a.box(dim, "Commands", nil, list[top:top+room])...)
		rows = append(rows, a.gap()...)
	} else {
		rows = append(append(rows, list[top:top+room]...), a.top(normal, fmt.Sprintf("#%d, ", s.n)+s.result().String(), nil))
	}
	rows = append(rows, a.about(s, s.result())...)
	return append(rows, a.short(s, height-len(rows))...)
}

// some is as much of it as fits, and says how much is missing. Of what still runs, the end is what counts.
func (a *app) some(all []row, room int, isEnd bool) []line {
	var rows []line
	more := words(dim, "     ... "+count(len(all)-room+1, "more line"))
	isMore := len(all) > room
	if isMore {
		room = max(0, room-1)
		if isEnd {
			rows, all = append(rows, more), all[len(all)-room:]
		} else {
			all = all[:room]
		}
	}
	for _, r := range all {
		rows = append(rows, r.line)
	}
	if isMore && !isEnd {
		rows = append(rows, more)
	}
	return rows
}

// short is as much of a command as fits.
func (a *app) short(s *step, room int) []line {
	script, output := a.script(s), a.printed(s, -1)
	title, right := a.outputTitle(s)
	if !a.airy {
		if len(output) == 0 {
			return a.some(script, room, false)
		}
		room--
		forOutput := min(len(output), max(room/2, room-len(script)))
		return slices.Concat(a.some(script, room-forOutput, false), []line{a.top(normal, title, right)}, a.some(output, forOutput, s.running != nil))
	}
	if frames := 4 + len(a.gap()); len(output) > 0 && room >= frames+2 {
		room -= frames
		forOutput := min(len(output), max(room/2, room-len(script)))
		return slices.Concat(a.box(dim, s.scriptTitle(), nil, a.some(script, room-forOutput, false)), a.gap(), a.box(dim, title, right, a.some(output, forOutput, s.running != nil)))
	}
	if room < 3 {
		return nil
	}
	return a.box(dim, s.scriptTitle(), nil, a.some(script, room-2, false))
}

// toPermit is the list of permissions, as in the tools that the user knows.
func (a *app) toPermit() (rows []line) {
	for i, one := range permissions[1:] {
		mark, style := "  ", normal
		if i+1 == a.picked {
			mark, style = "> ", bold
		}
		name := one.name
		if i+1 == a.mode {
			name += " (current)"
		}
		wide := 24
		if a.width() < 70 {
			rows, name, wide = append(rows, join(words(bold, mark), words(style, name))), "", 2
			mark = "  "
		}
		for _, l := range fold(words(normal, one.does), a.width()-wide-2) {
			l = join(words(bold, mark), words(style, fmt.Sprintf("%-*s", wide, name)), l)
			if i+1 == a.picked {
				l = chosen(pad(l, a.width()))
			}
			rows, mark, name = append(rows, l), "  ", ""
		}
	}
	return rows
}

// asks is why the question is there, if the user chose that some things go by themselves.
func (a *app) asks() string {
	s := a.asked()
	if a.looks() && s.auto && a.mode == 2 && len(s.marked) > 0 {
		return "This was not sent by itself, because the " + count(len(s.marked), "line") + " with a ! can hold a secret."
	}
	if a.looks() {
		return ""
	}
	if s.isOld(15*time.Minute) || s.late {
		return fmt.Sprintf("This needs your approval, because it is from %d minutes ago, or the clock here (%s) is wrong.", int(time.Since(s.asked).Minutes()), time.Now().Format("15:04"))
	}
	return s.asks
}

func (a *app) content() page {
	switch a.page {
	case "choice":
		return a.start()
	case "keys":
		return a.keys()
	case "open":
		s := a.steps[a.selected]
		script, output := a.script(s), a.printed(s, -1)
		title, right := a.outputTitle(s)
		if !a.airy {
			p := page{head: []line{join(words(bold, fmt.Sprintf("#%d, ", s.n)), s.result())}, title: s.scriptTitle(), body: script}
			if s.words != "" {
				p.head = append(p.head, field("You", normal, s.words, a.cols)...)
			}
			p.head = append(p.head, a.about(s, nil)...)
			if len(output) > 0 {
				p.body = append(append(p.body, row{a.top(normal, title, right), -1, false}), output...)
			}
			return p
		}
		p := page{head: append(a.gap(), a.about(s, s.result())...)}
		if s.words != "" {
			p.head = slices.Concat(p.head, a.box(dim, "You said", nil, a.text(normal, s.words)), a.gap())
		}
		add := func(l line) { p.body = append(p.body, row{l, -1, false}) }
		add(a.top(normal, s.scriptTitle(), nil))
		p.body = append(p.body, script...)
		add(a.low(dim, nil))
		if len(output) > 0 {
			for _, l := range a.gap() {
				add(l)
			}
			add(a.top(normal, title, right))
			p.body = append(p.body, output...)
			add(a.low(dim, nil))
		}
		return p
	}
	s := a.asked()
	if a.looks() {
		p := page{body: a.printed(s, a.at("question").cursor)}
		p.title, p.right = a.outputTitle(s)
		first, _, isMore := strings.Cut(s.command, "\n")
		command := shell(s.command)[0]
		if isMore {
			command = join(words(normal, first), words(dim, " ..."))
		}
		ended := fmt.Sprintf("Exit code %d after %d s", s.code, int(s.took.Seconds()))
		if a.airy {
			p.head = slices.Concat(a.gap(), a.about(s, words(normal, ended)), a.box(dim, s.scriptTitle(), nil, []line{clip(command, a.width())}), a.gap())
			return p
		}
		p.head = append(p.head, join(words(bold, fmt.Sprintf("#%d", s.n)), words(normal, "  "+ended+". The agent gets what you see here, if you send it.")))
		if asks := a.asks(); asks != "" {
			p.head = append(p.head, a.text(yellow, asks)...)
		}
		p.head = append(p.head, field("Agent", normal, s.why, a.cols)...)
		p.head = append(p.head, clip(join(words(dim, "Command  "), command), a.cols))
		return p
	}
	p := page{title: s.scriptTitle(), body: a.script(s)}
	if a.airy {
		p.head = append(a.gap(), a.about(s, words(dim, s.at.Format("15:04")))...)
		return p
	}
	if asks := a.asks(); asks != "" {
		p.head = a.text(normal, asks)
	}
	p.head = append(p.head, a.about(s, nil)...)
	return p
}

// start is what the user has to know before the first command.
func (a *app) start() page {
	var p page
	add := func(l line, of int) { p.body = append(p.body, row{l, of, false}) }
	for i, one := range []string{
		"Commands run as " + a.user + " on " + a.host + ", " + fmt.Sprint(int(a.limit.Seconds())) + " seconds each at most. The log is " + a.logTo + ".", "",
		"A second AI compares each command with what you asked, here and in the chat. It can be wrong. What you did not ask for needs your approval, unless you choose Full access.",
	} {
		for _, l := range a.text(normal, one) {
			add(l, i)
		}
	}
	if a.airy {
		p.head, p.title = a.gap(), "Before you start"
		return p
	}
	add(nil, 3)
	add(words(bold, "Permissions"), 4)
	for i, l := range a.toPermit() {
		add(l, 5+i)
	}
	return p
}

func (a *app) keys() page {
	var p page
	for i, one := range [][2]string{
		{"Up, Down", "look around, also with Page Up and Page Down"},
		{"Space, Enter", "the next page"},
		{"Home, End", "the start and the end. At a command, only as far as you read it"},
		{"Left, Right", "the command before or after, if you opened one"},
		{"Tab", "the next line with a !, which can hold a secret"},
		{"Esc", "back. At a question, it shows the list, and then the question again"},
		{"/word", "and Enter: search. Only / goes on"},
		{"Shift+Tab", "the next permissions, for the commands after this"},
		{"p", "in the list, while it waits: all permissions"},
		{"Ctrl-C", "ends the command that runs, or the chosen one if there are more"},
		{"Ctrl-L", "draws the screen again"},
		{},
		{"At a question, type this and press Enter:"},
		{"y, or yes", "runs it, and then you look at the output"},
		{"s", "runs it and sends the output, or sends the output that is there"},
		{"n, n and why", "refuses it"},
		{"h", "hides the chosen line of the output, or shows it again"},
		{"h word, h !", "hides each line with that word, or with a !"},
		{"h 2-9", "hides lines 2 to 9"},
		{"u", "undoes the last h"},
		{"x, x and why", "does not send the output"},
		{"q", "stops, if nothing runs or waits for you"},
		{},
		{"You asked", a.goal},
		{"The log is", a.logTo},
	} {
		name := fmt.Sprintf("%-14s", one[0])
		for _, l := range fold(words(normal, one[1]), a.width()-14) {
			p.body = append(p.body, row{join(words(bold, name), l), i, false})
			name = strings.Repeat(" ", 14)
		}
	}
	if a.airy {
		p.head, p.title = a.gap(), "Keys"
	}
	return p
}
