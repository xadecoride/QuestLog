// Opt-in local voice capture via Web Speech API (ADR-036). QuestLog never
// records or uploads audio itself; the browser/OS dictation service handles
// recognition and may process audio according to its own privacy policy.

type SpeechRecognitionAlternative = { transcript: string };
type SpeechRecognitionResult = { isFinal: boolean; 0: SpeechRecognitionAlternative };
type SpeechRecognitionEvent = { resultIndex: number; results: ArrayLike<SpeechRecognitionResult> };
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
};

type SpeechCtor = new () => SpeechRecognitionLike;

export function speechRecognitionCtor(): SpeechCtor | null {
  const scope = globalThis as unknown as { SpeechRecognition?: SpeechCtor; webkitSpeechRecognition?: SpeechCtor };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

export function startVoiceCapture(options: {
  lang?: string;
  onText: (append: string) => void;
  onEnd: () => void;
  onError: (code: "VOICE_UNSUPPORTED" | "VOICE_DENIED" | "VOICE_ERROR") => void;
}): { stop: () => void } | null {
  const Ctor = speechRecognitionCtor();
  if (!Ctor) { options.onError("VOICE_UNSUPPORTED"); return null; }
  let recognition: SpeechRecognitionLike;
  try { recognition = new Ctor(); } catch { options.onError("VOICE_UNSUPPORTED"); return null; }
  recognition.lang = options.lang ?? navigator.language ?? "ru-RU";
  recognition.continuous = false;
  recognition.interimResults = false;
  recognition.onresult = (event) => {
    const parts = Array.from(event.results).slice(event.resultIndex).filter((r) => r.isFinal).map((r) => r[0]?.transcript ?? "");
    const text = parts.join(" ").trim();
    if (text) options.onText(text);
  };
  recognition.onerror = (event) => {
    options.onError(event.error === "not-allowed" || event.error === "service-not-allowed" ? "VOICE_DENIED" : "VOICE_ERROR");
  };
  recognition.onend = () => options.onEnd();
  try { recognition.start(); } catch { options.onError("VOICE_ERROR"); return null; }
  return { stop: () => { try { recognition.stop(); } catch { /* already stopped */ } } };
}
