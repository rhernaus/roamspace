package main

import (
	"bytes"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"time"
)

// step is one command that the agent asked for, with all that became of it.
type step struct {
	n                                int
	at, asked                        time.Time
	command, why, risk, fits, reason string
	asks                             string // Why it needs approval, if the user chose that some do not
	late                             bool   // It would run by itself, but took too long to get here
	auto, look                       bool
	state                            string // asks, runs, looks, sent, kept or refused
	since                            time.Time
	running                          *running
	code                             int
	took                             time.Duration
	output                           []byte
	hidden, hiddenBefore             map[int]bool
	marked                           map[int]bool
	words                            string // What the user said about it
	record                           string // For the log, once the service at home can read the answer
	arrived                          bool   // Whether it can
}

func (s *step) about() string {
	return fmt.Sprintf("#%d risk=%s fits=%s %s", s.n, s.risk, s.fits, s.reason)
}
func (s *step) isHigh() bool { return s.risk == "high" || s.risk == "unknown" }

// isOld: what the user wants can have changed since then. It can also become old while the question is there.
func (s *step) isOld(most time.Duration) bool { return time.Since(s.asked).Abs() > most }
func (s *step) needsYes() bool                { return s.isHigh() || s.isOld(15*time.Minute) }

// lines are those of the output, without what comes after the last line break.
func (s *step) lines() [][]byte {
	output := s.output
	if s.running != nil {
		output = s.running.soFar()
	}
	if len(output) == 0 {
		return nil
	}
	return bytes.Split(bytes.TrimSuffix(output, []byte("\n")), []byte("\n"))
}

const hiddenLine = "[relay: the user hid this line]"

// toSend is exactly what the agent gets.
func (s *step) toSend() []byte {
	if len(s.hidden) == 0 {
		return s.output
	}
	lines := s.lines()
	for n := range lines {
		if s.hidden[n] {
			lines[n] = []byte(hiddenLine)
		}
	}
	all := bytes.Join(lines, []byte("\n"))
	if bytes.HasSuffix(s.output, []byte("\n")) {
		all = append(all, '\n')
	}
	return all
}

type mail struct {
	status  string
	message []byte
}
type ending struct {
	text string
	code int
}

// ended is a command that is over.
type ended struct {
	*step
	result
}

// app runs several commands at once. The service at home says how many, by what it sends. The user gets one question at a time.
type app struct {
	*wire
	screen
	user, host, goal, logTo string
	until                   time.Time
	limit                   time.Duration
	mode                    int // Which permissions: 1 Supervised, 2 Auto, 3 Full access. See permissions
	n                       int // The number of the next command
	steps                   []*step
	queue                   []*step   // Those that wait for the user. The first is on the screen, until they answer it
	since                   time.Time // Since when it waits for the agent
	mail                    chan mail
	ends                    chan ended
	next                    time.Time      // When to look for a message again
	isReading               bool           // Whether it looks now
	answers                 map[int][]byte // What the service at home may not have read yet, for each command. All of it goes in one object
	isNew                   bool           // Whether some of it was not sent yet
	sending                 []*step        // The commands whose end is on its way
	status                  <-chan string
	tries                   int
	again                   time.Time
	unread, unwritten       string // What the storage said to the last read and write, if that failed
	bell                    bool
	over                    *ending
	quiet                   bool // Whether the agent already knows that this ends
	view
}

// asked is the command that the user has to answer about now, or nil.
func (a *app) asked() *step {
	if len(a.queue) == 0 {
		return nil
	}
	return a.queue[0]
}

// looks is whether that is about its output.
func (a *app) looks() bool { return len(a.queue) > 0 && a.queue[0].state == "looks" }

// those are the commands in this state.
func (a *app) those(state string) (all []*step) {
	for _, s := range a.steps {
		if s.state == state {
			all = append(all, s)
		}
	}
	return all
}

