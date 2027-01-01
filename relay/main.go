// relay lets an agent in a roamspace workspace ask for commands on this machine, which it cannot reach itself. They come
// through a storage bucket. You see each one here. You choose whether it asks you about all of them, or only about
// those that you did not ask for, and the same for what they print. See https://github.com/rhernaus/roamspace
//
// Usage: paste the line that `roamspace relay` shows. It ends with: ./roamspace-relay '<link>'
// Behind a web proxy, first: export https_proxy=http://proxy:3128
// Needs: bash and curl. No rights of an administrator.
package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/term"
)

const format = "4" // Of the messages. src/relay.ts has the same one.

func stop(text string, code int) {
	fmt.Fprintf(os.Stderr, "\n%s\n", text)
	os.Exit(code)
}

// ask reads a line before the full screen is there. One byte at a time, because what comes after it is for the screen.
func ask(question string) string {
	fmt.Print(question)
	var typed []byte
	for one := make([]byte, 1); ; {
		if n, err := os.Stdin.Read(one); err != nil || n == 0 {
			stop("The terminal is gone.", 1)
		}
		if one[0] == '\n' {
			return string(typed)
		}
		typed = append(typed, one[0])
	}
}

// isPlain is for text that is shown as it is: nothing hidden, and not too much to read.
func isPlain(text string) bool { return regexp.MustCompile(`^[ -~]{1,300}$`).MatchString(text) }
func isCommand(text string) bool {
	return len(text) <= 16_000 && strings.TrimSpace(text) != "" && regexp.MustCompile(`^[\n -~]+$`).MatchString(text)
}
func isTime(text string) (time.Time, bool) {
	number, err := strconv.ParseInt(text, 10, 64)
	return time.Unix(number, 0), err == nil && regexp.MustCompile(`^[1-9][0-9]{9}$`).MatchString(text)
}

func main() {
	link := ""
	if len(os.Args) == 2 {
		link = os.Args[1]
	}
	parts := strings.SplitN(link, "/", 4)
	name := regexp.MustCompile(`/relay/([0-9a-f]{16})/start\?`).FindStringSubmatch(link)
	if len(parts) < 4 || name == nil || !isLink(link, strings.Join(parts[:3], "/")) {
		stop("Run the whole line that `roamspace relay` showed. It ends with a link between quotes.", 1)
	}
	if !term.IsTerminal(0) || !term.IsTerminal(1) {
		stop("Run this in a terminal.", 1)
	}
	server := strings.Join(parts[:3], "/")
	limit := 120
	if set := os.Getenv("RELAY_LIMIT"); set != "" {
		var err error
		if limit, err = strconv.Atoi(set); err != nil || limit < 1 {
			stop("RELAY_LIMIT has to be a number of seconds, such as 600.", 1)
		}
	}
	fmt.Printf("This connects only to %s.\n", server)

	// The link gives a message that only the code opens. It holds two links that work for a few hours, what the user asked
	// for, and a key. With that key both sides make a new secret, so after this the code and the link are worth nothing.
	status, message := web(link, nil, 30)
	switch status {
	case "200":
	case "403", "404":
		stop("This line was used before, or it is too old. For a new one, run `roamspace relay` again.", 1)
	default:
		stop("The storage cannot be reached ("+status+").", 1)
	}
	w := &wire{id: name[1], jobs: make(chan job, 16)}
	var told []string
	for {
		typed := regexp.MustCompile(`[^A-Z]`).ReplaceAllString(strings.ToUpper(ask("Code: ")), "")
		if regexp.MustCompile(`^[ABCDEFGHJKMNPRSTVWXYZ]{10}$`).MatchString(typed) {
			w.secret = secretOf(typed, w.id)
			if text, err := w.unpack("start", 0, message); err == nil {
				told = append(strings.Split(text, "\n"), make([]string, 7)...)
				break
			}
		}
		fmt.Println("That is not the code. It has 10 letters, such as ABCDE-FGHJK.")
	}
	if told[0] != format {
		stop("This program is from another version of roamspace. Run the whole line that `roamspace relay` showed.", 1)
	}
	until, isUntil := isTime(told[1])
	join, isJoin := isTime(told[2])
	goal := told[5]
	w.in, w.out = told[3], told[4]
	mine, secret, err := exchange(w.id, told[6])
	if !isUntil || !isJoin || err != nil || !isLink(w.in, server) || !isLink(w.out, server) || !isPlain(goal) {
		stop("This message is not from roamspace itself. Stopped.", 1)
	}
	if !time.Now().Before(join) {
		stop("This code is too old, or the clock here ("+time.Now().Format(time.DateTime)+") is wrong.", 1)
	}
	if status, first := web(w.in, nil, 30); status != "200" || !strings.HasPrefix(string(first), "0") {
		stop("The storage cannot be reached ("+status+"), or this code was used before. For a new one, run `roamspace relay` again.", 1)
	}
	me, err := exec.Command("id", "-un").Output()
	host, errHost := os.Hostname()
	if err != nil || errHost != nil {
		stop("This machine does not say who you are, or what its name is. Stopped.", 1)
	}
	user := strings.TrimSpace(string(me))
	go w.work()
	hello := w.pack(0, "hello", fmt.Appendf(nil, "%s\n%s\n%s\n%d\n", mine, user, host, limit))
	for tries := 1; ; tries++ {
		status := <-w.put(hello, 30)
		if status == "200" {
			break
		}
		if tries == 60 {
			stop("It is not sure that this arrived. Run `roamspace relay` again.", 1)
		}
		fmt.Printf("It cannot be sent now (%s). Trying again. Ctrl-C stops.\n", status)
		time.Sleep(5 * time.Second)
	}
	w.secret = secret

	home, _ := os.UserHomeDir()
	a := &app{
		wire: w, user: user, host: host, goal: goal, until: until, limit: time.Duration(limit) * time.Second,
		logTo: firstOf(os.Getenv("RELAY_LOG"), filepath.Join(home, "relay.log")), n: 1,
		answers: map[int][]byte{0: hello}, // If the user stops at once, the service at home may not have read it yet.
		view:    view{page: "choice", picked: 1, touched: time.Now(), follows: true},
	}
	gone := make(chan os.Signal, 4)
	signal.Notify(gone, syscall.SIGHUP, syscall.SIGTERM, syscall.SIGINT)
	resized := make(chan os.Signal, 1)
	signal.Notify(resized, syscall.SIGWINCH)
	a.note("Session started, as "+user+" on "+host+". You asked: "+goal, "")
	if a.over == nil {
		if err := a.screen.open(); err != nil {
			a.stop("The terminal cannot be used: "+err.Error(), 1)
		}
	}
	os.Exit(a.loop(keys(os.Stdin), resized, gone))
}
