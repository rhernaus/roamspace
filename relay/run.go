package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

const most = 50_000 // Bytes of output that are kept, shown and sent at most.

// A command that runs, apart from this terminal.
type running struct {
	pid    int
	done   chan result
	mutex  sync.Mutex
	kept   []byte
	more   int    // Bytes that came after those
	how    string // Why it was ended, if it was
	byUser bool
}
type result struct {
	code   int
	output []byte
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
			fits := min(n, most-len(r.kept))
			r.kept, r.more = append(r.kept, part[:fits]...), r.more+n-fits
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
		output := r.kept
		if r.more > 0 {
			output = fmt.Appendf(output, "\n[relay: cut off here, %d more bytes]\n", r.more)
		}
		if still {
			output = append(output, "\n[relay: something that this started still runs. There can be more output]\n"...)
		}
		if r.how != "" {
			output = fmt.Appendf(output, "\n[relay: %s]\n", r.how)
			if !r.byUser {
				code = 124
			}
		}
		r.done <- result{code, output}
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
	return append([]byte(nil), r.kept...)
}
