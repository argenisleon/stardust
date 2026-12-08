#!/usr/bin/env -S bun --no-env-file
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { takeInfisicalCredentials } from "./infisical.js";
import { buildServer } from "./mcp-tools.js";

// Before any tool runs: the credentials kept in Infisical, when this folder is linked to it.
await takeInfisicalCredentials();
await buildServer().connect(new StdioServerTransport());
