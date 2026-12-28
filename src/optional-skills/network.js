// Address arithmetic only. No name resolution, connections or host checks.
import { isIP } from "node:net";

const ipv4Value = address => address.split(".").reduce((v, byte) => (v << 8n) | BigInt(byte), 0n);

function ipv6Value(address) {
  if (address.includes(".")) {
    const colon = address.lastIndexOf(":");
    const tail = ipv4Value(address.slice(colon + 1));
    address = address.slice(0, colon + 1) + (tail >> 16n).toString(16) + ":" + (tail & 65535n).toString(16);
  }
  const groups = value => value ? value.split(":") : [];
  const [left, right] = address.split("::").map(groups);
  const words = right ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return words.reduce((v, word) => (v << 16n) | BigInt("0x" + word), 0n);
}

function format(value, bits) {
  if (bits === 32) return [24n, 16n, 8n, 0n].map(shift => (value >> shift) & 255n).join(".");
  const words = value.toString(16).padStart(32, "0").match(/.{4}/g).map(s => Number.parseInt(s, 16).toString(16));
  // RFC 5952. Compress the first longest run of at least two zero words.
  let start = -1, longest = 1;
  for (let i = 0; i < words.length;) {
    if (words[i] !== "0") { i++; continue; }
    const begin = i;
    while (words[i] === "0") i++;
    if (i - begin > longest) { start = begin; longest = i - begin; }
  }
  return start < 0 ? words.join(":") : words.slice(0, start).join(":") + "::" + words.slice(start + longest).join(":");
}

function parseBlock(cidr) {
  if (typeof cidr !== "string" || cidr.length > 49) return null;
  const match = /^([0-9a-fA-F:.]+)\/(0|[1-9]\d{0,2})$/.exec(cidr);
  if (!match) return null;
  const version = isIP(match[1]);
  const bits = version === 4 ? 32 : 128;
  const prefix = Number(match[2]);
  if (!version || prefix > bits) return null;
  const input = version === 4 ? ipv4Value(match[1]) : ipv6Value(match[1]);
  const count = 1n << BigInt(bits - prefix);
  const first = input & ~(count - 1n);
  const last = first + count - 1n;
  return { bits, prefix, count, first, last, input, cidr: format(first, bits) + "/" + prefix };
}

function range(block) {
  const { first, last, bits, prefix, count, cidr } = block;
  const result = { cidr, addresses: count.toString(), first: format(first, bits), last: format(last, bits) };
  if (bits === 128) return result;
  const ordinary = prefix < 31;
  return { ...result, mask: format((1n << 32n) - count, bits),
    broadcast: ordinary ? result.last : null,
    usable: Number(count) - (ordinary ? 2 : 0),
    first_usable: format(ordinary ? first + 1n : first, bits), last_usable: format(ordinary ? last - 1n : last, bits),
    ...(ordinary ? {} : { use: prefix === 31 ? "point-to-point" : "host route" }) };
}

function compare(a, b) {
  if (a.bits !== b.bits || b.last < a.first || a.last < b.first) return "disjoint";
  if (a.cidr === b.cidr) return "equal";
  return a.prefix < b.prefix ? "contains" : "inside";
}

export function subnet({ cidr, compare_with, split_prefix }) {
  const block = parseBlock(cidr);
  if (!block) return { error: "Supply a valid IPv4 or IPv6 address with a CIDR prefix." };
  const { first, bits, input, prefix } = block;
  const result = { ...range(block), host_bits_set: input !== first };
  if (compare_with !== undefined) {
    const other = parseBlock(compare_with);
    if (!other) return { error: "Use a valid CIDR block for compare_with." };
    result.comparison = { other: other.cidr, relation: compare(block, other) };
  }
  if (split_prefix !== undefined) {
    if (!Number.isInteger(split_prefix) || split_prefix <= prefix || split_prefix > bits) {
      return { error: "Choose a longer subnet prefix within the address size." };
    }
    const count = 1n << BigInt(bits - split_prefix);
    const total = block.count / count;
    const child = index => {
      const base = first + count * index;
      return range({ first: base, last: base + count - 1n, bits, count, prefix: split_prefix, cidr: format(base, bits) + "/" + split_prefix });
    };
    // Always include the far boundary, even for a split of the entire IPv6 space.
    const truncated = total > 16n;
    const subnets = Array.from({ length: truncated ? 15 : Number(total) }, (_, i) => child(BigInt(i)));
    if (truncated) subnets.push(child(total - 1n));
    result.split = { total: total.toString(), truncated, subnets };
  }
  return result;
}

export function transfer({ size_mib, rate_mbps, efficiency_percent = 100, rtt_ms }) {
  if (![size_mib, rate_mbps, efficiency_percent].every(v => Number.isFinite(v) && v > 0) ||
      size_mib > 1e12 || rate_mbps > 1e9 || efficiency_percent > 100 ||
      (rtt_ms !== undefined && (!Number.isFinite(rtt_ms) || rtt_ms < 0 || rtt_ms > 60000))) {
    return { error: "Check file size in MiB, rate in Mbps, efficiency (0–100%, above zero) and optional round-trip time in ms." };
  }
  const effective = rate_mbps * (efficiency_percent / 100);
  const seconds = size_mib * 8 * 1024 ** 2 / (effective * 1e6);
  if (!(seconds > 0 && Number.isFinite(seconds))) return { error: "The estimate is outside the supported range." };
  return { size_mib, rate_mbps, efficiency_percent, effective_mbps: effective, estimated_seconds: seconds,
    ...(rtt_ms === undefined ? {} : { rtt_ms, bandwidth_delay_product_bytes: Math.ceil(rate_mbps * 125 * rtt_ms) }) };
}
