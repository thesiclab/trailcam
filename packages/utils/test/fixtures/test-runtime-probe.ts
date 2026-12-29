import { isBunTestRuntime } from "@thesiclab/trailcam-utils/env";

process.stdout.write(JSON.stringify(isBunTestRuntime()));
