#!/usr/bin/env python3
"""Asterisk AGI script that bridges a phone call to the AI agent service.

The bridge is turn-based: record caller audio until silence, ask the AI service
for a response audio file, then play that file back to the caller.
"""

import base64
import json
import os
import signal
import sys
import time
import urllib.error
import urllib.request


AI_AGENT_URL = os.getenv("AI_AGENT_URL", "http://127.0.0.1:8080").rstrip("/")
MAX_TURNS = int(os.getenv("CHATGPT_MAX_TURNS", "50"))
RECORD_TIMEOUT_MS = int(os.getenv("CHATGPT_RECORD_TIMEOUT_MS", "60000"))
RECORD_SILENCE_SECONDS = int(os.getenv("CHATGPT_RECORD_SILENCE_SECONDS", "2"))
HTTP_TIMEOUT_SECONDS = int(os.getenv("CHATGPT_HTTP_TIMEOUT_SECONDS", "120"))
MIN_RECORDING_BYTES = int(os.getenv("CHATGPT_MIN_RECORDING_BYTES", "1024"))
MAX_EMPTY_TURNS = int(os.getenv("CHATGPT_MAX_EMPTY_TURNS", "3"))
RECORD_BEEP = os.getenv("CHATGPT_RECORD_BEEP", "false").lower() in ("1", "true", "yes", "on")

_hung_up = False


def _handle_hangup(signum, frame):
    global _hung_up
    _hung_up = True


signal.signal(signal.SIGHUP, _handle_hangup)


def log(message):
    print(f"chatgpt_voice: {message}", file=sys.stderr, flush=True)


def agi_quote(value):
    return '"' + str(value).replace("\\", "\\\\").replace('"', '\\"') + '"'


def agi_cmd(command):
    if _hung_up:
        return ""
    print(command, flush=True)
    response = sys.stdin.readline().strip()
    log(f"> {command} | < {response}")
    return response


def verbose(message, level=1):
    safe = str(message).replace("\n", " ")[:250]
    agi_cmd(f"VERBOSE {agi_quote(safe)} {level}")


def read_agi_environment():
    env = {}
    while True:
        line = sys.stdin.readline().strip()
        if not line:
            break
        key, _, value = line.partition(":")
        env[key.strip()] = value.strip()
    return env


def post_json(path, payload):
    data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        f"{AI_AGENT_URL}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
        body = response.read().decode("utf-8")
        return json.loads(body)


def record_turn(call_id, turn):
    basename = f"/tmp/chatgpt-{call_id}-{turn}-{int(time.time())}"
    filename = f"{basename}.wav"

    # Do not request Asterisk's built-in BEEP by default: minimal Asterisk
    # images often do not include the beep prompt, and RECORD FILE then fails
    # immediately with result=-1 instead of recording caller audio.
    options = []
    if RECORD_BEEP:
        options.append("BEEP")
    options.append(f"s={RECORD_SILENCE_SECONDS}")

    agi_cmd(
        "RECORD FILE "
        f"{agi_quote(basename)} wav {agi_quote('#')} {RECORD_TIMEOUT_MS} 0 "
        + " ".join(options)
    )

    if _hung_up or not os.path.exists(filename):
        return None

    if os.path.getsize(filename) < MIN_RECORDING_BYTES:
        try:
            os.remove(filename)
        except OSError:
            pass
        return None

    return filename


def send_recording(call_id, turn, filename):
    with open(filename, "rb") as audio_file:
        audio_b64 = base64.b64encode(audio_file.read()).decode("ascii")

    return post_json(
        "/turn",
        {
            "call_id": call_id,
            "turn": turn,
            "audio_format": "wav",
            "audio_b64": audio_b64,
        },
    )


def play_sound(sound_path):
    # Asterisk expects the sound path relative to /var/lib/asterisk/sounds and
    # without an extension, e.g. ai/response-uuid.
    agi_cmd(f"STREAM FILE {agi_quote(sound_path)} {agi_quote('')}")


def main():
    agi_env = read_agi_environment()
    call_id = agi_env.get("agi_uniqueid") or f"unknown-{int(time.time())}"
    call_id = "".join(ch for ch in call_id if ch.isalnum() or ch in "-_.")

    verbose("Starting ChatGPT voice bridge")

    try:
        empty_turns = 0
        for turn in range(1, MAX_TURNS + 1):
            if _hung_up:
                break

            recording = record_turn(call_id, turn)
            if not recording:
                if _hung_up:
                    break
                empty_turns += 1
                verbose("No usable caller audio recorded")
                if empty_turns >= MAX_EMPTY_TURNS:
                    break
                time.sleep(1)
                continue

            empty_turns = 0
            try:
                response = send_recording(call_id, turn, recording)
            except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
                verbose(f"AI agent request failed: {exc}")
                agi_cmd("EXEC Playback vm-goodbye")
                break
            finally:
                try:
                    os.remove(recording)
                except OSError:
                    pass

            transcript = response.get("transcript", "")
            reply = response.get("reply", "")
            sound_path = response.get("audio_path")
            verbose(f"Caller said: {transcript}")
            verbose(f"Assistant replied: {reply}")

            if sound_path:
                play_sound(sound_path)

            if response.get("hangup"):
                break
    finally:
        try:
            post_json("/end", {"call_id": call_id})
        except Exception as exc:  # Best-effort cleanup only.
            log(f"cleanup failed: {exc}")

    verbose("ChatGPT voice bridge finished")


if __name__ == "__main__":
    main()
