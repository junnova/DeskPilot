import type { VoiceRouteAction, VoiceRouteRequest } from '@deskpilot/protocol';
import { tr } from './i18n';
import { normalizeBaseUrl } from './wsClient';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function isWebSpeechSupported(): boolean {
  return Boolean(getSpeechRecognitionCtor());
}

export function isMediaRecorderSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

export interface VoiceSessionHandle {
  stop: () => void;
  cancel: () => void;
}

export function startWebSpeechRecognition(options: {
  lang?: string;
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}): VoiceSessionHandle | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) return null;

  const rec = new Ctor();
  rec.lang = options.lang || 'zh-CN';
  rec.continuous = true;
  rec.interimResults = true;

  let finalText = '';
  let latestInterim = '';
  let cancelled = false;

  rec.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      const text = res[0]?.transcript || '';
      if (res.isFinal) {
        finalText += text;
      } else {
        interim += text;
      }
    }
    latestInterim = interim;
    options.onInterim((finalText + interim).trim());
  };

  rec.onerror = (ev) => {
    if (cancelled) return;
    if (ev.error === 'no-speech') {
      options.onError(tr('No speech detected. Please speak closer to the mic.', '未检测到语音，请靠近麦克风重试'));
    } else if (ev.error === 'not-allowed') {
      options.onError(
        tr(
          'Microphone permission denied. Please allow mic access in browser/OS settings.',
          '浏览器麦克风权限未开启，请在系统与站点权限中允许麦克风',
        ),
      );
    } else if (ev.error === 'service-not-allowed' || ev.error === 'network') {
      options.onError(
        tr(
          'Speech recognition service unavailable. Use your phone keyboard dictation instead.',
          '当前手机未启用系统语音识别服务，请直接使用手机键盘语音输入',
        ),
      );
    } else {
      options.onError(tr(`Speech recognition error: ${ev.error}`, `语音识别出错：${ev.error}`));
    }
  };

  rec.onend = () => {
    if (!cancelled) {
      const combined = (finalText || latestInterim).trim();
      if (combined) {
        options.onFinal(combined);
      }
    }
    options.onEnd();
  };

  rec.start();

  return {
    stop: () => {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    },
    cancel: () => {
      cancelled = true;
      try {
        rec.abort();
      } catch {
        // ignore
      }
    },
  };
}

export async function startCloudAudioCapture(options: {
  baseUrl: string;
  token: string;
  lang?: string;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}): Promise<VoiceSessionHandle | null> {
  if (!isMediaRecorderSupported()) return null;

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    options.onError(
      tr(
        'Unable to access microphone. Check browser permissions or use keyboard dictation.',
        '无法访问麦克风，请检查浏览器权限或直接使用手机输入法语音键',
      ),
    );
    options.onEnd();
    return null;
  }

  const mimeType = MediaRecorder.isTypeSupported('audio/webm')
    ? 'audio/webm'
    : MediaRecorder.isTypeSupported('audio/mp4')
      ? 'audio/mp4'
      : '';
  const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  const chunks: BlobPart[] = [];
  let cancelled = false;

  recorder.ondataavailable = (ev) => {
    if (ev.data.size > 0) chunks.push(ev.data);
  };

  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    if (cancelled || chunks.length === 0) {
      options.onEnd();
      return;
    }
    try {
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      const url = `${normalizeBaseUrl(options.baseUrl)}/api/voice/transcribe?lang=${encodeURIComponent(
        (options.lang || 'zh').slice(0, 2),
      )}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.token}`,
          'Content-Type': blob.type || 'audio/webm',
        },
        body: blob,
      });
      const json = (await res.json()) as { text?: string; error?: string };
      if (!res.ok) {
        throw new Error(json.error || tr('Cloud voice transcription failed', '云端语音转写失败'));
      }
      if (json.text?.trim()) {
        options.onFinal(json.text.trim());
      } else {
        options.onError(tr('No speech recognized', '未识别到有效语音内容'));
      }
    } catch (err) {
      options.onError(
        err instanceof Error ? err.message : tr('Voice transcription failed', '语音转写失败'),
      );
    } finally {
      options.onEnd();
    }
  };

  recorder.start();

  return {
    stop: () => {
      if (recorder.state !== 'inactive') recorder.stop();
    },
    cancel: () => {
      cancelled = true;
      if (recorder.state !== 'inactive') recorder.stop();
    },
  };
}

export async function routeVoiceCommand(
  baseUrl: string,
  token: string,
  req: VoiceRouteRequest,
): Promise<VoiceRouteAction> {
  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/voice/route`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(req),
    });
    if (!res.ok) {
      return { action: 'send_prompt', prompt: req.transcript };
    }
    return (await res.json()) as VoiceRouteAction;
  } catch {
    return { action: 'send_prompt', prompt: req.transcript };
  }
}
