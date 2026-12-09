// Give shared test caches the lifetime of the complete Bun test run

import { afterAll } from "bun:test";
import { cleanupScratch } from "./scratch-cleanup";

afterAll(cleanupScratch);
