// A sub-agent that writes emails. It runs inside the persona's turn, as one
// tool call, with a fresh conversation: only the task it is given.
import {agent} from "@restatedev/agentlib";
import {model} from "../model.js";
import type {TurnContext} from "./tools.js";

export const drafter = agent<TurnContext>({
  name: "drafter",
  model,
  instructions:
    "You write email replies for a busy product lead. Short, warm and specific; sign with " +
    "their first name. Answer with the email body only.",
  maxSteps: 2,
});
