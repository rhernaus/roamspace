// Fills in a login on the page in front. roamspace says which login, and on which site: see src/signIns.ts and image/fill.mjs, which packs this.

/** Runs in the page. Without `values`, it only looks which fields are there. */
const inPage = async (values) => {
  const visible = (one) => {
    const box = one.getBoundingClientRect(), style = getComputedStyle(one);
    return box.width > 5 && box.height > 5 && style.visibility === "visible" && style.opacity !== "0" && !one.disabled && !one.readOnly && one.closest("[aria-hidden=true]") === null;
  };
  const inputs = [...document.querySelectorAll("input")].filter(visible);
  const about = (one) => `${one.autocomplete} ${one.name} ${one.id} ${one.placeholder} ${one.getAttribute("aria-label") ?? ""}`.toLowerCase();
  const text = inputs.filter(({ type }) => ["text", "email", "tel", "number"].includes(type));
  const password = inputs.find(({ type }) => type === "password");
  const isCode = (one) => one.autocomplete === "one-time-code" || /\b(otp|totp|2fa|mfa|one.?time|verification|authenticator|security.?code|code)\b/u.test(about(one).replace(/[_-]/gu, " "));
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
  const filled = [];
  for (const name of ["account", "user", "password"]) if (found[name] && values[name]) put(found[name], values[name]), filled.push(name);
  if (code.length && values.code) {
    code.forEach((one, i) => put(one, code.length === 1 ? values.code : values.code[i]));
    filled.push("code");
  }
  const last = [code.at(-1), password, user].find((one, i) => one && filled.includes(["code", "password", "user"][i]));
  if (!last) return { has, filled, sent: false };
  const { form } = last;
  // Many pages only make the button work once they have looked at the fields. Without a form, it is the first one after them.
  const isNext = (one) => form !== null || (last.compareDocumentPosition(one) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  for (const end = Date.now() + 2000; Date.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const button = [...(form ?? document).querySelectorAll("button, input[type=submit]")].find((one) => one.type === "submit" && isNext(one) && visible(one));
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
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id, documentIds: [known] }, func: inPage, args: [values] });
  return result;
};

let port;
const connect = () => {
  if (port) return;
  port = chrome.runtime.connectNative("roamspace.fill");
  port.onMessage.addListener(async ({ id, ...asked }) => {
    const said = await answer(asked).catch((error) => ({ error: String(error.message) }));
    port?.postMessage({ id, ...said });
  });
  port.onDisconnect.addListener(() => {
    port = undefined;
    setTimeout(connect, 1000);
  });
};
// Without these, Chrome does not start this when it starts itself.
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
