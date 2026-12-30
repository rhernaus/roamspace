package main

import (
	"bytes"
	"fmt"
	"os"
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

type app struct {
	*wire
	screen
	user, host, goal, logTo string
	until                   time.Time
	limit                   time.Duration
	mode                    int // Which permissions: 1 Supervised, 2 Auto, 3 Full access. See permissions
	n                       int // The number of the next command, or of the one that is not answered yet
	steps                   []*step
	phase                   string // waits, asks, runs, looks or sends
	since                   time.Time
	mail                    chan mail
	next                    time.Time // When to look for a message again
	sent, sending           []byte    // The last answer, and the one that is on its way
	record                  string    // For the log, once that is there
	status                  <-chan string
	tries                   int
	again                   time.Time
	silent                  string // What the storage said, while it does not answer
	bell                    bool
	over                    *ending
	quiet                   bool // Whether the agent already knows that this ends
	view
}

// now is the command that is not answered yet.
func (a *app) now() *step { return a.steps[len(a.steps)-1] }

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
		if a.phase == "looks" {
			ran = fmt.Sprintf(" The command did run, with exit code %d.", a.now().code)
		}
		a.stop(fmt.Sprintf("The log cannot be written: %v.%s Stopped. For another place: export RELAY_LOG=<file>", err, ran), 1)
	}
}

func (a *app) enter(phase string) { a.phase, a.since = phase, time.Now() }

func (a *app) loop(typed <-chan string, resized, gone <-chan os.Signal) int {
	defer func() { // A mistake in this program must not leave the terminal as it is, or the command running.
		if wrong := recover(); wrong != nil {
			a.screen.close()
			if a.phase == "runs" {
				a.now().running.kill()
			}
			panic(wrong)
		}
	}()
	a.enter("waits")
	a.mail = make(chan mail, 1)
	for a.over == nil {
		a.show()
		mails := a.mail
		var done <-chan result
		wait := time.Second
		if a.phase == "runs" {
			done, wait = a.now().running.done, 200*time.Millisecond
		}
		// While the user chooses, no command starts, and no output goes: they can pass Full access on their way.
		if !a.settle() {
			mails, done = nil, nil
		} else if a.phase == "waits" {
			if !time.Now().Before(a.until) {
				a.stop("The time of this session is over.", 0)
				break
			}
			if !a.next.After(time.Now()) {
				a.next = time.Now().Add(time.Hour)
				go func() {
					status, message := web(a.in, nil, 30)
					a.mail <- mail{status, message}
				}()
			}
		}
		if a.phase == "sends" && a.status == nil && !a.again.After(time.Now()) {
			a.status = a.put(a.sending, 30)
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
			a.next = time.Now().Add(2 * time.Second)
			a.receive(got)
		case one := <-done:
			a.ran(one)
		case status := <-a.status:
			a.status = nil
			a.arrived(status)
		case <-tick:
		}
	}
	return a.leave()
}

