// Small local calculations contributed by bundled workflows. The host
// filters these definitions per bot. Check again before a pending call runs.
import { param, toolDefinition } from "./tool-definition.js";
import { contrast, fluidType, grid } from "../optional-skills/design.js";
import { subnet, transfer } from "../optional-skills/network.js";
import { WINDOWS_TOOLS } from "../optional-skills/windows.js";
import { enabledOptionalSkills } from "../optional-skills/library.js";

const design = ["front-end-design"];
const network = ["network-engineering"];
const hex = description => param.string(description, { minLength: 4, maxLength: 7 });
const pixels = (description, maximum = 32768, minimum = 1) => param.number(description, { minimum, maximum });
const cidr = description => param.string(description, { minLength: 4, maxLength: 49 });
const definitions = [
  ...WINDOWS_TOOLS.map(tool => tool.definition),
  toolDefinition("design_contrast", "Measure WCAG 2.2 text contrast between two opaque sRGB colors (hex #rgb or #rrggbb).", {
    foreground: hex("Text color."), background: hex("Background color."),
  }, ["foreground", "background"], { optionalSkills: [...design, "accessibility-review"] }),
  toolDefinition("design_type", "Generate a fluid CSS font-size clamp between two viewport widths. Inputs are CSS pixels.", {
    min_size: pixels("Font size at the narrower width.", 512), max_size: pixels("Larger font size at the wider width.", 512),
    min_width: pixels("Narrow viewport width."), max_width: pixels("Wide viewport width."),
    root_size: pixels("Root font size, default 16.", 128),
  }, ["min_size", "max_size", "min_width", "max_width"], { optionalSkills: design }),
  toolDefinition("design_grid", "Calculate equal CSS grid tracks within a container, including gutters and side padding in CSS pixels.", {
    width: pixels("Container width including padding, excluding borders."),
    columns: param.integer("Number of tracks.", { minimum: 1, maximum: 48 }),
    gap: pixels("Gap between tracks, default 0.", 4096, 0), padding: pixels("Padding on each side, default 0.", 4096, 0),
  }, ["width", "columns"], { optionalSkills: design }),
  toolDefinition("network_subnet", "Calculate an IPv4 or IPv6 CIDR range offline. Optionally compare a second block or split into equal subnets (up to 16 shown).", {
    cidr: cidr("Address and prefix, e.g. 192.0.2.9/24 or 2001:db8::/48."),
    compare_with: cidr("Optional second address with prefix. Relation describes the first block relative to this one."),
    split_prefix: param.integer("Longer child prefix length.", { minimum: 1, maximum: 128 }),
  }, ["cidr"], { optionalSkills: network }),
  toolDefinition("network_transfer", "Estimate transfer time offline from a file size and a bottleneck link rate. Optional round-trip time gives the bandwidth-delay product.", {
    size_mib: param.number("File size in binary MiB.", { exclusiveMinimum: 0, maximum: 1e12 }),
    rate_mbps: param.number("Link rate in decimal megabits per second.", { exclusiveMinimum: 0, maximum: 1e9 }),
    efficiency_percent: param.number("Usable payload percentage, default 100.", { exclusiveMinimum: 0, maximum: 100 }),
    rtt_ms: param.number("Optional round-trip time in milliseconds.", { minimum: 0, maximum: 60000 }),
  }, ["size_mib", "rate_mbps"], { optionalSkills: network }),
];

const calculate = { design_contrast: contrast, design_type: fluidType, design_grid: grid, network_subnet: subnet, network_transfer: transfer,
  ...Object.fromEntries(WINDOWS_TOOLS.map(({ definition, run }) => [definition.function.name, run])) };

function bindCalculation({ function: { name }, optionalSkills }) {
  return [name, (args = {}, { allows } = {}) => {
    const enabled = allows?.(name, args) ? enabledOptionalSkills() : [];
    if (!optionalSkills.some(id => enabled.includes(id))) {
      return { error: "This tool is no longer enabled for this bot.", not_executed: true };
    }
    return calculate[name](args);
  }];
}

export default {
  name: "optional-skills", definitions, readOnly: Object.keys(calculate),
  handlers: Object.fromEntries(definitions.map(bindCalculation)),
  present: {
    ...Object.fromEntries(WINDOWS_TOOLS.map(({ definition, label }) => [definition.function.name, { label }])),
    design_contrast: { label: "Checking color contrast", target: args => [args?.foreground, args?.background].join(" on ") },
    design_type: { label: "Sizing responsive type" },
    design_grid: { label: "Calculating grid columns" },
    network_subnet: { label: "Calculating subnet ranges" },
    network_transfer: { label: "Estimating transfer time" },
  },
};
