import test from "node:test";
import assert from "node:assert/strict";
import { contrast, fluidType, grid } from "../src/optional-skills/design.js";
import { subnet, transfer } from "../src/optional-skills/network.js";

test("contrast uses unrounded WCAG 2.2 luminance, including shorthand, black and the AA boundary", () => {
  const pair = (foreground, background = "#fff") => contrast({ foreground, background });
  assert.equal(pair("#000").ratio, 21);
  assert.equal(pair("#fff", "#FFFFFF").ratio, 1);
  assert.equal(pair("#1AB").ratio, pair("#11aabb").ratio);
  assert.equal(pair("#1AB").ratio, pair("#fff", "#1AB").ratio);
  assert.equal(pair("#0a0b0a").normal_text.AAA, true);
  assert.equal(pair("#767676").normal_text.AA, true);
  const near = pair("#777773");
  assert.equal(near.ratio.toFixed(2), "4.50");
  assert.deepEqual(near.normal_text, { AA: false, AAA: false });
  assert.deepEqual(near.large_text, { AA: true, AAA: false });
  for (const color of [null, "#abcd", "#ffffffff", "#ggg", "#12345", "transparent", "red", "", {}, "0x123"]) {
    assert.ok(pair(color).error);
    assert.ok(pair("#000", color).error);
  }
});

test("CSS helpers solve the endpoints in rem and account for both gutters and side padding", () => {
  const sizes = { min_size: 16, max_size: 32, min_width: 400, max_width: 1200 };
  assert.equal(fluidType(sizes).css, "clamp(1rem, 0.5rem + 2vw, 2rem)");
  assert.equal(fluidType({ ...sizes, root_size: 20 }).css, "clamp(0.8rem, 0.4rem + 2vw, 1.6rem)");
  assert.equal(fluidType({ ...sizes, max_width: 600 }).css, "clamp(1rem, -1rem + 8vw, 2rem)");
  for (const invalid of [{ root_size: -1 }, { min_width: 1200 }, { max_size: 16 }, { min_size: NaN }, { min_width: 0 },
    { max_size: 16.00000001 }, { max_size: Infinity }]) assert.ok(fluidType({ ...sizes, ...invalid }).error);
  const layout = { width: 1200, columns: 4, padding: 30, gap: 20 };
  assert.equal(grid(layout).column_width, 270);
  assert.match(grid(layout).css, /repeat\(4, minmax\(0, 1fr\)\)/);
  assert.equal(grid({ width: 100, columns: 1 }).column_width, 100);
  for (const invalid of [{ gap: -1 }, { gap: 400 }, { columns: 2.1 }, { columns: 0 }, { padding: 1700 }, { width: "12" }]) {
    assert.ok(grid({ ...layout, ...invalid }).error);
  }
});

test("CIDR normalization, IPv4 point-to-point links, host routes and comparisons", () => {
  const a = subnet({ cidr: "192.0.2.131/25", compare_with: "192.0.2.128/26" });
  assert.deepEqual(a, { cidr: "192.0.2.128/25", addresses: "128", host_bits_set: true, first: "192.0.2.128", last: "192.0.2.255",
    first_usable: "192.0.2.129", last_usable: "192.0.2.254", broadcast: "192.0.2.255", mask: "255.255.255.128", usable: 126,
    comparison: { other: "192.0.2.128/26", relation: "contains" } });
  const link = subnet({ cidr: "192.0.2.253/31", compare_with: a.cidr });
  assert.equal(link.comparison.relation, "inside");
  assert.equal(link.first_usable, "192.0.2.252");
  assert.equal(link.last_usable, "192.0.2.253");
  assert.equal(link.usable, 2);
  assert.equal(link.broadcast, null);
  const route = subnet({ cidr: "192.0.2.255/32", compare_with: link.cidr });
  assert.equal(route.comparison.relation, "disjoint");
  assert.equal(route.usable, 1);
  assert.equal(route.first_usable, route.last_usable);
  assert.equal(route.broadcast, null);
  assert.equal(subnet({ cidr: "0.0.0.0/0" }).addresses, "4294967296");
  const split = subnet({ cidr: "192.0.2.0/24", split_prefix: 26 }).split;
  assert.equal(split.total, "4");
  assert.equal(split.truncated, false);
  assert.deepEqual(split.subnets.map(s => s.cidr), ["192.0.2.0/26", "192.0.2.64/26", "192.0.2.128/26", "192.0.2.192/26"]);
  assert.equal(subnet({ cidr: split.subnets[1].cidr, compare_with: "192.0.2.65/26" }).comparison.relation, "equal");
});

