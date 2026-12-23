// DecisionDriver asks its models in order: a failed request moves to the next,
// later steps stay there, and every attempt is its own billed span.
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  DecisionDriver,
  type DecisionModel,
  type DecisionRequest,
  type StepInput,
} from "@introspection-sdk/browser-agent";
import { piTracing } from "../observability/pi-fixtures";

const tracing = piTracing();
afterEach(async () => {
  await tracing.provider.forceFlush();
  tracing.exporter.reset();
});
afterAll(async () => {
  await tracing.provider.shutdown();
});

const input: StepInput = {
  goal: "search",
  observation: {
    version: "browser.v1",
    tab_id: "t",
    url: "https://shop.test/",
    title: "Shop",
    text: "",
    scroll: { y: 0, height: 600, viewport: 600 },
    elements: [
      {
        element: "el_a_1",
        role: "button",
        name: "Search",
        actions: ["click"],
      },
    ],
    next_cursor: null,
  },
  table: "",
  history: [],
  step: 0,
};

function model(
  provider: string,
  name: string,
  behave: { fails?: string; byok?: boolean } = {},
) {
  const asked: DecisionRequest[] = [];
  const entry: DecisionModel = {
    provider,
    model: name,
    attributes: () => ({ "introspection.byok": behave.byok ?? true }),
    async ask(request) {
      asked.push(request);
      if (behave.fails) throw new Error(behave.fails);
      return {
        answers: Object.fromEntries(
          Object.entries(request.questions).map(([id, question]) => {
            const ids = Object.keys(question.criteria as object);
            return [
              id,
              {
                choice: ids[0]!,
                confidence: 1,
                probabilities: Object.fromEntries(
                  ids.map((key, i) => [key, i === 0 ? 1 : 0]),
                ),
              },
            ];
          }),
        ),
        usage: { inputTokens: 10, outputTokens: 0 },
      };
    },
  };
  return { entry, asked, behave };
}

describe("DecisionDriver", () => {
  it("decides with the first model", async () => {
    const first = model("typesafe", "jev-latest");
    const second = model("openrouter", "typesafe/jev-1.14");
    const driver = new DecisionDriver({ models: [first.entry, second.entry] });
    expect(await driver.decide(input)).toMatchObject({
      op: "click",
      element: "el_a_1",
      model: "typesafe/jev-latest",
    });
    expect(second.asked).toHaveLength(0);
  });

  it("moves to the next model on a failure, stays there, and spans each attempt", async () => {
    const first = model("typesafe", "jev-latest", {
      fails: "HTTP 503",
      byok: false,
    });
    const second = model("openrouter", "typesafe/jev-1.14");
    const driver = new DecisionDriver({ models: [first.entry, second.entry] });
    expect((await driver.decide(input)).model).toBe(
      "openrouter/typesafe/jev-1.14",
    );
    expect(second.asked[0]).toEqual(first.asked[0]);
    first.behave.fails = undefined;
    await driver.decide(input);
    expect(first.asked).toHaveLength(1);

    await tracing.provider.forceFlush();
    expect(
      tracing.spans().map(({ name, attributes }) => ({
        name,
        provider: attributes["gen_ai.provider.name"],
        byok: attributes["introspection.byok"],
        error: attributes["error.type"],
      })),
    ).toEqual([
      {
        name: "decide jev-latest",
        provider: "typesafe",
        byok: false,
        error: "503",
      },
      ...Array(2).fill({
        name: "decide typesafe/jev-1.14",
        provider: "openrouter",
        byok: true,
        error: undefined,
      }),
    ]);
  });

  it("fails the step naming every model when none answers", async () => {
    const driver = new DecisionDriver({
      models: [
        model("typesafe", "jev-latest", { fails: "HTTP 503" }).entry,
        model("openrouter", "typesafe/jev-1.14", { fails: "HTTP 429" }).entry,
      ],
    });
    await expect(driver.decide(input)).rejects.toThrow(
      "typesafe/jev-latest: HTTP 503; openrouter/typesafe/jev-1.14: HTTP 429",
    );
  });

  it("needs a model", () => {
    expect(() => new DecisionDriver({ models: [] })).toThrow(/at least one/);
  });
});
