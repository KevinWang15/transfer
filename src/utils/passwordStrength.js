// Password strength from zxcvbn: it estimates how many guesses an attacker
// needs, using common-password lists, keyboard patterns, sequences, repeats
// and dates, instead of counting character types. Loaded on demand (see
// loadPasswordStrength in password.js): the lists are about 230 KB gzipped.
import { ZxcvbnFactory } from "@zxcvbn-ts/core";
import { adjacencyGraphs, dictionary } from "@zxcvbn-ts/language-common";
import { translations } from "@zxcvbn-ts/language-en";

import { MIN_PASSWORD_LENGTH } from "../shared/protocol.js";

const estimator = new ZxcvbnFactory({
  translations,
  graphs: adjacencyGraphs,
  dictionary,
});

// Long inputs are slow to analyse and strong anyway.
const ANALYSED_LENGTH = 100;

// { score: 0-4, label } for the meter: 0 is empty, 1 too weak to use
// safely, 2 could be stronger, 3 good, 4 strong. `userInputs` are words
// the password shouldn't be based on, such as the session ID.
export function passwordStrength(password, userInputs = []) {
  const value = String(password);
  if (!value) return { score: 0, label: "" };
  if (value.length < MIN_PASSWORD_LENGTH) {
    return { score: 1, label: `At least ${MIN_PASSWORD_LENGTH} characters` };
  }
  const result = estimator.check(value.slice(0, ANALYSED_LENGTH), [
    "transfer",
    ...userInputs,
  ]);
  const warning = result.feedback.warning?.replace(/\.$/, "");
  if (result.score <= 1) {
    return { score: 1, label: warning || "Easy to guess" };
  }
  if (result.score === 2) {
    return { score: 2, label: warning || "Could be stronger" };
  }
  return result.score === 3
    ? { score: 3, label: "Good" }
    : { score: 4, label: "Strong" };
}