// unsent are those that are over, without the service at home knowing it.
func (a *app) unsent() (all []*step) {
	for _, s := range a.steps {
		if !s.arrived && isOne(s.state, "sent kept refused") {
			all = append(all, s)
		}
	}
	return all
}
func (a *app) isIdle() bool {
	return len(a.queue) == 0 && len(a.those("runs")) == 0 && len(a.unsent()) == 0
}
func name(all []*step) string {
	var names []string
	for _, s := range all {
		names = append(names, fmt.Sprintf("#%d", s.n))
	}
	return strings.Join(names, ", ")
}

func (a *app) stop(text string, code int) {
	if a.over == nil {
		a.over = &ending{text, code}
	}
}

// note writes to the log. Each line of the command has a mark, so that none looks like another note.
func (a *app) note(what, command string) {
	text := time.Now().Format(time.DateTime) + " " + what + "\n"
	if command != "" {
		text += "    | " + strings.ReplaceAll(command, "\n", "\n    | ") + "\n"
	}
	file, err := os.OpenFile(a.logTo, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err == nil {
		_, err = file.WriteString(text)
		file.Close()
	}
	if err != nil {
		ran := ""
		for _, s := range a.those("looks") {
			ran += fmt.Sprintf(" #%d did run, with exit code %d.", s.n, s.code)
		}
		a.stop(fmt.Sprintf("The log cannot be written: %v.%s Stopped. For another place: export RELAY_LOG=<file>", err, ran), 1)
	}
}

func (a *app) loop(typed <-chan string, resized, gone <-chan os.Signal) int {
	defer func() { // A mistake in this program must not leave the terminal as it is, or a command running.
		if wrong := recover(); wrong != nil {
			a.screen.close()
			for _, s := range a.those("runs") {
				s.running.kill()
			}
			panic(wrong)
		}
	}()
	a.since, a.mail, a.ends = time.Now(), make(chan mail, 1), make(chan ended)
	for a.over == nil {
		a.show()
		mails, ends := a.mail, a.ends
		wait := time.Second
		if len(a.those("runs")) > 0 {
			wait = 200 * time.Millisecond
		}
		// While the user chooses, no command starts, and no output goes: they can pass Full access on their way.
		if !a.settle() {
			mails, ends = nil, nil
		} else if a.isIdle() && !time.Now().Before(a.until) {
			a.stop("The time of this session is over.", 0)
			break
		} else if !a.isReading && !a.next.After(time.Now()) && time.Now().Before(a.until) {
			a.isReading = true
			go func() {
				status, message := web(a.in, nil, 30)
				a.mail <- mail{status, message}
			}()
		}
		if a.isNew && a.status == nil && !a.again.After(time.Now()) {
			a.isNew, a.sending = false, a.unsent()
			a.status = a.put(a.all(), 30)
		}
		tick := time.After(wait)
		select {
		case key, ok := <-typed:
			if !ok {
				a.stop("The terminal is gone.", 1)
				break
			}
			a.press(key)
		case <-gone:
			a.stop("The terminal is gone.", 1)
		case <-resized:
			a.measure()
		case got := <-mails:
			a.isReading, a.next = false, time.Now().Add(2*time.Second)
			a.receive(got)
		case one := <-ends:
			a.ran(one.step, one.result)
		case status := <-a.status:
			a.status = nil
			a.wrote(status)
		case <-tick:
		}
	}
	return a.leave()
}

// receive looks at what is in the bucket: all commands that have no answer yet, as far as the service at home knew then.
func (a *app) receive(got mail) {
	if got.status == "404" {
		if runs := a.those("runs"); len(runs) > 0 { // Half a command can be worse than one of which nobody hears.
			a.say("The session was ended at home. This stops once " + name(runs) + " ended.")
			return
		}
		a.quiet = true
		a.stop("The session was ended at home.", 0)
		return
	}
	a.unread = ""
	if got.status != "200" {
		a.unread = got.status
		return
	}
	for a.over == nil {
		text, err := a.unpack("in", a.n, got.message)
		if err == errOther {
			return
		}
		if err != nil {
			a.stop("This message is not from your workspace, or someone changed it. Stopped.", 1)
			return
		}
		// What is not in there anymore was answered, and the service at home has that. An older message cannot say so: it does
		// not have this command.
		there := numbers(got.message)
		maps.DeleteFunc(a.answers, func(n int, _ []byte) bool { return n < a.n && !there[n] })
		a.open(text)
	}
}

// open starts what the next message asks for.
func (a *app) open(text string) {
	// Only what roamspace itself sends.
	parts := strings.SplitN(strings.TrimSuffix(text, "\n"), "\n", 7)
	if len(parts) == 7 {
		asked, isAsked := isTime(parts[1])
		s := &step{n: a.n, at: time.Now(), asked: asked, risk: parts[2], fits: parts[3], reason: parts[4], why: parts[5], command: parts[6]}
		if parts[0] == "command" && isAsked && isOne(s.risk, "low medium high unknown") && isOne(s.fits, "yes no unsure unknown") &&
			isPlain(s.reason) && isPlain(s.why) && isCommand(s.command) {
			a.n++
			a.take(s)
			return
		}
	}
	a.note("Stopped at a message that roamspace does not make.", "")
	a.stop("This message is not from roamspace itself. Something may have changed it at home. Stopped.", 1)
}
func isOne(text, of string) bool {
	return text != "" && !strings.Contains(text, " ") && strings.Contains(" "+of+" ", " "+text+" ")
}

func (a *app) take(s *step) {
	a.steps = append(a.steps, s)
	s.look = true
	switch {
	case a.mode == 3:
		s.auto = !s.isOld(15 * time.Minute) // By then, the agent may have heard that it did not run.
		s.late = !s.auto
	case a.mode == 2 && s.fits == "yes":
		s.auto = !s.isOld(2 * time.Minute)
		s.late = !s.auto
	case a.mode == 2:
		s.asks = "This needs your approval, because it may not be what you asked for."
	}
	if s.auto {
		a.run(s)
		return
	}
	a.question(s, "asks")
}

// question makes the user look, once they answered those before it. The agent tells them in the chat, if they do not answer soon.
func (a *app) question(s *step, state string) {
	s.state, s.since = state, time.Now()
	a.tell(s.n, map[string]string{"asks": "asks-run", "looks": "asks-send"}[state], nil)
	a.queue, a.bell = append(a.queue, s), true
	if len(a.queue) == 1 {
		delete(a.pages, "question")
	}
	a.attend()
}

// tell is for the service at home: what became of this command until now.
func (a *app) tell(n int, what string, output []byte) {
	a.answers[n], a.isNew = a.pack(n, what, output), true
}
func (a *app) all() (message []byte) {
	for _, n := range slices.Sorted(maps.Keys(a.answers)) {
		message = append(message, a.answers[n]...)
	}
	return message
}

func (a *app) run(s *step) {
	if !time.Now().Before(a.until) {
		a.note(s.about()+" Not run, because the time was over:", s.command)
		a.stop("The time of this session is over, so it did not run.", 1)
		return
	}
	if s.fits != "yes" || !s.auto { // So the agent does not ask the user for something that already runs.
		a.tell(s.n, "runs", nil)
	}
	if s.auto {
		a.note(s.about()+" Runs by itself:", s.command)
	} else {
		a.note(s.about()+" You allowed it:", s.command)
	}
	if a.over != nil {
		return
	}
	one, err := run(s.command, a.limit)
	if err != nil {
		a.stop("Nothing ran: "+err.Error()+". Stopped.", 1)
		return
	}
	s.running, s.state, s.since = one, "runs", time.Now()
	go func() { a.ends <- ended{s, <-one.done} }()
	a.follow()
}

func (a *app) ran(s *step, got result) {
	byUser := s.running.byUser
	s.running, s.code, s.output, s.took = nil, got.code, got.output, time.Since(s.since)
	s.hidden, s.marked, s.state = map[int]bool{}, marks(s.lines(), got.gap), "looks"
	if s.auto { // The user can have changed the permissions while it ran.
		s.look = a.mode == 1 || a.mode == 2 && (s.fits != "yes" || len(s.marked) > 0)
	}
	a.note(fmt.Sprintf("#%d ended with exit code %d after %d seconds.", s.n, s.code, int(s.took.Seconds())), "")
	if byUser {
		s.look, a.broke = true, time.Now()
		if a.mode > 1 {
			a.mode = 1
			a.say("You ended it, so the permissions are Supervised again. Shift+Tab changes that.")
		}
	}
	switch {
	case a.over != nil:
	case len(s.output) == 0:
		a.note(fmt.Sprintf("#%d had no output.", s.n), "")
		a.answer(s, "sent", nil)
	case !s.look:
		a.answer(s, "sent", s.output)
		s.record = fmt.Sprintf("#%d output went to the agent without a look, %d bytes.", s.n, len(s.output))
	default:
		a.question(s, "looks")
	}
}

// answer sends what became of the command. It tries until it is there.
func (a *app) answer(s *step, state string, output []byte) {
	s.state, a.since = state, time.Now()
	what := map[string]string{"sent": "ran " + s.ending(), "kept": "withheld " + s.ending(), "refused": "refused"}[state]
	a.tell(s.n, what, output)
	a.follow()
}

// ending is the exit code, and who allowed the command.
func (s *step) ending() string {
	if s.auto {
		return fmt.Sprintf("%d auto", s.code)
	}
	return fmt.Sprintf("%d you", s.code)
}

// answered goes on with the next question, if there is one.
func (a *app) answered() {
	a.queue = a.queue[1:]
	delete(a.pages, "question")
	if len(a.queue) > 0 {
		a.ask()
		return
	}
	a.turn("list")
	a.follow()
	a.ignore = time.Now().Add(300 * time.Millisecond)
}

func (a *app) wrote(status string) {
	if status == "200" {
		a.unwritten, a.tries, a.next = "", 0, time.Time{}
		for _, s := range a.sending {
			s.arrived = true
			if s.record != "" {
				a.note(s.record, "")
			}
		}
		if a.isIdle() {
			a.since = time.Now()
		}
		return
	}
	a.unwritten, a.isNew, a.again = status, true, time.Now().Add(5*time.Second)
	if a.tries++; a.tries >= 60 && len(a.sending) > 0 && len(a.those("runs")) == 0 {
		a.quiet = true
		a.stop("It is not sure that "+name(a.sending)+" arrived. Tell your agent what happened. Stopped.", 1)
	}
}

// leave tells the agent that this ends, however it ends, unless the storage is away.
func (a *app) leave() int {
	for _, s := range a.steps {
		switch s.state {
		case "", "asks": // It did not run.
			a.tell(s.n, "bye", nil)
		case "runs":
			s.running.kill()
			a.tell(s.n, "unknown", nil)
		case "looks":
			a.tell(s.n, "withheld "+s.ending(), nil)
		}
	}
	a.tell(a.n, "bye", nil)
	a.screen.close()
	fmt.Fprintln(os.Stderr)
	for _, l := range fold(words(normal, a.over.text+" The log is "+a.logTo+"."), max(40, a.cols)) {
		fmt.Fprintln(os.Stderr, l)
	}
	if !a.quiet {
		// The agent may not have read the last answers yet, so those go along.
		if status := <-a.put(a.all(), 5); status != "200" {
			fmt.Fprintf(os.Stderr, "The storage does not answer (%s), so your agent does not know that this ended.\n", status)
		}
	}
	a.note("Session ended. "+a.over.text, "")
	return a.over.code
}
