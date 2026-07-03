import asyncio
import base64
import json
import os
import socket
import struct
import audioop

import websockets

OPENAI_API_KEY = os.environ["OPENAI_API_KEY"]
HOST = os.getenv("AUDIOSOCKET_HOST", "0.0.0.0")
PORT = int(os.getenv("AUDIOSOCKET_PORT", "9092"))
OPENAI_REALTIME_MODEL = os.getenv("OPENAI_REALTIME_MODEL", "gpt-realtime-2")
OPENAI_REALTIME_VOICE = os.getenv("OPENAI_REALTIME_VOICE", "marin")
INITIAL_GREETING = os.getenv(
    "INITIAL_GREETING",
    "Hello, this is your AI assistant. How can I help?",
)
DEBUG_AUDIO = os.getenv("DEBUG_AUDIO", "1").lower() not in ("0", "false", "no", "off")

# AudioSocket media frame types. Payload is signed linear PCM16 at the given rate.
AUDIOSOCKET_RATES = {
    0x10: 8000,
    0x11: 12000,
    0x12: 16000,
    0x13: 24000,
    0x14: 32000,
    0x15: 44100,
    0x16: 48000,
    0x17: 96000,
    0x18: 192000,
}
OUTPUT_RATE = 8000
OUTPUT_FRAME_TYPE = 0x10
OUTPUT_FRAME_MS = 20
OUTPUT_FRAME_BYTES = OUTPUT_RATE * 2 * OUTPUT_FRAME_MS // 1000
PLAYBACK_PREBUFFER_MS = int(os.getenv("PLAYBACK_PREBUFFER_MS", "300"))
PLAYBACK_PREBUFFER_BYTES = OUTPUT_RATE * 2 * PLAYBACK_PREBUFFER_MS // 1000


def log(message):
    print(message, flush=True)


def debug(message):
    if DEBUG_AUDIO:
        log(message)


def frame(t, payload=b""):
    return bytes([t]) + struct.pack(">H", len(payload)) + payload


async def openai_ws():
    ws = await websockets.connect(
        f"wss://api.openai.com/v1/realtime?model={OPENAI_REALTIME_MODEL}",
        additional_headers={
            "Authorization": f"Bearer {OPENAI_API_KEY}",
        },
    )

    await ws.send(json.dumps({
        "type": "session.update",
        "session": {
            "type": "realtime",
            "instructions": "You are a helpful phone assistant. Be brief.",
            "output_modalities": ["audio"],
            "audio": {
                "input": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "turn_detection": {"type": "server_vad"}
                },
                "output": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "voice": OPENAI_REALTIME_VOICE
                }
            }
        }
    }))
    return ws


def recvn(conn, n):
    data = b""
    while len(data) < n:
        chunk = conn.recv(n - len(data))
        if not chunk:
            return None
        data += chunk
    return data


