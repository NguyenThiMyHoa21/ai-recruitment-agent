"""Loopback speech worker for Vietnamese interview prompts and recordings."""
import io
import json
import os
import tempfile
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

RUNTIME = Path(__file__).resolve().parent / ".speech-runtime"
tts_lock = Lock()
asr_lock = Lock()


@lru_cache(maxsize=1)
def tts():
    from vieneu import Vieneu
    return Vieneu(mode=os.getenv("VIENEU_MODE", "v3nano"))


@lru_cache(maxsize=1)
def recognizer():
    import sherpa_onnx
    model = RUNTIME / "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
    return sherpa_onnx.OfflineRecognizer.from_transducer(
        tokens=str(model / "tokens.txt"),
        encoder=str(model / "encoder.int8.onnx"),
        decoder=str(model / "decoder.onnx"),
        joiner=str(model / "joiner.int8.onnx"),
        num_threads=2,
    )


@lru_cache(maxsize=96)
def speak(text):
    with tts_lock:
        engine = tts()
        audio = engine.infer(text, voice="Minh Quân")
        with tempfile.TemporaryDirectory(dir=RUNTIME) as folder:
            wav = Path(folder) / "question.wav"
            engine.save(audio, str(wav))
            return wav.read_bytes()


def transcribe(data):
    import av
    import numpy as np
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
    with av.open(io.BytesIO(data)) as recording:
        if not recording.streams.audio:
            return ""
        frames = [out.to_ndarray().ravel() for frame in recording.decode(audio=0)
                  for out in resampler.resample(frame)]
        frames.extend(out.to_ndarray().ravel() for out in resampler.resample(None))
    if not frames:
        return ""
    samples = np.concatenate(frames)
    if float(np.sqrt(np.mean(samples ** 2))) < 0.001:
        return ""
    with asr_lock:
        engine = recognizer()
        stream = engine.create_stream()
        stream.accept_waveform(16000, samples)
        engine.decode_stream(stream)
        return stream.result.text.strip()


class SpeechHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            self.output("application/json", b'{"ready":true}')
        else:
            self.send_error(404)

    def do_POST(self):
        limits = {"/tts": 8192, "/asr": 32 * 1024 * 1024}
        if self.path not in limits:
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= limits[self.path]:
                self.send_error(413)
                return
            data = self.rfile.read(size)
            if self.path == "/tts":
                text = json.loads(data)["text"].strip()
                if not 0 < len(text) <= 1000:
                    self.send_error(400)
                    return
                self.output("audio/wav", speak(text))
            else:
                self.output("application/json", json.dumps({"text": transcribe(data)}, ensure_ascii=False).encode())
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            print(f"Speech {self.path}: {type(error).__name__}: {error}", flush=True)
            self.send_error(503)

    def output(self, content_type, data):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    port = int(os.environ.get("INTERVIEW_SPEECH_PORT", "35145"))
    if os.environ.get("RENDER") == "true":
        recognizer()
    print(f"Vietnamese speech on 127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), SpeechHandler).serve_forever()
