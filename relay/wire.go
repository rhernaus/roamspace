package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

// Messages go through two links of a storage bucket: one to read the commands, and one to write the answers. Each message is
// `<number> <hmac>`, and then a line with the encrypted text. The other side is src/relay.ts.
type wire struct {
	id, secret, in, out string
	jobs                chan job
}
type job struct {
	message []byte
	seconds int
	done    chan string
}

const stretch = 1_000_000 // Slow on purpose, so that nobody can try many codes on a copy of the message.

var errOther, errForged = errors.New("another number"), errors.New("a wrong signature")

func key(password, salt []byte, rounds, length int) []byte {
	made, err := pbkdf2.Key(sha256.New, string(password), salt, rounds, length)
	if err != nil {
		panic(err)
	}
	return made
}

// secretOf makes the first secret, from the code that the user types.
func secretOf(code, id string) string {
	salt, _ := hex.DecodeString(id)
	return hex.EncodeToString(key([]byte(code), salt, stretch, 32))
}

func (w *wire) mac(side string, n int, body string) string {
	own := sha256.Sum256([]byte("mac-" + w.secret))
	made := hmac.New(sha256.New, own[:])
	fmt.Fprintf(made, "%s|%s|%d|%s", w.id, side, n, body)
	return hex.EncodeToString(made.Sum(nil))
}

// cbc is what `openssl enc -aes-256-cbc -pbkdf2 -iter 10000 -md sha256` does.
func (w *wire) cbc(salt []byte) (cipher.Block, []byte) {
	both := key([]byte("enc-"+w.secret), salt, 10_000, 48)
	block, err := aes.NewCipher(both[:32])
	if err != nil {
		panic(err)
	}
	return block, both[32:]
}

func (w *wire) pack(n int, what string, output []byte) []byte {
	text := append([]byte(what+"\n"), output...)
	fill := aes.BlockSize - len(text)%aes.BlockSize
	text = append(text, bytes.Repeat([]byte{byte(fill)}, fill)...)
	salt := make([]byte, 8)
	rand.Read(salt)
	block, iv := w.cbc(salt)
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(text, text)
	body := base64.StdEncoding.EncodeToString(append(append([]byte("Salted__"), salt...), text...))
	return fmt.Appendf(nil, "%d %s\n%s\n", n, w.mac("out", n, body), body)
}

// numbers are those of the messages in an object, which can have several after each other.
func numbers(message []byte) map[int]bool {
	all := map[int]bool{}
	for i, l := range strings.Split(string(message), "\n") {
		first, _, _ := strings.Cut(l, " ")
		if n, err := strconv.Atoi(first); err == nil && i%2 == 0 {
			all[n] = true
		}
	}
	return all
}

// unpack opens the one with this number.
func (w *wire) unpack(side string, n int, message []byte) (string, error) {
	lines := append(strings.Split(string(message), "\n"), "")
	mac, body := "", ""
	for i := 0; i+1 < len(lines) && mac == ""; i += 2 {
		if rest, ok := strings.CutPrefix(lines[i], fmt.Sprint(n, " ")); ok {
			mac, body = rest, lines[i+1]
		}
	}
	if mac == "" {
		return "", errOther
	}
	if !hmac.Equal([]byte(mac), []byte(w.mac(side, n, body))) {
		return "", errForged
	}
	data, err := base64.StdEncoding.DecodeString(body)
	if err != nil || len(data) < 32 || len(data)%aes.BlockSize != 0 {
		return "", errForged
	}
	block, iv := w.cbc(data[8:16])
	text := data[16:]
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(text, text)
	fill := int(text[len(text)-1])
	if fill < 1 || fill > aes.BlockSize {
		return "", errForged
	}
	return string(text[:len(text)-fill]), nil
}

// A public key of P-256 is always these bytes, and then the point.
var before, _ = hex.DecodeString("3059301306072a8648ce3d020106082a8648ce3d030107034200")

// exchange makes the secret for all other messages with the key of the other side. After it, the code is worth nothing.
func exchange(id, theirs string) (mine, secret string, err error) {
	data, err := base64.StdEncoding.DecodeString(theirs)
	if err != nil || !bytes.HasPrefix(data, before) {
		return "", "", errors.New("no key")
	}
	other, err := ecdh.P256().NewPublicKey(data[len(before):])
	if err != nil {
		return "", "", err
	}
	own, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return "", "", err
	}
	shared, err := own.ECDH(other)
	if err != nil {
		return "", "", err
	}
	mine = base64.StdEncoding.EncodeToString(append(bytes.Clone(before), own.PublicKey().Bytes()...))
	sum := sha256.Sum256(append(shared, id+"|"+theirs+"|"+mine...))
	return mine, hex.EncodeToString(sum[:]), nil
}

// isLink is about how it looks. Every link has to be on the one server that the user saw.
func isLink(link, server string) bool {
	return regexp.MustCompile(`^https://[A-Za-z0-9.:-]+/[A-Za-z0-9._~%/?=&-]+$`).MatchString(link) && strings.HasPrefix(link, server+"/")
}

// web reads a link, or writes a message to it. The status is 000 if anything went wrong. It uses curl, because that knows the
// proxy and the certificates of this machine: it got this program here too.
func web(link string, message []byte, seconds int) (string, []byte) {
	config, give, err := os.Pipe() // Others can see the arguments of a program, and a link is a key.
	if err != nil {
		return "000", nil
	}
	defer config.Close()
	args := []string{"-sS", "--max-time", fmt.Sprint(seconds), "--max-filesize", "200000", "--proto", "=https", "-w", "%{http_code}", "-K", "/dev/fd/3"}
	if message != nil {
		args = append(args, "-X", "PUT", "-H", "content-type:", "--data-binary", "@-")
	} else {
		args = append(args, "-H", "Cache-Control: no-cache")
	}
	curl := exec.Command("curl", args...)
	curl.Stdin, curl.ExtraFiles = bytes.NewReader(message), []*os.File{config}
	// So that it can still say goodbye when the terminal goes away.
	curl.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	fmt.Fprintf(give, "url = \"%s\"\n", link)
	give.Close()
	reply, err := curl.Output()
	if err != nil || len(reply) < 3 {
		return "000", nil
	}
	return string(reply[len(reply)-3:]), reply[:len(reply)-3]
}

// put writes one message after the other, so that an old one never comes last. It gives the status when it is done.
func (w *wire) put(message []byte, seconds int) <-chan string {
	done := make(chan string, 1)
	w.jobs <- job{message, seconds, done}
	return done
}
func (w *wire) work() {
	for one := range w.jobs {
		status, _ := web(w.out, one.message, one.seconds)
		one.done <- status
	}
}