test("IPv6 arithmetic is exact, bounded for enormous splits and has no broadcast field", () => {
  const whole = subnet({ cidr: "::/0", split_prefix: 128, compare_with: "0.0.0.0/0" });
  assert.equal(whole.addresses, (1n << 128n).toString());
  assert.equal(whole.split.total, whole.addresses);
  assert.equal(whole.comparison.relation, "disjoint");
  assert.equal(whole.split.truncated, true);
  assert.equal(whole.split.subnets.length, 16);
  assert.equal(whole.split.subnets[0].cidr, "::/128");
  assert.equal(whole.split.subnets.at(-1).cidr, "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff/128");
  assert.ok(!JSON.stringify(whole).includes("broadcast"));
  assert.equal(subnet({ cidr: "2001:db8:0:0:1:0:0:2/128" }).cidr, "2001:db8::1:0:0:2/128");
  assert.equal(subnet({ cidr: "2001:DB8:0:1:2:3:4:5/128" }).cidr, "2001:db8:0:1:2:3:4:5/128");
  assert.equal(subnet({ cidr: "::ffff:192.0.2.128/128" }).cidr, "::ffff:c000:280/128");
  const range = subnet({ cidr: "2001:0DB8::1234/64", compare_with: "2001:DB8::/48", split_prefix: 68 });
  assert.equal(range.comparison.relation, "inside");
  assert.equal(range.last, "2001:db8::ffff:ffff:ffff:ffff");
  assert.equal(range.split.truncated, false);
  assert.equal(range.split.subnets.length, 16);
  assert.equal(range.addresses, "18446744073709551616");
});

test("CIDR helpers reject names, malformed addresses, scoped addresses and ambiguous splits", () => {
  for (const cidr of [null, 1, "::", "192.0.2.0/024", "192.0.2.1/33", "::/129", "fe80::1%eth0/64",
    "192.0.2.256/24", "192.0.2.01/24", "193.0.0/8", "example.org/24", "2001:::1/48", "a".repeat(80)]) {
    assert.ok(subnet({ cidr }).error);
  }
  const cidr = "192.0.2.0/24";
  assert.ok(subnet({ cidr, compare_with: "invalid" }).error);
  for (const split_prefix of [16, 24, 25.1, 33, "26", null]) assert.ok(subnet({ cidr, split_prefix }).error);
});

test("bandwidth estimates distinguish binary file sizes, decimal link rates and round-trip delay", () => {
  const link = { size_mib: 1024, rate_mbps: 100 };
  assert.equal(transfer(link).estimated_seconds, 85.89934592);
  const actual = transfer({ ...link, efficiency_percent: 80, rtt_ms: 50 });
  assert.equal(actual.effective_mbps, 80);
  assert.equal(actual.bandwidth_delay_product_bytes, 625000);
  assert.equal(actual.estimated_seconds, 107.3741824);
  for (const bad of [{ rate_mbps: 0 }, { size_mib: -1 }, { rate_mbps: Infinity }, { efficiency_percent: 101 },
    { rtt_ms: -4 }, { rtt_ms: NaN }, { rate_mbps: Number.MIN_VALUE }]) assert.ok(transfer({ ...link, ...bad }).error);
});
