// The model every agent uses. SCRIPTED_MODEL=1 plays the demo scenario instead
// of calling OpenAI, so the demo runs without a key.
import {aiModel} from "@restatedev/agentlib/provider";
import {openai} from "@ai-sdk/openai";
import {scriptedModel} from "./scripted-model.js";

export const model =
  process.env.SCRIPTED_MODEL === "1"
    ? scriptedModel
    : aiModel({
        model: openai(process.env.OPENAI_MODEL ?? "gpt-5.6-luna"),
        retry: {
          maxAttempts: 3,
          initialInterval: {milliseconds: 500},
          exponentiationFactor: 2,
          maxInterval: {seconds: 5},
        },
      });
