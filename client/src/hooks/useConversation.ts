import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { HealthResponse } from "@wf/shared";
import { HttpApi } from "../io/api";
import { SimulatedUser } from "../io/input";
import { MicInput, type MicStatus } from "../io/mic";
import { realScheduler } from "../io/scheduler";
import { SpeechSynthTts, speechSynthesisSupported } from "../io/speechSynthTts";
import { SimulatedTts } from "../io/tts";
import { TtsSwitch } from "../io/ttsSwitch";
import { Orchestrator } from "../orchestrator/Orchestrator";

/** One orchestrator for the app's lifetime, wired to real time, the HTTP API and switchable TTS. */
export function useConversation() {
  const deps = useMemo(() => {
    const api = new HttpApi();
    const simTts = new SimulatedTts(realScheduler);
    const realTts = speechSynthesisSupported() ? new SpeechSynthTts() : null;
    const tts = new TtsSwitch(realTts ?? simTts);
    const orch = new Orchestrator({ sched: realScheduler, api, tts }, { mode: "aware", bargeTrigger: "vad" });
    const simUser = new SimulatedUser(realScheduler, orch);
    return { api, simTts, realTts, tts, orch, simUser, initStarted: false };
  }, []);

  const snap = useSyncExternalStore(deps.orch.subscribe, deps.orch.getSnapshot);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [mic, setMic] = useState<MicStatus>({ on: false, vad: null, stt: "off", level: 0, error: null });
  const micInput = useMemo(() => new MicInput(deps.orch, setMic), [deps]);
  const [speakAloud, setSpeakAloudState] = useState(!!deps.realTts);

  useEffect(() => {
    if (deps.initStarted) return; // StrictMode runs effects twice in dev: one session only.
    deps.initStarted = true;
    deps.api
      .health()
      .then((h) => setHealth(h))
      .then(() => deps.orch.init())
      .catch((e: unknown) => setServerError(e instanceof Error ? e.message : String(e)));
  }, [deps]);

  const setSpeakAloud = (on: boolean) => {
    if (on && !deps.realTts) return;
    deps.tts.setTarget(on && deps.realTts ? deps.realTts : deps.simTts);
    setSpeakAloudState(on);
  };

  return {
    ...deps,
    snap,
    health,
    serverError,
    mic,
    micInput,
    speakAloud,
    setSpeakAloud,
    voiceName: deps.realTts?.voiceName ?? null,
  };
}

export type Conversation = ReturnType<typeof useConversation>;
