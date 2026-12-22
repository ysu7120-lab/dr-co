import { jira } from "./jira.js";
import { github } from "./github.js";
import { gitlab } from "./gitlab.js";
import { gchat } from "./gchat.js";
import { figma } from "./figma.js";
import type { ConnKind, ConnectorImpl } from "../types.js";

export const CONNECTORS: Record<ConnKind, ConnectorImpl> = { jira, github, gitlab, gchat, figma };
export { jira, github, gitlab, gchat, figma };