// receive looks at what is in the bucket. That can still be the message before.
func (a *app) receive(got mail) {
	if got.status == "404" {
		a.quiet = true
		a.stop("The session was ended at home.", 0)
		return
	}
	a.silent = ""
	if got.status != "200" {
		a.silent = got.status
		return
	}
	text, err := a.unpack("in", a.n, got.message)
	if err == errOther {
		return
	}
	if err != nil {
		a.stop("This message is not from your workspace, or someone changed it. Stopped.", 1)
		return
	}
	// Only what roamspace itself sends.
	parts := strings.SplitN(strings.TrimSuffix(text, "\n"), "\n", 7)
	if len(parts) == 7 {
		asked, isAsked := isTime(parts[1])
		s := &step{n: a.n, at: time.Now(), asked: asked, risk: parts[2], fits: parts[3], reason: parts[4], why: parts[5], command: parts[6]}
		if parts[0] == "command" && isAsked && isOne(s.risk, "low medium high unknown") && isOne(s.fits, "yes no unsure unknown") &&
			isPlain(s.reason) && isPlain(s.why) && isCommand(s.command) {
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
	s.state = "asks"
	a.enter("asks")
	a.question("asks-run")
}

// question makes the user look. The agent tells them in the chat, if they do not answer soon.
func (a *app) question(what string) {
	a.bell = true
	a.put(a.pack(a.n, what, nil), 5) // One try, because nothing depends on it.
	a.attend()
}

func (a *app) run(s *step) {
	if !time.Now().Before(a.until) {
		a.note(s.about()+" Not run, because the time was over:", s.command)
		a.stop("The time of this session is over, so it did not run.", 1)
		return
	}
	if s.fits != "yes" || !s.auto { // So the agent does not ask the user for something that already runs.
		a.put(a.pack(a.n, "runs", nil), 5)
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
	a.enter("runs")
	a.follow()
}

func (a *app) ran(got result) {
	s := a.now()
	byUser := s.running.byUser
	s.running, s.code, s.output, s.took = nil, got.code, got.output, time.Since(s.since)
	s.hidden, s.marked, s.state = map[int]bool{}, map[int]bool{}, "looks"
	for n, l := range s.lines() {
		if secrets.Match(l) {
			s.marked[n] = true
		}
	}
	if s.auto { // The user can have changed the permissions while it ran.
		s.look = a.mode == 1 || a.mode == 2 && (s.fits != "yes" || len(s.marked) > 0)
	}
	a.enter("looks")
	a.note(fmt.Sprintf("#%d ended with exit code %d after %d seconds.", s.n, s.code, int(s.took.Seconds())), "")
	if byUser {
		s.look = true
		if a.mode > 1 {
			a.mode = 1
			a.say("You ended it, so the permissions are Supervised again. Shift+Tab changes that.")
		}
	}
	switch {
	case a.over != nil:
	case len(s.output) == 0:
		a.note(fmt.Sprintf("#%d had no output.", s.n), "")
		a.answer("sent", nil)
	case !s.look:
		a.answer("sent", s.output)
		a.record = fmt.Sprintf("#%d output went to the agent without a look, %d bytes.", s.n, len(s.output))
	default:
		a.question("asks-send")
	}
}

// answer sends what became of the command. It tries until it is there.
func (a *app) answer(state string, output []byte) {
	s := a.now()
	s.state = state
	by := "you"
	if s.auto {
		by = "auto"
	}
	what := map[string]string{"sent": fmt.Sprintf("ran %d %s", s.code, by), "kept": fmt.Sprintf("withheld %d %s", s.code, by), "refused": "refused"}[state]
	a.sending, a.tries, a.again = a.pack(a.n, what, output), 0, time.Time{}
	a.enter("sends")
	a.follow()
}
func (a *app) arrived(status string) {
	if status == "200" {
		a.silent, a.sent, a.sending, a.next = "", a.sending, nil, time.Time{}
		a.n++
		a.enter("waits")
		if a.record != "" {
			a.note(a.record, "")
			a.record = ""
		}
		return
	}
	a.silent, a.again = status, time.Now().Add(5*time.Second)
	if a.tries++; a.tries == 60 {
		a.quiet = true
		a.stop("It is not sure that this arrived. Tell your agent what happened. Stopped.", 1)
	}
}

// leave tells the agent that this ends, however it ends, unless the storage is away.
func (a *app) leave() int {
	switch a.phase {
	case "runs":
		a.now().running.kill()
		a.sent, a.n = a.pack(a.n, "unknown", nil), a.n+1
	case "looks":
		s := a.now()
		by := "you"
		if s.auto {
			by = "auto"
		}
		a.sent, a.n = a.pack(a.n, fmt.Sprintf("withheld %d %s", s.code, by), nil), a.n+1
	case "sends":
		a.sent, a.n = a.sending, a.n+1
	}
	a.screen.close()
	fmt.Fprintln(os.Stderr)
	for _, l := range fold(words(normal, a.over.text+" The log is "+a.logTo+"."), max(40, a.cols)) {
		fmt.Fprintln(os.Stderr, l)
	}
	if !a.quiet {
		// The agent may not have read the last answer yet, so that goes along.
		if status := <-a.put(append(a.pack(a.n, "bye", nil), a.sent...), 5); status != "200" {
			fmt.Fprintf(os.Stderr, "The storage does not answer (%s), so your agent does not know that this ended.\n", status)
		}
	}
	a.note("Session ended. "+a.over.text, "")
	return a.over.code
}
