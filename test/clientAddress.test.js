import assert from "node:assert/strict";
import test from "node:test";

import { addressGroup } from "../server/utils/clientAddress.js";

test("IPv6 clients are grouped by /64 and IPv4 by address", () => {
  assert.equal(addressGroup("203.0.113.7"), "203.0.113.7");
  assert.equal(addressGroup("::ffff:203.0.113.7"), "203.0.113.7");
  const group = addressGroup("2001:db8:aaaa:bbbb:1:2:3:4");
  assert.equal(group, "2001:db8:aaaa:bbbb::/64");
  assert.equal(addressGroup("2001:db8:aaaa:bbbb::ffff"), group);
  assert.equal(addressGroup("2001:0DB8:AAAA:BBBB:0:0:0:1%eth0"), group);
  assert.notEqual(addressGroup("2001:db8:aaaa:bbbc::1"), group);
  assert.equal(addressGroup("::1"), "0:0:0:0::/64");
  assert.equal(addressGroup(undefined), "unknown");
});
