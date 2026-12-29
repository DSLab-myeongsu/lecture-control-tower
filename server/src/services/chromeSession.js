import { randomBytes } from "node:crypto";
import { matchesSecret } from "./studentAuth.js";

const bindings = new WeakMap();
const secret = () => randomBytes(32).toString("base64url");

export const chromeActions = new Set([
  "chrome/state",
  "chrome/screen-share/request",
  "chrome/screen-share/dismiss",
  "chrome/screen-share/start",
  "chrome/screen-share/signal",
  "chrome/screen-share/frame",
  "chrome/screen-share/stop",
  "chrome/screen-share/cancel",
  "chrome/signal",
  "chrome/editor-ticket",
  "chrome/editor-revoke",
  "chrome/disconnect",
  "help-request",
  "help-cancel",
  "questions/send",
  "questions/list",
]);

export function issueChromeTicket(student) {
  const state = bindings.get(student) ?? {};
  state.ticket = { value: secret(), expires: Date.now() + 120000 };
  bindings.set(student, state);
  return state.ticket.value;
}

export function consumeChromeTicket(student, ticket) {
  const state = bindings.get(student);
  if (
    !state?.ticket ||
    state.ticket.expires <= Date.now() ||
    !matchesSecret(ticket, state.ticket.value)
  )
    return null;
  delete state.ticket;
  // 새 연동은 기존 브라우저 토큰을 폐기한다.
  state.token = secret();
  return state.token;
}

export function chromeMatches(student, token) {
  const current = bindings.get(student)?.token;
  return Boolean(current && matchesSecret(token, current));
}

export function detachChrome(student) {
  bindings.delete(student);
}
