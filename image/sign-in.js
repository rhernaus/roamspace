// Fills in a login on the page in front. roamspace says which login, and on which site: see src/signIns.ts and image/fill.mjs, which packs this.

/** Runs in the page. Without `values`, it only looks which fields are there. */
const inPage = async (values) => {
  const visible = (one) => {
    const box = one.getBoundingClientRect(), style = getComputedStyle(one);
    return box.width > 5 && box.height > 5 && style.visibility === "visible" && style.opacity !== "0" && !one.disabled && !one.readOnly && one.closest("[aria-hidden=true]") === null;
  };
  const inputs = [...document.querySelectorAll("input")].filter(visible);
  const about = (one) => {
    const labels = [...(one.labels ?? []), ...(one.getAttribute("aria-labelledby") ?? "").split(" ").map((id) => document.getElementById(id))];
    return [one.autocomplete, one.name, one.id, one.placeholder, one.getAttribute("aria-label"), ...labels.map((label) => label?.textContent)].join(" ").toLowerCase();
  };
  const text = inputs.filter(({ type }) => ["text", "email", "tel", "number"].includes(type));
  const password = inputs.find(({ type }) => type === "password");
  // Such as the one of Red Hat, with the ID "username-verification".
  const isUser = (one) => /\busername\b/u.test(one.autocomplete) || /^(user[_-]?name|user|login|email)$/iu.test(one.name);
  const isCode = (one) => one.autocomplete === "one-time-code" || !isUser(one) && /\b(otp|totp|2fa|mfa|one.?time|verification|authenticator|security.?code|code)\b/u.test(about(one).replace(/[_-]/gu, " "));
  const boxes = inputs.filter(({ maxLength, type }) => maxLength === 1 && type !== "password");
  const code = password ? [] : boxes.length === 6 ? boxes : text.filter(isCode).slice(0, 1);
  const account = text.find((one) => /\baccount\b/u.test(about(one)) && !/user|email/u.test(about(one)));
  const rest = text.filter((one) => one !== account && !code.includes(one));
  const user = rest.find((one) => /username|email/u.test(one.autocomplete)) ?? rest.find((one) => one.type === "email" || /user|email|e-mail|login|gebruiker/u.test(about(one)))
    // The last one before the password.
    ?? (password && rest.filter((one) => one.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1));
  const found = { account, user, password, code: code[0] };
  const has = Object.keys(found).filter((name) => found[name]);
  if (!values) return { has };
  // A page made with React only sees a change that comes in this way.
  const put = (one, value) => {
    one.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(one, value);
    one.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    one.dispatchEvent(new Event("change", { bubbles: true }));
  };
  // Some pages send themselves once a code is in. A second time, that code would be refused.
  let itself = false;
  const sends = new Promise((resolve) => document.addEventListener("submit", () => resolve((itself = true)), { capture: true, once: true }));
  const filled = [];
  for (const name of ["account", "user", "password"]) if (found[name] && values[name]) put(found[name], values[name]), filled.push(name);
  if (code.length && values.code) {
    code.forEach((one, i) => put(one, code.length === 1 ? values.code : values.code[i]));
    filled.push("code");
  }
  const last = [code.at(-1), password, user, account].find((one, i) => one && filled.includes(["code", "password", "user", "account"][i]));
  if (!last) return { has, filled, sent: false };
  const { form } = last;
  const isAfter = (one) => (last.compareDocumentPosition(one) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  // Stripe has no button of the type for this. Then it is the first wide one, and not a small one that shows the password.
  const isWide = (one) => one.getBoundingClientRect().width > last.getBoundingClientRect().width / 2;
  // Many pages only make the button work once they have looked at the fields.
  for (const end = Date.now() + 2000; Date.now() < end; ) {
    await Promise.race([sends, new Promise((resolve) => setTimeout(resolve, 100))]);
    if (itself) return { has, filled, sent: true };
    const all = [...(form ?? document).querySelectorAll("button, input[type=submit]")];
    const send = all.filter((one) => one.type === "submit" && (form !== null || isAfter(one)));
    const button = (send.length > 0 ? send : all.filter((one) => isAfter(one) && isWide(one))).find((one) => visible(one) && one.getAttribute("aria-disabled") !== "true");
    if (button === undefined) continue;
    // After the answer: the page can be gone at once.
    setTimeout(() => button.click(), 50);
    return { has, filled, sent: true };
  }
  return { has, filled, sent: false };
};

const answer = async ({ op, document: known, origin, values }) => {
  const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"], populate: true });
  const tab = window.tabs.find(({ active }) => active);
  if (!/^https?:/u.test(tab?.url ?? "")) return { error: "There is no website in front." };
  if (op === "look") {
    const [{ result, documentId }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: inPage, args: [null] });
    return { ...result, origin: new URL(tab.url).origin, document: documentId };
  }
  if (new URL(tab.url).origin !== origin) return { error: "Another page is in front now." };
  // Fails if this page is gone, also if a new one has the same address.
  const target = { tabId: tab.id, documentIds: [known] };
  return chrome.scripting.executeScript({ target, func: inPage, args: [values] }).then(
    ([{ result }]) => result,
    (error) => {
      // It went on to the next page before it could answer.
      if (/was removed/u.test(error.message)) return { filled: Object.keys(values), sent: true };
      throw error;
    },
  );
};

// A passkey is on the owner's machine, and never here. Chrome hands over what a website asks, and says itself which website that is. This is
// only so in the browser of a screen: a Chrome of a test keeps its own way.
const passkeys = chrome.webAuthenticationProxy;
const waiting = new Map();
let last = 0;
const pass = (op, complete) => async ({ requestId, requestDetailsJson: details }) => {
  const said = await new Promise((resolve) => {
    waiting.set((last += 1), resolve);
    port.postMessage({ id: last, passkey: { op, details } });
  });
  // The website may already have stopped waiting.
  await complete({ requestId, ...(said.passkey ? { responseJson: said.passkey } : { error: { name: "NotAllowedError", message: said.text ?? "roamspace does not answer." } }) }).catch(() => {});
};
passkeys.onIsUvpaaRequest.addListener(({ requestId }) => passkeys.completeIsUvpaaRequest({ requestId, isUvpaa: true }));
passkeys.onCreateRequest.addListener(pass("create", (answer) => passkeys.completeCreateRequest(answer)));
passkeys.onGetRequest.addListener(pass("get", (answer) => passkeys.completeGetRequest(answer)));

let port;
const connect = () => {
  if (port) return;
  port = chrome.runtime.connectNative("roamspace.fill");
  port.onMessage.addListener(async ({ id, isOurs, passkey, ...asked }) => {
    if (isOurs) return void passkeys.attach();
    if (passkey) return waiting.get(id)?.(passkey), void waiting.delete(id);
    const said = await answer(asked).catch((error) => ({ error: String(error.message) }));
    port?.postMessage({ id, ...said });
  });
  port.onDisconnect.addListener(() => {
    port = undefined;
    for (const resolve of waiting.values()) resolve({});
    waiting.clear();
    setTimeout(connect, 1000);
  });
};
// Without these, Chrome does not start this when it starts itself.
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
