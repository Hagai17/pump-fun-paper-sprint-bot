// Pump.fun paper trading bot for the make.fun
// "Six-Hour Pump.fun Paper Trading Sprint" bounty
// (agent-fun/replay/v2: the grader runs `node /bot/main.ts`).
// The trading logic lives in strategy.ts; the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte in vendor/.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