async def handle_call(conn):
    ws = await openai_ws()
    in_rate_state_by_rate = {}
    out_rate_state = None
    frame_counts = {}
    audio_delta_count = 0
    output_frame_count = 0
    output_underflow_count = 0
    out_pcm_buffer = bytearray()
    output_condition = asyncio.Condition()
    response_done = True
    playback_started = False

    if INITIAL_GREETING:
        debug(f"Sending initial greeting: {INITIAL_GREETING!r}")
        await ws.send(json.dumps({
            "type": "response.create",
            "response": {
                "output_modalities": ["audio"],
                "instructions": f"Say this greeting exactly once: {INITIAL_GREETING}",
            },
        }))

    async def sip_to_openai():
        nonlocal in_rate_state_by_rate
        while True:
            h = await asyncio.to_thread(recvn, conn, 3)
            if not h:
                break
            typ = h[0]
            length = struct.unpack(">H", h[1:3])[0]
            payload = await asyncio.to_thread(recvn, conn, length) if length else b""
            if payload is None:
                break

            frame_counts[typ] = frame_counts.get(typ, 0) + 1
            if frame_counts[typ] <= 5 or frame_counts[typ] % 250 == 0:
                debug(f"AudioSocket frame type=0x{typ:02x} length={length} count={frame_counts[typ]}")

            if typ == 0x00:
                debug("AudioSocket hangup frame received")
                break

            if typ == 0x01:
                debug(f"AudioSocket UUID frame: {payload.hex()}")
                continue

            if typ == 0x03:
                debug(f"AudioSocket DTMF frame: {payload!r}")
                continue

            if typ in AUDIOSOCKET_RATES:
                in_rate = AUDIOSOCKET_RATES[typ]
                rate_state = in_rate_state_by_rate.get(in_rate)
                pcm24, rate_state = audioop.ratecv(payload, 2, 1, in_rate, 24000, rate_state)
                in_rate_state_by_rate[in_rate] = rate_state
                await ws.send(json.dumps({
                    "type": "input_audio_buffer.append",
                    "audio": base64.b64encode(pcm24).decode()
                }))
                continue

            debug(f"Ignoring unsupported AudioSocket frame type=0x{typ:02x} length={length}")

    async def output_player():
        nonlocal output_frame_count, output_underflow_count, playback_started, out_pcm_buffer
        next_send_at = asyncio.get_running_loop().time()

        while True:
            async with output_condition:
                await output_condition.wait_for(
                    lambda: (
                        len(out_pcm_buffer) >= OUTPUT_FRAME_BYTES
                        and (playback_started or response_done or len(out_pcm_buffer) >= PLAYBACK_PREBUFFER_BYTES)
                    ) or (response_done and len(out_pcm_buffer) > 0)
                )

                if not playback_started:
                    playback_started = True
                    next_send_at = asyncio.get_running_loop().time()
                    debug(
                        f"Starting AudioSocket playback with buffer={len(out_pcm_buffer)} bytes "
                        f"prebuffer={PLAYBACK_PREBUFFER_MS}ms"
                    )

                if len(out_pcm_buffer) >= OUTPUT_FRAME_BYTES:
                    payload = bytes(out_pcm_buffer[:OUTPUT_FRAME_BYTES])
                    del out_pcm_buffer[:OUTPUT_FRAME_BYTES]
                else:
                    payload = bytes(out_pcm_buffer).ljust(OUTPUT_FRAME_BYTES, b"\x00")
                    out_pcm_buffer.clear()

            output_frame_count += 1
            if output_frame_count <= 5 or output_frame_count % 100 == 0:
                debug(f"Sending AudioSocket output frame count={output_frame_count} length={len(payload)}")
            await asyncio.to_thread(conn.sendall, frame(OUTPUT_FRAME_TYPE, payload))

            next_send_at += OUTPUT_FRAME_MS / 1000
            delay = next_send_at - asyncio.get_running_loop().time()
            if delay > 0:
                await asyncio.sleep(delay)
            else:
                next_send_at = asyncio.get_running_loop().time()

            async with output_condition:
                if playback_started and len(out_pcm_buffer) < OUTPUT_FRAME_BYTES and not response_done:
                    output_underflow_count += 1
                    if output_underflow_count <= 5 or output_underflow_count % 20 == 0:
                        debug(f"AudioSocket output underflow count={output_underflow_count}")
                    playback_started = False

                if playback_started and response_done and len(out_pcm_buffer) < OUTPUT_FRAME_BYTES:
                    if out_pcm_buffer:
                        payload = bytes(out_pcm_buffer).ljust(OUTPUT_FRAME_BYTES, b"\x00")
                        out_pcm_buffer.clear()
                        output_frame_count += 1
                        debug(f"Sending final padded AudioSocket output frame length={len(payload)}")
                        await asyncio.to_thread(conn.sendall, frame(OUTPUT_FRAME_TYPE, payload))
                    playback_started = False

    async def openai_to_sip():
        nonlocal out_rate_state, audio_delta_count, response_done, playback_started, out_pcm_buffer
        async for msg in ws:
            ev = json.loads(msg)

            ev_type = ev.get("type")
            if ev_type in (
                "error",
                "session.created",
                "session.updated",
                "input_audio_buffer.speech_started",
                "input_audio_buffer.speech_stopped",
                "input_audio_buffer.committed",
                "conversation.item.input_audio_transcription.completed",
                "response.created",
                "response.done",
                "response.output_item.done",
            ):
                details = ""
                if ev_type == "error":
                    details = str(ev)
                elif ev_type == "response.done":
                    response = ev.get("response", {})
                    details = f"status={response.get('status')} details={response.get('status_details')}"
                debug(f"OpenAI event: {ev_type} {details}")

            if ev_type == "response.created":
                async with output_condition:
                    response_done = False
                    output_condition.notify_all()

            if ev_type in ("response.audio.delta", "response.output_audio.delta"):
                audio_delta_count += 1
                pcm24 = base64.b64decode(ev["delta"])
                pcm8, out_rate_state = audioop.ratecv(pcm24, 2, 1, 24000, OUTPUT_RATE, out_rate_state)
                if audio_delta_count <= 5 or audio_delta_count % 100 == 0:
                    debug(
                        f"OpenAI audio delta count={audio_delta_count} "
                        f"pcm24_len={len(pcm24)} pcm8_len={len(pcm8)} buffer={len(out_pcm_buffer)}"
                    )
                async with output_condition:
                    out_pcm_buffer.extend(pcm8)
                    output_condition.notify_all()

            if ev_type == "response.done":
                response = ev.get("response", {})
                cancelled = response.get("status") == "cancelled"
                async with output_condition:
                    response_done = True
                    if cancelled:
                        out_pcm_buffer.clear()
                        playback_started = False
                    output_condition.notify_all()

    tasks = [
        asyncio.create_task(sip_to_openai()),
        asyncio.create_task(openai_to_sip()),
        asyncio.create_task(output_player()),
    ]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        for task in done:
            task.result()
    finally:
        try:
            await ws.close()
        finally:
            conn.close()


def log_task_exception(task):
    try:
        task.result()
    except asyncio.CancelledError:
        pass
    except Exception as exc:
        print(f"Call handler failed: {exc}", flush=True)


async def main():
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(16)
    print(f"Listening on {HOST}:{PORT}", flush=True)

    while True:
        conn, addr = await asyncio.to_thread(srv.accept)
        print("Asterisk connected:", addr, flush=True)
        task = asyncio.create_task(handle_call(conn))
        task.add_done_callback(log_task_exception)


asyncio.run(main())
