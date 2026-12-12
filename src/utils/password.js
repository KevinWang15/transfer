import { randomBytes } from "../crypto/encoding.js";

const PASSWORD_ALPHABET =
  "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// About 115 bits: four groups of five characters from a 55-symbol alphabet.
export function suggestPassword() {
  const groups = [];
  let bytes = randomBytes(64);
  let cursor = 0;
  while (groups.length < 4) {
    let group = "";
    while (group.length < 5) {
      if (cursor === bytes.length) {
        bytes = randomBytes(64);
        cursor = 0;
      }
      const byte = bytes[cursor++];
      // Rejection sampling keeps every symbol equally likely.
      if (byte < 220) group += PASSWORD_ALPHABET[byte % 55];
    }
    groups.push(group);
  }
  return groups.join("-");
}

// The strength estimator, loaded on first use: its word lists are large.
let estimator;
export function loadPasswordStrength() {
  estimator ??= import("./passwordStrength.js").then(
    (module) => module.passwordStrength
  );
  return estimator;
}
