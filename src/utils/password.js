import { randomBytes } from "../crypto/encoding.js";
import { MIN_PASSWORD_LENGTH } from "../shared/protocol.js";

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

export function passwordStrength(password) {
  const value = String(password);
  if (!value) return { score: 0, label: "" };
  if (value.length < MIN_PASSWORD_LENGTH) {
    return { score: 1, label: `At least ${MIN_PASSWORD_LENGTH} characters` };
  }
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) =>
    pattern.test(value)
  ).length;
  const unique = new Set(value).size;
  const points =
    (value.length >= 12 ? 1 : 0) +
    (value.length >= 16 ? 1 : 0) +
    (classes >= 3 ? 1 : 0) +
    (unique >= 8 ? 0 : -1);
  if (points >= 2) return { score: 4, label: "Strong" };
  if (points >= 1) return { score: 3, label: "Good" };
  return { score: 2, label: "Fair — longer is safer" };
}
