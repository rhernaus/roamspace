package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"sync"
	"syscall"
	"time"
)

// Bytes of output that are kept, shown and sent at most: from its start, and from its end, because an error is mostly there.
const (
	mostFirst = 20_000
	mostLast  = 30_000
)

// A command that runs, apart from this terminal.
type running struct {
	pid    int
	done   chan result
	mutex  sync.Mutex
	first  []byte
	last   []byte
	out    int    // Bytes between those, which are not kept
	how    string // Why it was ended, if it was
	byUser bool
}
type result struct {
	code   int
	output []byte
	gap    int // The line that says how much was left out, or -1
}

func run(command string, limit time.Duration) (*running, error) {
	from, to, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	bash := exec.Command("bash", "-c", command)
	bash.Stdout, bash.Stderr = to, to
	bash.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	err = bash.Start()
	to.Close()
	if err != nil {
		from.Close()
		return nil, err
	}
	r := &running{pid: bash.Process.Pid, done: make(chan result, 1)}
	read := make(chan struct{})
	go func() { // It reads on to the end, also if it cannot keep more, because the command would break off otherwise.
		defer close(read)
		part := make([]byte, 32_768)
		for {
			n, err := from.Read(part)
			r.mutex.Lock()
			fits := min(n, mostFirst-len(r.first))
			r.first, r.last = append(r.first, part[:fits]...), append(r.last, part[fits:n]...)
			if over := len(r.last) - mostLast; over > 0 {
				r.last, r.out = append(r.last[:0], r.last[over:]...), r.out+over
			}
			r.mutex.Unlock()
			if err != nil {
				return
			}
		}
	}()
	late := time.AfterFunc(limit, func() { r.end(fmt.Sprintf("it was ended after %d seconds", int(limit.Seconds())), false) })
	never := time.AfterFunc(limit+5*time.Second, r.kill)
	go func() {
		err := bash.Wait()
		late.Stop()
		never.Stop()
		r.kill() // All that it started and that still runs
		still := false
		select {
		case <-read:
		case <-time.After(3 * time.Second):
			still = true
		}
		from.Close()
		<-read // From here on it does not change anymore, also not by a program that got away.
		code := 0
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code = exit.ExitCode()
			if status, ok := exit.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				code = 128 + int(status.Signal())
			}
		}
		output, gap := r.kept()
		if still {
			output = append(output, "\n[relay: something that this started still runs. There can be more output]\n"...)
		}
		if r.how != "" {
			output = fmt.Appendf(output, "\n[relay: %s]\n", r.how)
			if !r.byUser {
				code = 124
			}
		}
		r.done <- result{code, output, gap}
	}()
	return r, nil
}

func (r *running) kill() { syscall.Kill(-r.pid, syscall.SIGKILL) }

// end asks it to stop. The second time, it has to.
func (r *running) end(how string, byUser bool) {
	r.mutex.Lock()
	again := r.how != ""
	if !again {
		r.how, r.byUser = how, byUser
	}
	r.mutex.Unlock()
	if again {
		r.kill()
	} else {
		syscall.Kill(-r.pid, syscall.SIGTERM)
	}
}

// soFar is what it said until now.
func (r *running) soFar() []byte {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	output, _ := r.kept()
	return output
}

// kept is the output, and which line of it says that something was left out there. Lines stay whole if they can, because half
// of one could be a password without its name.
func (r *running) kept() ([]byte, int) {
	first, last, end := r.first, r.last, ""
	if r.out == 0 {
		return slices.Concat(first, last), -1
	}
	if at := bytes.LastIndexByte(first, '\n'); at >= 0 {
		first = first[:at+1]
	} else {
		end = "\n"
	}
	last = last[bytes.IndexByte(last[:len(last)-1], '\n')+1:]
	out := r.out + len(r.first) - len(first) + len(r.last) - len(last)
	note := fmt.Sprintf("%s[relay: %d bytes were left out here]\n", end, out)
	return slices.Concat(first, []byte(note), last), bytes.Count(first, []byte("\n")) + len(end)
}
