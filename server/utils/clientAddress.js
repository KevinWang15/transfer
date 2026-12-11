import net from "net";

// Groups client addresses for rate limiting. One IPv6 customer usually holds
// a whole /64, so per-address limits would let them rotate addresses freely.
export function addressGroup(address) {
  if (!address) return "unknown";
  const value = String(address).replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(value);
  if (mapped) return mapped[1];
  if (!net.isIPv6(value)) return value;

  let [head, tail] = value.includes("::") ? value.split("::") : [value, ""];
  const parts = (part) => (part ? part.split(":") : []);
  const groups = [...parts(head), ...parts(tail)];
  // An embedded IPv4 suffix (::1.2.3.4) fills the last two groups.
  const width = groups.some((group) => group.includes(".")) ? 7 : 8;
  head = parts(head);
  tail = parts(tail);
  const expanded = [
    ...head,
    ...Array(width - head.length - tail.length).fill("0"),
    ...tail,
  ];
  return `${expanded
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}
