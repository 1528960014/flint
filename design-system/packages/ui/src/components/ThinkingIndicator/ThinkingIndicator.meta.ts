import type { ComponentMeta } from "../../registry.types";

export const thinkingIndicatorMeta = {
  category: "feedback",
  description: "Displays animated rhythm bars while reasoning is active and settles into a muted lightbulb once reasoning finishes.",
  maturity: "stable",
  name: "ThinkingIndicator",
  props: [
    { defaultValue: "true", name: "active", type: "boolean" },
    { defaultValue: "sm", name: "size", type: "2xs | xs | sm | md | lg" },
    { name: "label", type: "string" },
  ],
  states: ["active", "static"],
  tokens: ["control.icon.size2xs", "control.icon.sizeXs", "control.icon.sizeSm", "control.icon.sizeMd", "control.icon.sizeLg"],
} as const satisfies ComponentMeta;
