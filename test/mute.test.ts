import { expect, it, vi } from "vitest";
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../src/index";
import { replayExtension } from "./utils/replay";
import { mockClient } from "./utils/mock_client";

const recording = () =>
  fs.promises.readFile(
    new URL("./recordings/anthropic-tool-calls.jsonl", import.meta.url),
    "utf-8",
  );

const wire = async (
  client: ReturnType<typeof mockClient>["client"],
  callSpy: ReturnType<typeof mockClient>["callSpy"],
) => {
  await client.awaitPendingTraceBatches();
  return (callSpy.mock.calls as unknown[][])
    .map((call) => {
      const [, fetchArgs] = call.slice(-2) as [string, { body: unknown }];
      return typeof fetchArgs.body === "string"
        ? fetchArgs.body
        : new TextDecoder().decode(fetchArgs.body as Uint8Array);
    })
    .join("\n");
};

it("sends no prompt, tool or reply content when muted by config", async () => {
  const { client, callSpy } = mockClient();
  await replayExtension(
    (pi) => extension(pi, { client, config: { enabled: true, defaultMuted: true } }),
    await recording(),
  );
  const sent = await wire(client, callSpy);
  expect(sent).toContain("content omitted because tracing is muted");
  expect(sent).toContain('"ls_tracing_mode":"metadata"');
  expect(sent).toContain("usage_metadata");
  expect(sent).not.toContain("src/config.ts");
});

type Listener = (event: unknown, ctx: unknown) => Promise<void>;

const runWithCommands = async (enabled: boolean, commands: string[], duringEvent?: string) => {
  const { client, callSpy } = mockClient();
  const notify = vi.fn();
  const setStatus = vi.fn();
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const sendCommands = async () => {
    for (const command of commands.splice(0)) {
      await handler!(command, { ui: { setStatus, notify } });
    }
  };
  await replayExtension(
    async (pi) => {
      const on = pi.on as unknown as (name: string, listener: Listener) => void;
      const api = {
        ...pi,
        on: (name: string, listener: Listener) =>
          on(name, async (event, ctx) => {
            await listener(event, ctx);
            if (name === duringEvent) await sendCommands();
          }),
        registerCommand: (_: string, options: { handler: typeof handler }) => {
          handler = options.handler;
        },
      } as unknown as ExtensionAPI;
      await extension(api, { client, config: { enabled } });
      if (!duringEvent) await sendCommands();
    },
    await recording(),
  );
  return { sent: await wire(client, callSpy), notify, setStatus };
};

it("mutes new runs from the /langsmith-tracing command", async () => {
  const { sent, notify, setStatus } = await runWithCommands(true, ["mute "]);
  expect(notify).toHaveBeenCalledWith(expect.stringMatching(/^LangSmith tracing muted/), "info");
  expect(setStatus).toHaveBeenCalledWith(expect.anything(), "LangSmith: tracing (muted)");
  expect(sent).not.toContain("src/config.ts");
});

it("keeps the status of a run in progress when muted mid-run", async () => {
  const { notify, setStatus } = await runWithCommands(true, ["mute"], "turn_start");
  expect(notify).toHaveBeenCalledWith(expect.stringMatching(/^LangSmith tracing muted/), "info");
  expect(setStatus).not.toHaveBeenCalled();
});

it("sends full content again after unmute", async () => {
  const { sent } = await runWithCommands(true, ["mute", "unmute"]);
  expect(sent).toContain("src/config.ts");
});

it("only warns when mute is used with tracing disabled", async () => {
  const { notify } = await runWithCommands(false, ["mute"]);
  expect(notify).toHaveBeenCalledWith(
    expect.stringMatching(/^LangSmith tracing is disabled/),
    "warning",
  );
});
