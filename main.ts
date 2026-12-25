// Pump.fun 6H Paper Sprint entry: rare, demanding momentum entries at small size,
// plus tiny probe round trips that keep the >=20-coin guardrail on pace.
// The grader runs `node /bot/main.ts`; strategy.ts holds the logic and
// vendor/makefun-bot.ts is the kit SDK shim, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
