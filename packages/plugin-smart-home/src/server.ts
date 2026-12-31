import { runPlugin } from "@hl/plugin-sdk";
import { createSmartHomePlugin } from "./plugin.ts";

runPlugin(createSmartHomePlugin());
